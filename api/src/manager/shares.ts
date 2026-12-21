import _ from "ansuko"
import { Client, Query, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import {
    SHARE_ACCESSES, SHARE_CANDIDATE_LIMIT, SHARE_CANDIDATE_MIN_LENGTH,
    ShareAccess, ShareErrorReason, ShareState, ShareTargetKind, ShareUserCandidate,
} from "kazamap-shared/types/shares"
import { GuardTransaction } from "@src/manager/db_guard"
import { LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"

/**
 * Sharing of maps and layers. Records live only in shares in kazamap_meta (an immutable log; latest in shares_live); nothing is written
 * to the user's database.
 *
 * SECURITY (authorization): whether one may view or edit is decided in one place, the SQL expressions MapAccessSql and LayerAccessSql.
 * - owner: the creator (created_user_uid of _live = who wrote the first version) or an admin. Only they can change sharing.
 * - Shares: scope = users for the chosen people, scope = all for everyone signed in. With both for the same target, the stronger wins
 *   (edit > view).
 * - A layer can be viewed when a *map its owner placed it on* is shared (sharing through a map is one level only: another person's layer
 *   placed on a shared map stays hidden from people without a share of that layer).
 * - Public links (scope = public) are not considered here (see public_link.ts).
 * The check with the recipient's role in strict mode is in share_check.ts.
 * When changing: alias, user and admin are embedded as SQL; pass only fixed aliases and trusted expressions, never request values.
 */

/** Users who can be share recipients (disabled users and local-admin cannot) */
const SHARE_TARGET_USER_SQL = `
SELECT uid, display_name, email, provider, disabled_at FROM $T{users_live} WHERE uid = ANY($1::text[])
`

/** Shares whose scope applies to me (everyone, or ones that chose me). s = alias of shares_live, user = expression for my uid */
const SHARE_MATCH = (user: string) => `(s.scope = 'all' OR (s.scope = 'users' AND s.user_uid = ${user}))`

/**
 * Expression for access to a map ('owner', 'edit', 'view', NULL = hidden). alias = alias of maps_live, user = expression for my uid,
 * admin = expression for whether I am an admin (boolean).
 */
export const MapAccessSql = (alias: string, user: string, admin: string) => `
CASE WHEN ${admin} OR ${alias}.created_user_uid = ${user} THEN 'owner' ELSE (
    SELECT CASE WHEN count(*) = 0 THEN NULL WHEN bool_or(s.access = 'edit') THEN 'edit' ELSE 'view' END
    FROM $T{shares_live} s
    WHERE s.target_kind = 'map' AND s.target_uid = ${alias}.uid AND ${SHARE_MATCH(user)}
) END`

/**
 * Expression for access to a layer. alias = alias of map_layers_live. A direct share (view, edit), or a shared map its owner placed it on
 * (view, one level only). viaMaps = expression for whether shares through maps count (boolean; the layer list passes false).
 */
export const LayerAccessSql = (alias: string, user: string, admin: string, viaMaps = "true") => `
CASE WHEN ${admin} OR ${alias}.created_user_uid = ${user} THEN 'owner' ELSE (
    SELECT CASE WHEN count(*) = 0 THEN NULL WHEN bool_or(x.access = 'edit') THEN 'edit' ELSE 'view' END
    FROM (${LAYER_GRANTS(alias, user, viaMaps)}) x
) END`

/** (access, hide_sql) for each layer share that applies to me. A share through a map is view and shows the SQL */
const LAYER_GRANTS = (alias: string, user: string, viaMaps: string) => `
        SELECT s.access, s.hide_sql FROM $T{shares_live} s
        WHERE s.target_kind = 'layer' AND s.target_uid = ${alias}.uid AND ${SHARE_MATCH(user)}
        UNION ALL
        SELECT 'view' AS access, false AS hide_sql FROM $T{maps_live} m
        JOIN $T{shares_live} s ON s.target_kind = 'map' AND s.target_uid = m.uid AND ${SHARE_MATCH(user)}
        WHERE ${viaMaps} AND m.created_user_uid = ${alias}.created_user_uid
          AND json_typeof(m.layers) = 'array'
          AND EXISTS (SELECT 1 FROM pg_catalog.json_array_elements(m.layers) e WHERE e->>'layer_uid' = ${alias}.uid)`

/**
 * Whether to hide a query layer's SQL text (true hides it). Never hidden from the owner and admins. For people it is shared with, shown
 * if any applicable share shows it (someone chosen to see it sees it even if the share for everyone hides it). true when no share applies.
 */
export const LayerHideSqlSql = (alias: string, user: string, admin: string, viaMaps = "true") => `
CASE WHEN ${admin} OR ${alias}.created_user_uid = ${user} THEN false ELSE COALESCE((
    SELECT bool_and(x.hide_sql) FROM (${LAYER_GRANTS(alias, user, viaMaps)}) x
), true) END`

/** Owner names (uid -> display name, or email if none) */
export const OwnerNames = async (uids: (string | null | undefined)[]): Promise<Map<string, string>> => {
    const list = _.uniq(uids.filter((u): u is string => !!u).map(u => u.trim()))
    if (!list.length) { return new Map() }
    const rows = await Rows<{ uid: string, display_name: string | null, email: string | null }>(
        `SELECT uid, display_name, email FROM $T{users_live} WHERE uid = ANY($1::text[])`, [list]) ?? []
    return new Map(rows.map(r => [r.uid.trim(), r.display_name ?? r.email ?? ""]))
}

interface ShareRow {
    uid: string
    scope: "users" | "all" | "public"
    user_uid: string | null
    access: ShareAccess
    hide_sql: boolean
}

const READ_SQL = `
SELECT uid, scope, user_uid, access, hide_sql FROM $T{shares_live}
WHERE target_kind = $1 AND target_uid = $2 AND scope IN ('all', 'users')
ORDER BY created_at, uid
`

/** Current shares of a target */
export const ReadShares = async (kind: ShareTargetKind, targetUid: string): Promise<ShareState> => {
    const rows = await Rows<ShareRow>(READ_SQL, [kind, targetUid]) ?? []
    const userRows = rows.filter(r => r.scope === "users" && r.user_uid)
    const people = userRows.length
        ? await Rows<{ uid: string, display_name: string | null, email: string | null, disabled_at: string | null }>(
            `SELECT uid, display_name, email, disabled_at FROM $T{users_live} WHERE uid = ANY($1::text[])`, [userRows.map(r => r.user_uid!.trim())]) ?? []
        : []
    const byUid = new Map(people.map(p => [p.uid.trim(), p]))
    const all = rows.find(r => r.scope === "all")
    return {
        all: all?.access ?? null,
        all_hide_sql: all?.hide_sql ?? false,
        users: userRows.map(r => {
            const p = byUid.get(r.user_uid!.trim())
            return { user_uid: r.user_uid!.trim(), access: r.access, hide_sql: r.hide_sql, name: p ? p.display_name ?? p.email : null, email: p?.email ?? null, disabled: !!p?.disabled_at }
        }),
    }
}

const isAccess = (v: unknown): v is ShareAccess => SHARE_ACCESSES.includes(v as ShareAccess)

// Adds versions (one statement; not in the same statement that reads shares_live, which fails on the refresh trigger, so read first).
// $1 = writer, $2 = kind, $3 = target, $4..$9 = arrays of uid (new if null), scope, user_uid, access, removed, hide SQL
const WRITE_SQL = `
INSERT INTO $T{shares} (uid, created_user_uid, target_kind, target_uid, scope, user_uid, access, deleted_at, hide_sql)
SELECT COALESCE(x.uid, $T{gen_uid}()), $1, $2, $3, x.scope, x.user_uid, x.access, CASE WHEN x.removed THEN pg_catalog.clock_timestamp() END, x.hide_sql
FROM ROWS FROM (pg_catalog.unnest($4::text[]), pg_catalog.unnest($5::text[]), pg_catalog.unnest($6::text[]), pg_catalog.unnest($7::text[]),
                pg_catalog.unnest($8::boolean[]), pg_catalog.unnest($9::boolean[])) AS x(uid, scope, user_uid, access, removed, hide_sql)
`

export type SetSharesResult = { state: ShareState, changes: { added: number, changed: number, removed: number } } | { error: ShareErrorReason, statusCode: number, detail?: unknown }

/**
 * Replaces the shares (PUT /maps/:uid/share, /layers/:uid/share; the caller has checked that the user is the owner or an admin).
 * all only when given (null removes it); users, when given, replaces the whole set (people not listed are removed). Unchanged values
 * add no version. Recipients must exist, not be disabled, not be local-admin and not be the owner (existing recipients may stay
 * after being disabled).
 */
export const SetShares = async (
    kind: ShareTargetKind, targetUid: string, ownerUid: string | null, actorUid: string | undefined, body: unknown,
): Promise<SetSharesResult> => {
    const bad = (error: ShareErrorReason, detail?: unknown): SetSharesResult => ({ error, statusCode: 400, ...(detail ? { detail } : {}) })
    if (!_.isPlainObject(body)) { return bad("invalid_body") }
    const data = body as { all?: unknown, all_hide_sql?: unknown, users?: unknown }
    if (_.isUndefined(data.all) && _.isUndefined(data.all_hide_sql) && _.isUndefined(data.users)) { return bad("invalid_body") }
    if (!_.isUndefined(data.all) && data.all !== null && !isAccess(data.all)) { return bad("invalid_access") }
    if (!_.isUndefined(data.all_hide_sql) && typeof data.all_hide_sql !== "boolean") { return bad("invalid_body") }
    // Hiding SQL only applies to layer shares (maps have no SQL)
    const hideGiven = data.all_hide_sql === true
        || (Array.isArray(data.users) && (data.users as { hide_sql?: unknown }[]).some(u => _.isPlainObject(u) && u.hide_sql === true))
    if (kind !== "layer" && hideGiven) { return bad("hide_sql_not_allowed") }

    type Wanted = { access: ShareAccess, hide: boolean }
    let wanted: Map<string, Wanted> | null = null
    if (!_.isUndefined(data.users)) {
        if (!Array.isArray(data.users)) { return bad("invalid_body") }
        wanted = new Map()
        for (const u of data.users as unknown[]) {
            const o = u as { user_uid?: unknown, access?: unknown, hide_sql?: unknown }
            if (!_.isPlainObject(o) || typeof o.user_uid !== "string" || !o.user_uid.trim()) { return bad("invalid_body") }
            if (!isAccess(o.access)) { return bad("invalid_access") }
            if (!_.isUndefined(o.hide_sql) && typeof o.hide_sql !== "boolean") { return bad("invalid_body") }
            const uid = o.user_uid.trim()
            if (uid === ownerUid?.trim()) { return bad("owner_as_user", uid) }
            // The same person twice: the stronger access wins (SQL is shown if either shows it)
            const before = wanted.get(uid)
            wanted.set(uid, {
                access: before?.access === "edit" ? "edit" : o.access,
                hide: before ? before.hide && o.hide_sql === true : o.hide_sql === true,
            })
        }
    }

    const client = await Client(true)
    try {
        if (!await GuardTransaction(client, kind, actorUid, targetUid)) { return { error: "busy", statusCode: 409 } }
        const current = await Rows<ShareRow>(READ_SQL, [kind, targetUid], client) ?? []
        const rows: { uid: string | null, scope: string, user_uid: string | null, access: string, removed: boolean, hide: boolean }[] = []
        const counts = { added: 0, changed: 0, removed: 0 }

        if (!_.isUndefined(data.all) || !_.isUndefined(data.all_hide_sql)) {
            const now = current.find(r => r.scope === "all")
            // all_hide_sql without all changes only the SQL handling of the current share for everyone (nothing if there is none)
            const access = _.isUndefined(data.all) ? now?.access ?? null : data.all as ShareAccess | null
            const hide = _.isUndefined(data.all_hide_sql) ? now?.hide_sql ?? false : data.all_hide_sql as boolean
            if (access === null) {
                if (now) { rows.push({ uid: now.uid.trim(), scope: "all", user_uid: null, access: now.access, removed: true, hide: now.hide_sql }); counts.removed++ }
            } else if (!now) {
                rows.push({ uid: null, scope: "all", user_uid: null, access, removed: false, hide }); counts.added++
            } else if (now.access !== access || now.hide_sql !== hide) {
                rows.push({ uid: now.uid.trim(), scope: "all", user_uid: null, access, removed: false, hide }); counts.changed++
            }
        }

        if (wanted) {
            const have = new Map(current.filter(r => r.scope === "users" && r.user_uid).map(r => [r.user_uid!.trim(), r]))
            const adds = [...wanted.keys()].filter(u => !have.has(u))
            if (adds.length) {
                const people = await Rows<{ uid: string, provider: string | null, disabled_at: string | null }>(SHARE_TARGET_USER_SQL, [adds], client) ?? []
                const ok = new Set(people.filter(p => !p.disabled_at && p.provider !== LOCAL_ADMIN_PROVIDER).map(p => p.uid.trim()))
                const unknown = adds.filter(u => !ok.has(u))
                if (unknown.length) { return bad("unknown_user", unknown) }
            }
            for (const [userUid, { access, hide }] of wanted) {
                const now = have.get(userUid)
                if (!now) { rows.push({ uid: null, scope: "users", user_uid: userUid, access, removed: false, hide }); counts.added++ }
                else if (now.access !== access || now.hide_sql !== hide) { rows.push({ uid: now.uid.trim(), scope: "users", user_uid: userUid, access, removed: false, hide }); counts.changed++ }
            }
            for (const [userUid, now] of have) {
                if (!wanted.has(userUid)) { rows.push({ uid: now.uid.trim(), scope: "users", user_uid: userUid, access: now.access, removed: true, hide: now.hide_sql }); counts.removed++ }
            }
        }

        if (rows.length) {
            await Query({
                text: WRITE_SQL,
                values: [actorUid ?? null, kind, targetUid, rows.map(r => r.uid), rows.map(r => r.scope), rows.map(r => r.user_uid), rows.map(r => r.access), rows.map(r => r.removed), rows.map(r => r.hide)],
            }, client)
        }
        await Query({ text: "COMMIT" }, client)
        return { state: await ReadShares(kind, targetUid), changes: counts }
    } finally {
        // Does nothing after COMMIT (only a warning)
        await RollbackAndRelease(client)
    }
}

/** Treats LIKE's special characters literally */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`)

const CANDIDATES_SQL = `
SELECT uid, display_name, email FROM $T{users_live}
WHERE disabled_at IS NULL AND provider IS DISTINCT FROM $3 AND uid <> $2
  AND (display_name ILIKE $1 OR email ILIKE $1)
ORDER BY display_name NULLS LAST, email, uid
LIMIT ${SHARE_CANDIDATE_LIMIT}
`

/**
 * Candidate recipients (by part of a name or email). Too-short searches return nothing (no listing of everyone).
 * Disabled users, local-admin and oneself are left out. Returns only uid, name and email.
 */
export const SearchShareCandidates = async (q: unknown, selfUid: string | undefined): Promise<ShareUserCandidate[]> => {
    const text = typeof q === "string" ? q.trim() : ""
    if ([...text].length < SHARE_CANDIDATE_MIN_LENGTH) { return [] }
    const rows = await Rows<{ uid: string, display_name: string | null, email: string | null }>(
        CANDIDATES_SQL, [`%${escapeLike(text)}%`, selfUid ?? "", LOCAL_ADMIN_PROVIDER]) ?? []
    return rows.map(r => ({ uid: r.uid.trim(), display_name: r.display_name, email: r.email }))
}
