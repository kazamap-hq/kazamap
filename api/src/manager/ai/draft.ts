import { First, Rows } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import type { AppConfig } from "kazamap-shared/types/setup"
import {
    AI_DRAFT_DEFAULT_MAX_BODY_BYTES, AI_DRAFT_DEFAULT_TTL_DAYS,
    type AiDraft, type AiDraftKind, type AiDraftListItem, type AiDraftPutRequest, type AiDraftSummary,
} from "kazamap-shared/types/ai"

// AI drafts: what an AI produced for a user to open and review on screen (table ai_drafts).
//
// SECURITY (authorization of draft reads): a draft carries no privileges and its body is not inspected here; the screen that opens it
// validates it, and execution goes through the normal APIs with the normal permissions.
// - Only the user who stored a draft can list, read, mark or discard it: user_uid is part of every WHERE clause. Other users and admins get 404
//   (existence is not revealed).
// - A draft past its expiry (created_at + the current ai.draft.ttl_days, evaluated at read time) is 404 even before gc deletes it.
// - Only the owner can overwrite a uid. A uid owned by someone else yields 404 and is never overwritten (ON CONFLICT ... WHERE keeps it one statement).
// - The current role (use_role for API keys) is only recorded when the draft is stored; opening a draft does not switch roles.

type Row = {
    uid: string, kind: AiDraftKind, body?: Record<string, unknown>, body_version: number, pg_role: string | null,
    created_at: Date, executed_at: Date | null, result?: Record<string, unknown> | null,
}

const SUMMARY_COLUMNS = "uid, kind, body_version, pg_role, created_at, executed_at"
/** Whether the draft is still alive ($ttl is the current ttl_days in seconds). */
const alive = (ttl: string) => `created_at > pg_catalog.now() - pg_catalog.make_interval(secs => ${ttl}::double precision)`

const DAY_MS = 24 * 60 * 60 * 1000

const toSummary = (r: Row, ttlDays: number): AiDraftSummary => ({
    uid: r.uid.trim(),
    kind: r.kind,
    body_version: r.body_version,
    pg_role: r.pg_role,
    created_at: r.created_at.toISOString(),
    expires_at: new Date(r.created_at.getTime() + ttlDays * DAY_MS).toISOString(),
    executed_at: r.executed_at?.toISOString() ?? null,
})

/** The ai.draft settings. Missing or malformed values fall back to the defaults (the shape is validated by CheckAiConfig). */
export const GetAiDraftConfig = (): { ttlDays: number, maxBodyBytes: number } => {
    const draft = (GetConfig<AppConfig>("app") || {}).ai?.draft
    const ttl = draft?.ttl_days
    const max = draft?.max_body_bytes
    return {
        ttlDays: typeof ttl === "number" && Number.isFinite(ttl) && ttl > 0 ? ttl : AI_DRAFT_DEFAULT_TTL_DAYS,
        maxBodyBytes: Number.isInteger(max) && max! > 0 ? max! : AI_DRAFT_DEFAULT_MAX_BODY_BYTES,
    }
}

/**
 * Stores a draft. Re-storing a uid owned by the same user replaces it (created time and role are renewed and the executed mark is cleared).
 * Returns null if the uid belongs to another user.
 */
export const PutAiDraft = async (uid: string, userUid: string, pgRole: string | null, req: AiDraftPutRequest): Promise<AiDraftSummary | null> => {
    const row = await First<Row>(
        `INSERT INTO $T{ai_drafts} AS d (uid, user_uid, kind, body, body_version, pg_role, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, pg_catalog.clock_timestamp())
         ON CONFLICT (uid) DO UPDATE SET
             kind = EXCLUDED.kind, body = EXCLUDED.body, body_version = EXCLUDED.body_version, pg_role = EXCLUDED.pg_role,
             created_at = EXCLUDED.created_at, executed_at = NULL, result = NULL
         WHERE d.user_uid = EXCLUDED.user_uid
         RETURNING ${SUMMARY_COLUMNS}`,
        [uid, userUid, req.kind, req.body, req.body_version, pgRole],
    )
    return row ? toSummary(row, GetAiDraftConfig().ttlDays) : null
}

/** The user's own draft if it has not expired; null otherwise. */
export const GetAiDraft = async (uid: string, userUid: string): Promise<AiDraft | null> => {
    const { ttlDays } = GetAiDraftConfig()
    const row = await First<Row>(
        `SELECT ${SUMMARY_COLUMNS}, body, result FROM $T{ai_drafts} WHERE uid = $1 AND user_uid = $2 AND ${alive("$3")}`,
        [uid, userUid, ttlDays * DAY_MS / 1000],
    )
    return row ? { ...toSummary(row, ttlDays), body: row.body!, result: row.result ?? null } : null
}

/**
 * The user's own live drafts that have not been run yet, newest first (without body).
 * A newer style draft for the same layer (and map) replaces the older ones, so only the newest is returned, and none once the newest has been saved.
 */
export const ListAiDrafts = async (userUid: string): Promise<AiDraftListItem[]> => {
    const { ttlDays } = GetAiDraftConfig()
    const rows = await Rows<Row & { layer_uid: string | null, map_uid: string | null }>(
        `SELECT ${SUMMARY_COLUMNS}, layer_uid, map_uid FROM (
             SELECT *, pg_catalog.row_number() OVER (
                 PARTITION BY kind, layer_uid, map_uid, CASE WHEN kind = 'style' THEN NULL ELSE uid END ORDER BY created_at DESC, uid
             ) AS n
             FROM (
                 SELECT ${SUMMARY_COLUMNS},
                        CASE WHEN kind = 'style' THEN body->>'layer_uid' END AS layer_uid,
                        CASE WHEN kind = 'style' THEN body->>'map_uid' END AS map_uid
                 FROM $T{ai_drafts} WHERE user_uid = $1 AND ${alive("$2")}
             ) d
         ) d WHERE n = 1 AND executed_at IS NULL ORDER BY created_at DESC, uid`,
        [userUid, ttlDays * DAY_MS / 1000],
    )
    return (rows ?? []).map(r => ({ ...toSummary(r, ttlDays), target: r.layer_uid ? { layer_uid: r.layer_uid, map_uid: r.map_uid } : null }))
}

/**
 * Discards the user's own live draft. For a style draft, the older unsaved ones for the same layer (and map) go too
 * (ListAiDrafts hides them behind this one, so they would otherwise come back). Returns the uids deleted (empty if the user has no such live draft).
 */
export const DeleteAiDraft = async (uid: string, userUid: string): Promise<string[]> => {
    const rows = await Rows<{ uid: string }>(
        `DELETE FROM $T{ai_drafts} d
         USING (SELECT uid, kind, body, created_at FROM $T{ai_drafts} WHERE uid = $1 AND user_uid = $2 AND ${alive("$3")}) t
         WHERE d.user_uid = $2 AND (d.uid = t.uid OR (
             t.kind = 'style' AND d.kind = 'style' AND d.executed_at IS NULL AND d.created_at <= t.created_at
             AND d.body->>'layer_uid' = t.body->>'layer_uid' AND d.body->>'map_uid' IS NOT DISTINCT FROM t.body->>'map_uid'
         ))
         RETURNING d.uid`,
        [uid, userUid, GetAiDraftConfig().ttlDays * DAY_MS / 1000],
    )
    return (rows ?? []).map(r => r.uid.trim())
}

/** Marks a draft as executed (repeatable; the last result wins). Returns null if the user has no live draft. The expiry is not extended. */
export const MarkAiDraftExecuted = async (uid: string, userUid: string, result: Record<string, unknown> | null): Promise<AiDraftSummary | null> => {
    const { ttlDays } = GetAiDraftConfig()
    const row = await First<Row>(
        `UPDATE $T{ai_drafts} SET executed_at = pg_catalog.clock_timestamp(), result = $3
         WHERE uid = $1 AND user_uid = $2 AND ${alive("$4")}
         RETURNING ${SUMMARY_COLUMNS}`,
        [uid, userUid, result, ttlDays * DAY_MS / 1000],
    )
    return row ? toSummary(row, ttlDays) : null
}

/** Deletes expired drafts (called from the import queue's gc, using the current ttl_days). Returns the number deleted. */
export const CleanupAiDrafts = async (): Promise<number> => {
    const row = await First<{ count: string }>(
        `WITH d AS (DELETE FROM $T{ai_drafts} WHERE created_at <= pg_catalog.now() - pg_catalog.make_interval(secs => $1::double precision) RETURNING 1)
         SELECT pg_catalog.count(*) AS count FROM d`,
        [GetAiDraftConfig().ttlDays * DAY_MS / 1000],
    )
    return Number(row?.count ?? 0)
}
