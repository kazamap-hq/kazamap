import { First, Rows, pgClient } from "kazamap-shared/helpers/db"
import type { ImportSeriesRules } from "kazamap-shared/ingest/series"
import type { ScenarioPlanDef } from "kazamap-shared/plugin/types"
import type { ScenarioTableDef, UserScenarioBody, UserScenarioRecord, UserScenarioScheduleUse } from "kazamap-shared/types/user_scenarios"

// Registry of users' import scenarios: kazamap_meta.import_scenarios (immutable log) + import_scenarios_live.
// Everyone can see and use them. Only the creator and admins can edit or delete them (checked in service/scenarios.ts). The contents
// are either a validated ScenarioPlanDef (one table) or tables (a whole scenario), never both (a CHECK in the database enforces it too).

export interface UserScenarioRow {
    uid: string
    title: string
    hint: string | null
    plan: ScenarioPlanDef | null
    tables: ScenarioTableDef[] | null
    series_rules: ImportSeriesRules | null
    created_user_uid: string | null
    updated_user_uid: string | null
    created_user_name: string | null
    created_at: Date
    updated_at: Date
    schedule_count: number
}

const SELECT = `
    SELECT s.uid, s.title, s.hint, s.plan, s.tables, s.series_rules, s.created_user_uid, s.updated_user_uid, u.display_name AS created_user_name, s.created_at, s.updated_at,
        (SELECT pg_catalog.count(*)::int FROM $T{import_schedules_live} AS sc WHERE sc.scenario_uid = s.uid) AS schedule_count
    FROM $T{import_scenarios_live} s
    LEFT JOIN $T{users_live} u ON u.uid = s.created_user_uid`

/** One scenario row (null if not found) */
export const GetUserScenarioRow = (uid: string, client?: pgClient) =>
    First<UserScenarioRow>(`${SELECT} WHERE s.uid = $1`, [uid], client)

/** List, newest first */
export const ListUserScenarioRows = async (client?: pgClient) =>
    await Rows<UserScenarioRow>(`${SELECT} ORDER BY s.updated_at DESC, s.uid`, [], client) ?? []

/** Adds a new version (create, edit, delete). Creates a new scenario when uid is null. Returns the uid of the added row */
export const InsertUserScenarioVersion = async (values: {
    uid: string | null
    title: string
    hint: string | null
    user_uid: string | null
    deleted?: boolean
} & UserScenarioBody, client?: pgClient): Promise<string> => {
    const json = (v: unknown) => v ? JSON.stringify(v) : null
    const row = await First<{ uid: string }>(`
        INSERT INTO $T{import_scenarios} (uid, created_user_uid, title, hint, plan, tables, series_rules, deleted_at)
        VALUES (COALESCE($1, $T{gen_uid}()), $2, $3, $4, $5, $6, $7, CASE WHEN $8::boolean THEN pg_catalog.clock_timestamp() END)
        RETURNING uid`,
    [values.uid, values.user_uid, values.title, values.hint, json(values.plan), json(values.tables), json(values.series_rules), values.deleted === true], client)
    return row!.uid
}

/**
 * The body of a registry row (UserScenarioBody). series_rules stored with a one-table scenario are dropped.
 */
export const UserScenarioBodyOf = (row: Pick<UserScenarioRow, "plan" | "tables" | "series_rules">): UserScenarioBody =>
    row.tables ? { plan: null, tables: row.tables, series_rules: row.series_rules ?? null } : { plan: row.plan!, tables: null, series_rules: null }

/** The API form of a row. editable is whether the requester may edit it */
export const ToUserScenarioRecord = (row: UserScenarioRow, editable: boolean): UserScenarioRecord => ({
    uid: row.uid,
    version: new Date(row.updated_at).toISOString(),
    title: row.title,
    hint: row.hint,
    ...UserScenarioBodyOf(row),
    created_user_uid: row.created_user_uid,
    created_user_name: row.created_user_name,
    updated_user_uid: row.updated_user_uid,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    editable,
    schedule_count: row.schedule_count ?? 0,
})

/**
 * Other people's enabled schedules that use this scenario (the list shown before overwriting it).
 * Schedules of exceptUserUid (the editor) are excluded, and so are disabled ones, which have no next run.
 */
export const ListScenarioScheduleUses = async (scenarioUid: string, exceptUserUid: string | null, client?: pgClient): Promise<UserScenarioScheduleUse[]> =>
    await Rows<UserScenarioScheduleUse>(`
        SELECT u.display_name AS owner_name, sc.target_schema, sc.target_table
        FROM $T{import_schedules_live} AS sc
        LEFT JOIN $T{users_live} AS u ON u.uid = sc.created_user_uid
        WHERE sc.scenario_uid = $1 AND sc.enabled AND sc.created_user_uid IS DISTINCT FROM $2
        ORDER BY sc.created_at DESC, sc.uid`, [scenarioUid, exceptUserUid], client) ?? []
