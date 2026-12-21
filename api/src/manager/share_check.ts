import _ from "ansuko"
import { GetSqlMode, Query, RollbackAndRelease, Rows, UseSearchPath } from "kazamap-shared/helpers/db"
import { ShareBlockReason } from "kazamap-shared/types/shares"
import { BeginUserSqlTransaction } from "@src/manager/query_tx"

/**
 * Checks whether a shared layer can be read with the recipient's *current role* (strict mode only).
 *
 * SECURITY (authorization):
 * - Tiles need no authentication, and a layer's data is drawn with its owner's role. Sharing means handing tile URLs to someone else,
 *   so layers the recipient's role cannot read, or where row-level security (RLS) cannot tell what the recipient may see, are not
 *   handed over (removed from map responses and lists; their uid is not shown either).
 * - The check only runs `EXPLAIN (FORMAT JSON)` on the layer's SQL inside a READ ONLY transaction on the recipient's *login connection*
 *   (roles in db.yaml; same as strict mode in BeginUserSqlTransaction), without ANALYZE, so nothing runs. EXPLAIN still checks
 *   privileges (tables, columns, schemas) in ExecutorStart, so privileges through views and per-column GRANTs give the same answer
 *   (has_table_privilege would miss views and columns).
 * - *Failures fall to "cannot see"*: a privilege error (42501) is no_privilege, and any other failure (no connection settings, timeout,
 *   unreadable plan) is check_failed. A layer is handed over only when the check succeeded.
 * - RLS: rls when any table in the plan, or any partition parent of it, has relrowsecurity (privilege checks cannot see row-level
 *   security). Tables inside functions that do not appear in the plan (SECURITY DEFINER functions and the like) are not seen;
 *   this is an accepted limitation.
 * - No recipient role means role_required (strict mode asks the user to choose one).
 * - Not checked in simple mode (pg_role is not a boundary there).
 * - Even planning can run IMMUTABLE functions that fold to constants with the recipient's privileges. That stays within READ ONLY,
 *   GuardTransaction("stats") (statement_timeout) and the login role's privileges, but planning the owner's SQL on the recipient's
 *   connection must get human review.
 * - The same check (role and layer version) is remembered for a few seconds (as with role reloads; GRANT changes apply within seconds).
 * When changing: keep every unknown or failed outcome as a reason (never null).
 */

/**
 * One item to check. key is the caller's identifier (layer uid and version), sql is one SELECT statement (saved by the owner),
 * searchPath is the saved order (connection default when null).
 */
export interface ShareCheckItem {
    key: string
    sql: string
    searchPath: string[] | null
}

const CACHE_TTL_MS = 5_000
const cache = new Map<string, { at: number, result: ShareBlockReason | null }>()

/** Drops results older than a few seconds (a sweep on every call is enough; the table is small, proportional to the number of layers) */
const sweep = (now: number) => { for (const [k, v] of cache) { if (now - v.at > CACHE_TTL_MS) { cache.delete(k) } } }

/** Clears remembered results (for tests, and to check right after a role change) */
export const ClearShareCheckCache = () => cache.clear()

const SAVEPOINT = "kz_share_check"

/** SQLSTATE of a pg error (whether or not Query wrapped it with WrapQueryError) */
const errorCode = (e: unknown): string | undefined => {
    const direct = (e as { code?: unknown })?.code
    if (typeof direct === "string") { return direct }
    const parsed = _.parseJSON((e as Error)?.message)
    return typeof parsed?.code === "string" ? parsed.code : undefined
}

/**
 * Collects the tables read (schema and name) from an EXPLAIN (FORMAT JSON, VERBOSE) plan. Schema appears only with VERBOSE.
 * A table-reading node (with Relation Name) without Schema means the plan was not fully read, so complete = false (the caller does not
 * hand the layer over).
 */
const relationsOf = (plan: unknown): { relations: { nsp: string, rel: string }[], complete: boolean } => {
    const found = new Map<string, { nsp: string, rel: string }>()
    let complete = true
    const walk = (node: unknown) => {
        if (Array.isArray(node)) { node.forEach(walk); return }
        if (!_.isPlainObject(node)) { return }
        const o = node as Record<string, unknown>
        if (typeof o["Relation Name"] === "string") {
            if (typeof o["Schema"] === "string") {
                found.set(`${o["Schema"]}\u0000${o["Relation Name"]}`, { nsp: o["Schema"] as string, rel: o["Relation Name"] as string })
            } else {
                complete = false
            }
        }
        Object.values(o).forEach(walk)
    }
    walk(plan)
    return { relations: [...found.values()], complete }
}

// Whether any table in the plan has RLS enabled (including partition parents). Anyone can read pg_catalog
const RLS_SQL = `
SELECT pg_catalog.bool_or(c.relrowsecurity OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_partition_ancestors(c.oid) a JOIN pg_catalog.pg_class p ON p.oid = a.relid WHERE p.relrowsecurity
)) AS rls
FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[])) AS t(nsp, rel)
JOIN pg_catalog.pg_namespace n ON n.nspname = t.nsp
JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = t.rel
`

/**
 * Checks whether pgRole (the recipient's current role) can read items (key -> null = may hand over / a reason = do not).
 * All null outside strict mode. userUid is for the guard (the recipient's uid).
 */
export const CheckReadableByRole = async (
    pgRole: string | null | undefined, userUid: string | undefined, items: ShareCheckItem[],
): Promise<Map<string, ShareBlockReason | null>> => {
    const result = new Map<string, ShareBlockReason | null>()
    if (GetSqlMode() !== "strict") {
        items.forEach(i => result.set(i.key, null))
        return result
    }
    if (!pgRole) {
        items.forEach(i => result.set(i.key, "role_required"))
        return result
    }
    const now = Date.now()
    sweep(now)
    const todo: ShareCheckItem[] = []
    for (const i of items) {
        const hit = cache.get(`${pgRole}\u0000${i.key}`)
        if (hit) { result.set(i.key, hit.result) } else { todo.push(i) }
    }
    if (!todo.length) { return result }

    const decide = (key: string, reason: ShareBlockReason | null) => {
        result.set(key, reason)
        cache.set(`${pgRole}\u0000${key}`, { at: Date.now(), result: reason })
    }

    let begun: Awaited<ReturnType<typeof BeginUserSqlTransaction>>
    try {
        begun = await BeginUserSqlTransaction(pgRole, userUid, "stats", null)
    } catch (e) {
        console.warn("[SHARE_CHECK]", "could not begin the transaction on the role connection", pgRole, (e as Error)?.message)
        // Connection failures (role missing in PG, cannot sign in) are not remembered, so a fix applies at once
        todo.forEach(i => result.set(i.key, "check_failed"))
        return result
    }
    if ("reason" in begun) {
        const reason: ShareBlockReason = begun.reason === "role_required" ? "role_required" : "check_failed"
        todo.forEach(i => result.set(i.key, reason))
        return result
    }
    const { client } = begun
    try {
        for (const item of todo) {
            let reason: ShareBlockReason | null
            try {
                await Query({ text: `SAVEPOINT ${SAVEPOINT}` }, client)
                reason = await checkOne(client, item)
                await Query({ text: `RELEASE SAVEPOINT ${SAVEPOINT}` }, client)
            } catch (e) {
                // After a failed statement the transaction is aborted, so roll back to the savepoint before the next one
                reason = errorCode(e) === "42501" ? "no_privilege" : "check_failed"
                if (reason === "check_failed") { console.warn("[SHARE_CHECK]", "check failed", pgRole, item.key.slice(0, 19), errorCode(e), (e as Error)?.message?.slice(0, 200)) }
                try {
                    await Query({ text: `ROLLBACK TO SAVEPOINT ${SAVEPOINT}` }, client)
                } catch {
                    // If that fails, the rest are not checked (they fall to check_failed)
                    decide(item.key, reason)
                    todo.filter(i => !result.has(i.key)).forEach(i => result.set(i.key, "check_failed"))
                    return result
                }
            }
            decide(item.key, reason)
        }
    } finally {
        await RollbackAndRelease(client)
    }
    return result
}

/** Checks one item. Privilege errors and the like are thrown (the caller rolls back to the savepoint and turns them into a reason) */
const checkOne = async (client: Parameters<typeof UseSearchPath>[0], item: ShareCheckItem): Promise<ShareBlockReason | null> => {
    await UseSearchPath(client, item.searchPath)
    // User SQL, so $T{} and the like are not expanded
    const rows = await Query<{ "QUERY PLAN": unknown }>({ text: `EXPLAIN (FORMAT JSON, VERBOSE) ${item.sql}`, expandSchema: false }, client)
    const plan = (rows as { "QUERY PLAN": unknown }[] | null)?.[0]?.["QUERY PLAN"]
    // An unreadable plan is not handed over (so a misread never becomes "no tables" = may hand over)
    if (!Array.isArray(plan)) { return "check_failed" }
    const { relations, complete } = relationsOf(plan)
    if (!complete) { return "check_failed" }
    if (!relations.length) { return null }
    const rls = await Rows<{ rls: boolean | null }>(RLS_SQL, [relations.map(r => r.nsp), relations.map(r => r.rel)], client)
    return rls?.[0]?.rls ? "rls" : null
}
