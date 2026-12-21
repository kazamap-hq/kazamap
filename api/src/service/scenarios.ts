import { RequestEvent, RequestParams } from "@src/app"
import { ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { GetImportConfig } from "@src/manager/ingest/store"
import { FetchReferenceRelation, ReferenceError } from "@src/manager/ingest/code_join"
import { MasterNotLoadedError, ScenarioScopeValues } from "@src/manager/ingest/reference"
import { RoleMissingFor, RoleNotConfiguredError } from "@src/manager/role_conn"
import { ServiceDef } from "@src/router"
import { BuildScenarioPlan, BuildScenarioRasterPlan, ScenarioGeometryReferences, ScenarioRasterName } from "kazamap-shared/ingest/scenarios"
import { ScenarioEntries, ScenarioGroups, ScenarioOf, RasterScenarioOf, ReferenceOf } from "kazamap-shared/plugin/registry"
import type { ScenarioDef } from "kazamap-shared/plugin/types"
import { ParseImportPlan } from "kazamap-shared/types/import"
import { ParseScenarioListQuery, ParseScenarioPlanRequest, ScenarioList } from "kazamap-shared/types/scenarios"
import { ParseUserScenarioCreate, ParseUserScenarioUpdate, ResolveUserScenarioBody } from "kazamap-shared/types/user_scenarios"
import type { UserRole } from "kazamap-shared/types/auth"
import { GetUserScenarioRow, InsertUserScenarioVersion, ListScenarioScheduleUses, ListUserScenarioRows, ToUserScenarioRecord, UserScenarioBodyOf, UserScenarioRow } from "@src/manager/user_scenarios"
import { StopSchedulesForScenario } from "@src/manager/ingest/schedule"

// Open-data scenarios. The definitions are the pack manifests (data only).
//   GET  /scenarios?region=<region>&provides=<reference data kind>  list of manifests (with the source too)
//   POST /scenarios/:id/plan   range and destination -> ImportPlanInput (validated; nothing is imported: pass it to POST /imports)
//   GET/POST/PUT/DELETE /scenarios/user[/:uid]  user scenarios (everyone can see and use them; only the creator and admins can edit or delete)
//   GET  /scenarios/user/:uid/schedules  other people's running schedules that use the scenario (only for those who can edit; the list before overwriting)
//   GET  /scenarios/:id/scopes/:scope  list of range values (the list declaration of the range; from imported reference data or a region master)
// The web UI looks up the same thing (packs of the active regions) from its registry and builds the Plan with the same function (BuildScenarioPlan).
// Only packs of regions active in regions of app.yaml are served (a disabled region is not in the list and no Plan is built for it)

const scenarioError = (reason: "invalid_request" | "invalid_plan" | "master_not_loaded" | "reference_not_found" | "reference_invalid" | "permission_denied" | "role_not_configured" | "role_required", statusCode: number, extra: { message?: string, detail?: unknown } = {}): ResponseData => ({
    ...ResponseApiError({ position: "SCENARIOS", reason, ...extra }),
    statusCode,
})

/**
 * The list of manifests does not include the values of the data file list (list.data, e.g. 30k building-outline tiles)
 * (what the registry read; same shape as the web UI registry = list.data only. Values come from GET /scenarios/:id/scopes/:scope)
 */
const withoutScopeData = (p: ScenarioDef): ScenarioDef => !p.acquire?.scopes?.some(s => s.list && "data" in s.list) ? p : {
    ...p, acquire: { ...p.acquire, scopes: p.acquire.scopes.map(s => s.list && "data" in s.list ? (({ values: _values, ...rest }) => rest)(s) : s) },
}

/** Roles that can edit or delete other people's user scenarios. */
const USER_SCENARIO_ADMIN_ROLES: UserRole[] = ["admin", "system"]

/** Whether the current user can edit or delete (the creator or an admin). */
const canEditUserScenario = (row: Pick<UserScenarioRow, "created_user_uid">, event: RequestEvent) => {
    const user = event.userInfo?.user
    return (!!user?.uid && row.created_user_uid === user.uid) || USER_SCENARIO_ADMIN_ROLES.includes(user?.role ?? "guest")
}

const ScenariosService = () => {

    /**
     * GET /scenarios/:id/scopes/:scope - list of range values ({ value, label }; only ranges that have a list, else 404). Reference data is read with the effective role,
     * and 404 reference_not_found when absent. The region master list (list.master) also returns labels and parents, and 503 master_not_loaded when it has not been copied
     */
    const scopeValues = async (path: string[], event: RequestEvent): Promise<ResponseData> => {
        const user = event.userInfo?.user
        // A regular user who has not chosen a role does not read reference data with the connection role
        if (RoleMissingFor(user)) { return scenarioError("role_required", 403) }
        try {
            const values = await ScenarioScopeValues(path[0], path[2], user?.pgRole ?? null, user?.uid ?? null)
            return values ? ResponseJson(values) : ResponseStatusCode(404)
        } catch (e) {
            if (e instanceof ReferenceError) { return scenarioError(e.reason, e.reason === "reference_not_found" ? 404 : 422, { message: e.message }) }
            if (e instanceof MasterNotLoadedError) { return scenarioError("master_not_loaded", 503, { message: e.message }) }
            if (e instanceof RoleNotConfiguredError) { return scenarioError(e.reason, e.statusCode) }
            if ((e as { code?: string })?.code === "42501") { return scenarioError("permission_denied", 403) }
            throw e
        }
    }

    /** GET /scenarios - list of manifests. Narrow by region (pack id) and provides (reference data kind) */
    const get_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            if (path.length === 3 && path[1] === "scopes") { return scopeValues(path, event) }
            if (path.length !== 0) { return ResponseStatusCode(404) }
            const parsed = ParseScenarioListQuery((params.queryString ?? {}) as Record<string, unknown>)
            if (!parsed.ok) { return scenarioError("invalid_request", 400, { message: parsed.message }) }
            const { region } = parsed.query
            // For the same table kind (sameTableAs), use the scenario of the earlier kind
            const def = parsed.query.provides ? ReferenceOf(parsed.query.provides) : null
            const provides = parsed.query.provides ? def?.sameTableAs ?? def?.id ?? parsed.query.provides : undefined
            const scenarios = ScenarioEntries()
                .filter(e => (!region || e.region === region) && (!provides || e.scenario.provides?.reference === provides))
                .map(e => ({ ...withoutScopeData(e.scenario), region: e.region }))
            const list: ScenarioList = { groups: ScenarioGroups().filter(g => scenarios.some(p => p.group === g.id)), scenarios }
            return ResponseJson(list)
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * POST /scenarios/:id/plan - the Plan (ImportPlanInput) of a scenario. The body is ScenarioPlanRequest (range and destination; a raster scenario takes range and name).
     * The range values and the destination shape are checked by Plan validation (ParseImportPlan); failures are 400 invalid_plan with issues.
     * Privileges on the destination and whether the table exists are not checked (POST /imports checks them on accept)
     */
    const post_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            if (path.length !== 2 || path[1] !== "plan") { return ResponseStatusCode(404) }
            const scenario = ScenarioOf(path[0])
            const raster = scenario ? null : RasterScenarioOf(path[0])
            if (!scenario && !raster) { return ResponseStatusCode(404) }
            const parsed = ParseScenarioPlanRequest(params.data)
            if (!parsed.ok) { return scenarioError("invalid_request", 400, { message: parsed.message }) }
            if (raster) {
                // Raster scenario (kind: "raster"): there is no destination table, only the name shown in the list. The default name is in the default language of the pack
                const { source, name } = parsed.request
                const scopes = source.type === "scenario" ? source.scopes : {}
                const plan = BuildScenarioRasterPlan(raster, { source, name: name ?? ScenarioRasterName(raster, scopes, Object.keys(raster.title)[0] ?? "") })
                const checked = ParseImportPlan(plan)
                if (!checked.ok) { return scenarioError("invalid_plan", 400, { detail: checked.issues }) }
                return ResponseJson(plan)
            }
            if (!scenario) { return ResponseStatusCode(404) }
            const { source, schema, table, create_schema, replace } = parsed.request
            const config = GetImportConfig()
            const reference = scenario.provides ? config.reference[scenario.provides.reference] : null
            // Geometry when there is reference data (geometryWithReference): whether the needed reference data exists and is readable with the effective role
            const references: string[] = []
            for (const kind of ScenarioGeometryReferences(scenario)) {
                // A regular user who has not chosen a role is built as unable to read (a strict-mode user with no role makes FetchReferenceRelation throw)
                const rel = RoleMissingFor(event.userInfo?.user) ? null : await FetchReferenceRelation(kind, event.userInfo?.user?.pgRole ?? null).catch(() => null)
                if (rel?.readable) { references.push(kind) }
            }
            const plan = BuildScenarioPlan(scenario, {
                references,
                source,
                schema: schema ?? reference?.schema ?? config.default_schema,
                table: table ?? reference?.table ?? scenario.plan.defaultTable,
                create_schema,
                replace: replace ?? false,
            })
            const checked = ParseImportPlan(plan)
            if (!checked.ok) { return scenarioError("invalid_plan", 400, { detail: checked.issues }) }
            return ResponseJson(plan)
        },
        { role: "user", enableSubPath: true },
    ]

    // ------------------------------------------------------------------ user scenarios
    //
    // SECURITY (user-supplied SQL, privileges): user scenarios can be seen and used by everyone. The transform inside (a DuckDB SELECT) runs as an import of the user who uses it, with that user's
    // effective role (import acceptance, the DuckDB check and finally PG are the same as for a normal import). Here it is only stored; nothing is imported.
    // Before saving, the Plan check with a provisional file and destination (CheckUserScenarioPlan) runs. acquire (allowed hosts) cannot be held (packs only)

    /**
     * GET /scenarios/user - list (newest first). GET /scenarios/user/:uid - one.
     * GET /scenarios/user/:uid/schedules - other people's running schedules that use the scenario (UserScenarioScheduleUse[]). Only for those who can edit (the creator and admins;
     * others get 403). An edit takes effect from the next run, so the screen shows this before overwriting and asks for confirmation
     */
    const get_user: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            if (path.length === 2 && path[1] === "schedules") {
                const row = await GetUserScenarioRow(path[0])
                if (!row) { return ResponseStatusCode(404) }
                if (!canEditUserScenario(row, event)) { return scenarioError("permission_denied", 403) }
                return ResponseJson(await ListScenarioScheduleUses(row.uid, event.userInfo?.user?.uid ?? null))
            }
            if (path.length === 1) {
                const row = await GetUserScenarioRow(path[0])
                return row ? ResponseJson(ToUserScenarioRecord(row, canEditUserScenario(row, event))) : ResponseStatusCode(404)
            }
            if (path.length) { return ResponseStatusCode(404) }
            const rows = await ListUserScenarioRows()
            return ResponseJson(rows.map(r => ToUserScenarioRecord(r, canEditUserScenario(r, event))))
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * POST /scenarios/user - creates (body UserScenarioCreate; plan = one table, or tables = the whole scenario). The response is UserScenarioRecord (201)
     */
    const post_user: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            if ((params.path ?? []).length) { return ResponseStatusCode(404) }
            const parsed = ParseUserScenarioCreate(params.data)
            if (!parsed.ok) { return scenarioError("invalid_plan", 400, { detail: parsed.issues }) }
            const body = ResolveUserScenarioBody(null, parsed.request)
            if (!body.ok) { return scenarioError("invalid_plan", 400, { detail: body.issues }) }
            const uid = await InsertUserScenarioVersion({
                uid: null, title: parsed.request.title, hint: parsed.request.hint ?? null, ...body.body, user_uid: event.userInfo?.user?.uid ?? null,
            })
            const row = (await GetUserScenarioRow(uid))!
            return { ...ResponseJson(ToUserScenarioRecord(row, true)), statusCode: 201 }
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * PUT /scenarios/user/:uid - edits (body UserScenarioUpdate; only the fields written change; plan and tables are replaced by whichever is sent = ResolveUserScenarioBody).
     * Only the creator and admins (others get 403)
     */
    const put_user: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            const row = path.length === 1 ? await GetUserScenarioRow(path[0]) : null
            if (!row) { return ResponseStatusCode(404) }
            if (!canEditUserScenario(row, event)) { return scenarioError("permission_denied", 403) }
            const parsed = ParseUserScenarioUpdate(params.data)
            if (!parsed.ok) { return scenarioError("invalid_plan", 400, { detail: parsed.issues }) }
            const body = ResolveUserScenarioBody(UserScenarioBodyOf(row), parsed.request)
            if (!body.ok) { return scenarioError("invalid_plan", 400, { detail: body.issues }) }
            await InsertUserScenarioVersion({
                uid: row.uid,
                title: parsed.request.title ?? row.title,
                hint: parsed.request.hint !== undefined ? parsed.request.hint : row.hint,
                ...body.body,
                user_uid: event.userInfo?.user?.uid ?? null,
            })
            const latest = (await GetUserScenarioRow(row.uid))!
            return ResponseJson(ToUserScenarioRecord(latest, true))
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * DELETE /scenarios/user/:uid - deletes (imported tables and import records remain). Only the creator and admins (others get 403).
     * Schedules that reference it are stopped (disabled_reason = scenario_deleted; stopped_schedules in the response is the count)
     */
    const delete_user: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            const row = path.length === 1 ? await GetUserScenarioRow(path[0]) : null
            if (!row) { return ResponseStatusCode(404) }
            if (!canEditUserScenario(row, event)) { return scenarioError("permission_denied", 403) }
            await InsertUserScenarioVersion({ uid: row.uid, title: row.title, hint: row.hint, ...UserScenarioBodyOf(row), user_uid: event.userInfo?.user?.uid ?? null, deleted: true })
            // Stop the schedules that reference it (other people's too; the screen shows the count and asks before deleting)
            const stopped = await StopSchedulesForScenario(row.uid, row.title, event.userInfo?.user?.uid ?? null)
            return ResponseJson({ uid: row.uid, stopped_schedules: stopped })
        },
        { role: "user", enableSubPath: true },
    ]

    return {
        get_index,
        post_index,
        get_user,
        post_user,
        put_user,
        delete_user,
    }
}

export default ScenariosService
