import { randomBytes } from "node:crypto"
import { Client, First, GetSqlMode, Query, RollbackAndRelease } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { ParseLonLatBoxes, type LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import type { AppConfig } from "kazamap-shared/types/setup"
import type { PublicLinkErrorReason, PublicLinkState, PublicLinkUpdateRequest, ShareTargetKind } from "kazamap-shared/types/shares"
import { GuardTransaction } from "@src/manager/db_guard"
import { AppOrigin } from "@src/manager/public_url"

/**
 * Public links (/p/<token>, opened without signing in). Stored as one row in shares (scope = public, access = view); token is a random
 * value separate from uid, long enough not to be guessed. One per map or layer. Regenerating adds a version of the same row with a new
 * token (the old link stops working).
 *
 * SECURITY (authorization, an entry point without sign-in):
 * - Only the owner and admins create, regenerate and disable (the caller has checked). The opening side (ResolvePublicToken) needs no
 *   sign-in and only returns the target uid when the token matches.
 * - When disabled (public_link: false in app.yaml) links cannot be created and existing ones do not open. In strict mode without a role
 *   for public links (public_link_role), they cannot be created or opened.
 * - The strict mode check (only layers the public role can read are served) is on the opening side, in service/public.ts.
 * When changing: keep ResolvePublicToken returning null in every case above, before reading the database where possible.
 */

/** Token length in bytes (32 characters in base64url) */
const TOKEN_BYTES = 24

/** Whether public links are allowed (allowed when omitted) */
export const PublicLinkAllowed = (): boolean => (GetConfig<AppConfig>("app") || {}).public_link !== false

/** Role used for the strict mode check (a name from roles in db.yaml). Not used in simple mode; null if not set */
export const PublicLinkRole = (): string | null => {
    const role = (GetConfig<AppConfig>("app") || {}).public_link_role
    return typeof role === "string" && role.trim() ? role.trim() : null
}

/** Strict mode without a role for public links (links cannot be created or opened) */
export const PublicRoleRequired = (): boolean => GetSqlMode() === "strict" && !PublicLinkRole()

interface PublicRow {
    uid: string
    token: string
}

const READ_SQL = `
SELECT uid, token FROM $T{shares_live}
WHERE target_kind = $1 AND target_uid = $2 AND scope = 'public' AND token IS NOT NULL
`

// Extent saved when the public link was created (extent in shares.properties; layer links only)
const EXTENT_SQL = `
SELECT properties FROM $T{shares_live}
WHERE target_kind = $1 AND target_uid = $2 AND scope = 'public' AND token IS NOT NULL
`

/** Extent saved when the public link was created or regenerated. null if none (read without sign-in; only box coordinates) */
export const ReadPublicExtent = async (kind: ShareTargetKind, targetUid: string): Promise<LonLatBoxes | null> => {
    const row = await First<{ properties: { extent?: unknown } | null }>(EXTENT_SQL, [kind, targetUid])
    return ParseLonLatBoxes(row?.properties?.extent)
}

/** Finds the target (map or layer) from a token. null if none */
const RESOLVE_SQL = `
SELECT target_kind, target_uid FROM $T{shares_live}
WHERE scope = 'public' AND token = $1
`

/** Current public link state of a map or layer, with whether links are allowed and whether strict mode lacks the public role */
export const ReadPublicLink = async (kind: ShareTargetKind, targetUid: string): Promise<PublicLinkState> => {
    const row = await First<PublicRow>(READ_SQL, [kind, targetUid])
    return { allowed: PublicLinkAllowed(), role_required: PublicRoleRequired(), token: row?.token ?? null, app_origin: AppOrigin() ?? null }
}

/**
 * SECURITY (authorization): looks up the public target from a token (no sign-in). null when not allowed, when strict mode has no public
 * role, or when the token does not match. Tokens of the wrong shape (length, characters) return null without reading the database.
 */
export const ResolvePublicToken = async (token: unknown): Promise<{ kind: ShareTargetKind, uid: string } | null> => {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) { return null }
    if (!PublicLinkAllowed() || PublicRoleRequired()) { return null }
    const row = await First<{ target_kind: ShareTargetKind, target_uid: string }>(RESOLVE_SQL, [token])
    return row ? { kind: row.target_kind, uid: row.target_uid.trim() } : null
}

// Adds a version (one statement; not in the same statement that reads shares_live, which fails on the refresh trigger, so read first).
// $1 = uid (new if null), $2 = writer, $3 = kind, $4 = target, $5 = token, $6 = disable, $7 = properties ({ extent }; null if none)
const WRITE_SQL = `
INSERT INTO $T{shares} (uid, created_user_uid, target_kind, target_uid, scope, user_uid, access, token, deleted_at, hide_sql, properties)
VALUES (COALESCE($1::text, $T{gen_uid}()), $2, $3, $4, 'public', NULL, 'view', $5, CASE WHEN $6::boolean THEN pg_catalog.clock_timestamp() END, false, $7::json)
`

const newToken = () => randomBytes(TOKEN_BYTES).toString("base64url")

export type SetPublicLinkResult = { state: PublicLinkState, change: "created" | "regenerated" | "disabled" | "none" } | { error: PublicLinkErrorReason, statusCode: number }

/**
 * Creates, regenerates or disables a public link (PUT /maps/:uid/share/public, /layers/:uid/share/public; the caller has checked that
 * the user is the owner or an admin). When not allowed, or in strict mode without the public role, create and regenerate are rejected
 * (disable always works).
 * extent: on create or regenerate, the extent the caller computed with the owner's privileges (layers only). Kept in the version so the
 * opening side can zoom to it without running SQL for an anonymous request.
 */
export const SetPublicLink = async (
    kind: ShareTargetKind, targetUid: string, actorUid: string | undefined, body: unknown, extent: LonLatBoxes | null = null,
): Promise<SetPublicLinkResult> => {
    const op = (body as Partial<PublicLinkUpdateRequest> | null)?.op
    if (op !== "enable" && op !== "regenerate" && op !== "disable") { return { error: "invalid_body", statusCode: 400 } }
    if (op !== "disable") {
        if (!PublicLinkAllowed()) { return { error: "public_link_disabled", statusCode: 403 } }
        if (PublicRoleRequired()) { return { error: "public_role_required", statusCode: 400 } }
    }
    const props = extent ? JSON.stringify({ extent }) : null
    const client = await Client(true)
    try {
        if (!await GuardTransaction(client, kind, actorUid, targetUid)) { return { error: "busy", statusCode: 409 } }
        const now = await First<PublicRow>(READ_SQL, [kind, targetUid], client)
        let change: "created" | "regenerated" | "disabled" | "none" = "none"
        if (op === "disable") {
            if (now) {
                await Query({ text: WRITE_SQL, values: [now.uid.trim(), actorUid ?? null, kind, targetUid, now.token, true, null] }, client)
                change = "disabled"
            }
        } else if (!now) {
            await Query({ text: WRITE_SQL, values: [null, actorUid ?? null, kind, targetUid, newToken(), false, props] }, client)
            change = "created"
        } else if (op === "regenerate") {
            await Query({ text: WRITE_SQL, values: [now.uid.trim(), actorUid ?? null, kind, targetUid, newToken(), false, props] }, client)
            change = "regenerated"
        }
        await Query({ text: "COMMIT" }, client)
        return { state: await ReadPublicLink(kind, targetUid), change }
    } finally {
        // Does nothing after COMMIT (only a warning)
        await RollbackAndRelease(client)
    }
}
