// Types of user scenarios: an import Plan with the file and destination removed, saved under a name.
//   GET    /scenarios/user          list (everyone can see and use them; newest first)
//   GET    /scenarios/user/:uid     one scenario
//   POST   /scenarios/user          create (body UserScenarioCreate)
//   PUT    /scenarios/user/:uid     edit (body UserScenarioUpdate; the creator and admins only)
//   DELETE /scenarios/user/:uid     delete (the creator and admins only)
// The contents (plan) have the same shape as the plan of a pack scenario (ScenarioPlanDef). Every field that is written is fixed; there is no ask.
// A whole scenario has tables (how to read every sorted table) instead of plan, and only a whole scenario has grouping rules (series_rules);
// a one-table scenario never has them. tables has the same shape as tables of a pack scenario.
// A user scenario cannot have acquire (allowed hosts): allowed hosts feed the safe_fetch allowlist, so only packs may declare them.
// Must not depend on Node APIs.
import { z } from "zod"
import { ImportSeriesRulesSchema, type ImportSeriesRules } from "../ingest/series"
import {
    SCENARIO_TABLES_MAX, ScenarioPlanSchema, ScenarioTableSchema, ScenarioTablesProblems, type ScenarioDef, type ScenarioPlanDef, type ScenarioTableDef,
} from "../plugin/types"
import { ParseImportPlan, type ImportPlanInput, type ImportPlanIssue, type ImportTablePlan } from "./import"

export const USER_SCENARIO_TITLE_MAX = 100
export const USER_SCENARIO_HINT_MAX = 1000

/**
 * Running scheduled imports of other people that use this scenario (GET /scenarios/user/:uid/schedules; only for people who can edit it).
 * Editing a scenario changes the next runs (they always use the latest), so the list is shown before overwriting, and telling the owners is left to the editor.
 * The editor's own scheduled imports are not included.
 */
export interface UserScenarioScheduleUse {
    /** Display name of the owner of the scheduled import (null if none) */
    owner_name: string | null
    target_schema: string
    target_table: string
}

export type { ScenarioTableDef, ScenarioTableMatchDef } from "../plugin/types"

/**
 * Contents of a scenario: either a one-table scenario (plan) or a whole scenario (tables plus the grouping rules series_rules).
 * A whole scenario with series_rules null was saved from a zip that used only automatic grouping, no rules (every table is matched by match).
 */
export type UserScenarioBody =
    | { plan: ScenarioPlanDef, tables: null, series_rules: null }
    | { plan: null, tables: ScenarioTableDef[], series_rules: ImportSeriesRules | null }

/** One item of GET /scenarios/user */
export type UserScenarioRecord = UserScenarioRecordBase & UserScenarioBody
/** A one-table scenario (one that has plan) */
export type UserScenarioTableRecord = Extract<UserScenarioRecord, { tables: null }>
/** Whether it is a one-table scenario (a whole scenario is not used as a one-table candidate, for scheduled imports, or for "import with this scenario") */
export const IsTableUserScenario = (r: UserScenarioRecord): r is UserScenarioTableRecord => r.plan !== null

interface UserScenarioRecordBase {
    uid: string
    /** Version (when the latest version was written; ISO 8601). Goes into scenario.version of the import Plan. */
    version: string
    title: string
    hint: string | null
    /** Creator (the user who wrote the first version) */
    created_user_uid: string | null
    /** Display name of the creator (null if the user no longer exists) */
    created_user_name: string | null
    /** The user who wrote the latest version */
    updated_user_uid: string | null
    created_at: string
    updated_at: string
    /** Whether the current user can edit or delete it (the creator or an admin) */
    editable: boolean
    /** Number of scheduled imports that refer to this scenario (everyone's; deleting the scenario stops them) */
    schedule_count: number
}

const title = z.string().trim().min(1).max(USER_SCENARIO_TITLE_MAX)
const hint = z.string().trim().max(USER_SCENARIO_HINT_MAX).nullable().optional()
    .transform(v => v === undefined ? undefined : v === null || v === "" ? null : v)

const seriesRules = ImportSeriesRulesSchema.nullable().optional()
const userScenarioCreate = z.strictObject({ title, hint, plan: z.unknown().optional(), tables: z.unknown().optional(), series_rules: seriesRules })
const userScenarioUpdate = z.strictObject({ title: title.optional(), hint, plan: z.unknown().optional(), tables: z.unknown().optional(), series_rules: seriesRules })
// Shape of one entry of tables (plan is checked separately by CheckUserScenarioPlan)
const userScenarioTables = z.array(z.strictObject({ rule: ScenarioTableSchema.shape.rule, match: ScenarioTableSchema.shape.match, plan: z.unknown() }))
    .min(1).max(SCENARIO_TABLES_MAX)

/**
 * Body of POST /scenarios/user. Either plan (one table) or tables (whole). series_rules only together with tables.
 */
export interface UserScenarioCreate {
    title: string
    hint?: string | null
    plan?: ScenarioPlanDef
    tables?: ScenarioTableDef[]
    series_rules?: ImportSeriesRules | null
}
/**
 * Body of PUT /scenarios/user/:uid (only the fields written are changed). Sending plan makes it a one-table scenario, and sending tables makes it a whole scenario
 * (saved again; the other one and the rules are dropped or kept, see ResolveUserScenarioBody). Sending only series_rules changes just the rules of a whole scenario (null removes them).
 */
export type UserScenarioUpdate = Partial<UserScenarioCreate>

type ParseResult<T> = { ok: true, request: T } | { ok: false, issues: ImportPlanIssue[] }

const zodIssues = (error: z.ZodError, prefix: (string | number)[] = []): ImportPlanIssue[] => error.issues.map(i => ({
    path: [...prefix, ...i.path.filter((p): p is string | number => typeof p !== "symbol")],
    code: i.code,
    message: i.message,
}))

/**
 * Checks the plan of a user scenario. Besides the shape (ScenarioPlanSchema), a Plan built with a placeholder file and destination must pass Plan validation (ParseImportPlan).
 * A join with a position reference needs files acquired automatically, so it is not allowed. On success, returns the shape with defaults filled in by Plan validation
 * (so export and Plan building yield the same result).
 */
export const CheckUserScenarioPlan = (value: unknown): { ok: true, plan: ScenarioPlanDef } | { ok: false, issues: ImportPlanIssue[] } => {
    const shape = ScenarioPlanSchema.safeParse(value)
    if (!shape.success) { return { ok: false, issues: zodIssues(shape.error, ["plan"]) } }
    if (shape.data.join) {
        return { ok: false, issues: [{ path: ["plan", "join"], code: "custom", reason: "not_applicable", message: "join needs files acquired by a pack" }] }
    }
    const { defaultTable, fileImportable: _file, join: _join, indexes, geometryWithReference, ...part } = shape.data
    const checked = ParseImportPlan({
        version: 1, kind: "table",
        // The source name column (source_column) is allowed only with several inputs, so check it as if several inputs were read (saving an import that combined a zip includes it)
        source: { type: "upload", filename: "scenario", ...(part.source_column ? { entries: ["scenario"] } : {}) },
        target: { schema: "public", table: defaultTable },
        ...part,
    })
    if (!checked.ok) { return { ok: false, issues: checked.issues.map(i => ({ ...i, path: ["plan", ...i.path] })) } }
    if (checked.plan.kind !== "table") { return { ok: false, issues: [{ path: ["plan"], code: "custom", message: "table plan only" }] } }
    return {
        ok: true,
        plan: {
            ...ScenarioPlanOf(checked.plan),
            ...(indexes ? { indexes } : {}),
            ...(geometryWithReference ? { geometryWithReference } : {}),
        },
    }
}

/**
 * Checks tables of a whole scenario. Besides the shape, each plan goes through the same CheckUserScenarioPlan as a one-table scenario
 * (so defaults are filled in). Checks that involve the grouping rules, such as the range and overlap of rule, are done by ResolveUserScenarioBody (once the rules are decided).
 */
export const CheckUserScenarioTables = (value: unknown): { ok: true, tables: ScenarioTableDef[] } | { ok: false, issues: ImportPlanIssue[] } => {
    const shape = userScenarioTables.safeParse(value)
    if (!shape.success) { return { ok: false, issues: zodIssues(shape.error, ["tables"]) } }
    const tables: ScenarioTableDef[] = []
    for (const [i, t] of shape.data.entries()) {
        const plan = CheckUserScenarioPlan(t.plan)
        if (!plan.ok) { return { ok: false, issues: plan.issues.map(x => ({ ...x, path: ["tables", i, ...x.path] })) } }
        tables.push({ rule: t.rule, match: t.match, plan: plan.plan })
    }
    return { ok: true, tables }
}

/** Checks the shape and contents (plan, tables) of the body of POST /scenarios/user and PUT. How plan, tables and the rules combine is checked by ResolveUserScenarioBody. */
const parseBody = <T extends z.infer<typeof userScenarioUpdate>>(data: T): ParseResult<Pick<UserScenarioCreate, "plan" | "tables" | "series_rules">> => {
    if (data.plan !== undefined && data.tables !== undefined) {
        return { ok: false, issues: [{ path: ["tables"], code: "custom", message: "either plan or tables (not both)" }] }
    }
    const plan = data.plan === undefined ? undefined : CheckUserScenarioPlan(data.plan)
    if (plan && !plan.ok) { return plan }
    const tables = data.tables === undefined ? undefined : CheckUserScenarioTables(data.tables)
    if (tables && !tables.ok) { return tables }
    return {
        ok: true,
        request: {
            ...(plan ? { plan: plan.plan } : {}),
            ...(tables ? { tables: tables.tables } : {}),
            ...(data.series_rules !== undefined ? { series_rules: data.series_rules } : {}),
        },
    }
}

/** Validates the body of POST /scenarios/user (the combination of contents is checked with ResolveUserScenarioBody(null, ...)) */
export const ParseUserScenarioCreate = (value: unknown): ParseResult<UserScenarioCreate> => {
    const r = userScenarioCreate.safeParse(value ?? {})
    if (!r.success) { return { ok: false, issues: zodIssues(r.error) } }
    const body = parseBody(r.data)
    if (!body.ok) { return body }
    return { ok: true, request: { title: r.data.title, ...(r.data.hint !== undefined ? { hint: r.data.hint } : {}), ...body.request } }
}

/** Validates the body of PUT /scenarios/user/:uid (only the fields written are changed; the combination of contents is checked with ResolveUserScenarioBody(current contents, ...)) */
export const ParseUserScenarioUpdate = (value: unknown): ParseResult<UserScenarioUpdate> => {
    const r = userScenarioUpdate.safeParse(value ?? {})
    if (!r.success) { return { ok: false, issues: zodIssues(r.error) } }
    const body = parseBody(r.data)
    if (!body.ok) { return body }
    return {
        ok: true,
        request: {
            ...(r.data.title !== undefined ? { title: r.data.title } : {}),
            ...(r.data.hint !== undefined ? { hint: r.data.hint } : {}),
            ...body.request,
        },
    }
}

/**
 * Decides the contents to keep from the current contents (null when creating) and the request body.
 * - plan sent: a one-table scenario (tables and rules are dropped). Rules (non-null) cannot be sent together with plan.
 * - tables sent: a whole scenario. The rules are the ones sent, or if none were sent, those of the current whole scenario (none when it was a one-table scenario).
 * - neither sent: the current contents stay. Sending only rules changes the rules of a whole scenario (they cannot be attached to a one-table scenario).
 * For a whole scenario, the decided rules and tables are checked with ScenarioTablesProblems (range and overlap of rule, format of match and plan).
 * If the current contents are a one-table scenario that has rules, the rules are discarded.
 */
export const ResolveUserScenarioBody = (
    current: { plan: ScenarioPlanDef | null, tables: ScenarioTableDef[] | null, series_rules: ImportSeriesRules | null } | null,
    request: Pick<UserScenarioUpdate, "plan" | "tables" | "series_rules">,
): { ok: true, body: UserScenarioBody } | { ok: false, issues: ImportPlanIssue[] } => {
    const rulesOnPlan = (): { ok: false, issues: ImportPlanIssue[] } =>
        ({ ok: false, issues: [{ path: ["series_rules"], code: "custom", message: "series_rules needs tables (a scenario of one table has no series rules)" }] })
    const plan = request.plan ?? (request.tables ? null : current?.tables ? null : current?.plan ?? null)
    if (plan) {
        if (request.series_rules) { return rulesOnPlan() }
        return { ok: true, body: { plan, tables: null, series_rules: null } }
    }
    const tables = request.tables ?? current?.tables ?? null
    if (!tables) { return { ok: false, issues: [{ path: ["plan"], code: "custom", message: "either plan or tables is required" }] } }
    const rules = request.series_rules !== undefined ? request.series_rules : current?.tables ? current.series_rules : null
    const problems = ScenarioTablesProblems(tables, rules)
    if (problems.length) { return { ok: false, issues: problems.map(p => ({ path: ["tables", ...p.path], code: "custom", message: p.message })) } }
    return { ok: true, body: { plan: null, tables, series_rules: rules } }
}

/**
 * Import Plan (table) to a scenario plan ("save as a scenario"; every field that is written is fixed).
 * Removes the file (source), destination (target), scenario references (scenario, user_scenario) and the estimated flag (estimated); the default table name is the destination's table name.
 * The per-input SRIDs (geometry.input_srids) are values per name inside the file, so they are not copied. entries, layers and input_reads of source
 * (which files were read and how) belong to the file, so they are not copied either.
 */
export const ScenarioPlanOf = (plan: ImportTablePlan): ScenarioPlanDef => {
    const { version: _version, kind: _kind, source: _source, target, scenario: _scenario, user_scenario: _user, estimated: _estimated, geometry, ...rest } = plan
    const g: ScenarioPlanDef["geometry"] = geometry.type === "native" ? (({ input_srids: _srids, ...n }) => n)(geometry) : geometry
    return { ...rest, geometry: g, defaultTable: target.table, fileImportable: true }
}

/**
 * Scenario plan plus source plus destination to an import Plan (at every run of a scheduled import). The reverse of CheckUserScenarioPlan.
 * Indexes (indexes) and position references (geometryWithReference) are not used by user scenarios (they do not go into the Plan; packs look them up by id at run time).
 * ref marks which scenario and which version (user_scenario of the Plan). The caller validates the result with ParseImportPlan.
 */
export const UserScenarioImportPlan = (
    plan: ScenarioPlanDef, source: ImportTablePlan["source"], target: Extract<ImportPlanInput, { kind: "table" }>["target"], ref?: ImportTablePlan["user_scenario"],
): ImportPlanInput => {
    const { defaultTable: _table, fileImportable: _file, join: _join, indexes: _indexes, geometryWithReference: _ref, source_column, ...part } = plan
    // The source name column only with several inputs (not for a source of a single file or URL)
    const multi = "entries" in source && !!(source.entries?.length || source.layers?.length)
    // The source, destination and scenario marker belong to the scheduled import (its owner), so they come after the scenario's plan and cannot be overwritten by it
    // (plan is a strictObject and cannot hold them anyway; this is defense in depth).
    return { ...structuredClone(part), ...(source_column && multi ? { source_column } : {}), version: 1, kind: "table", source, target, ...(ref ? { user_scenario: ref } : {}) } as ImportPlanInput
}

/**
 * Source columns that a scenario plan reads (the columns used by the column settings and by how the position is built). With a conversion SQL (transform), the column settings
 * refer to the SQL's output column names, so the file's columns are unknown (empty).
 */
export const UserScenarioSourceColumns = (plan: ScenarioPlanDef): string[] => {
    if (plan.transform) { return [] }
    const g = plan.geometry
    const fromGeometry = g.type === "xy" ? [g.x, g.y] : g.type === "geocode" ? g.sources : "source" in g ? [g.source] : []
    return [...new Set([...(plan.columns ?? []).map(c => c.source), ...fromGeometry])]
}

/**
 * Whether a saved scenario matches a dropped file (user scenarios have no detect). It matches when the format is the same and the file has all the source columns
 * the scenario reads (UserScenarioSourceColumns). A scenario without columns, or with a conversion SQL, would match anything because the file's columns are unknown, so it never matches.
 * Even a match is not applied automatically; it only shows "import with this scenario".
 */
export const MatchesUserScenario = (plan: ScenarioPlanDef, file: { format: string, columns: readonly string[] }): boolean => {
    if (plan.format !== file.format || !plan.columns?.length) { return false }
    const needed = UserScenarioSourceColumns(plan)
    if (!needed.length) { return false }
    const names = new Set(file.columns)
    return needed.every(n => names.has(n))
}

/**
 * What is needed to match one sorted table against a whole scenario.
 * rule: the row number of the grouping rule if all the table's inputs match the same rule row (same as SeriesGroup.rule of GroupImportSeries), otherwise null.
 * columns: column names found by the preread (the columns present in all inputs if there are several). null if any input is unknown (no matching by column names).
 */
export interface ScenarioTableFacts {
    rule: number | null
    format: string
    columns: readonly string[] | null
}

/**
 * Builds the table's facts from per-input facts (the grouping rule number and the preread column names; null if columns are unknown).
 * Used the same way when saving at the end of the import flow, when matching, and by the server-side grouping of scheduled imports.
 */
export const ScenarioTableFactsOf = (format: string, inputs: readonly { rule: number | null, columns: readonly string[] | null }[]): ScenarioTableFacts => {
    const rules = [...new Set(inputs.map(i => i.rule))]
    const known = inputs.length > 0 && inputs.every(i => i.columns?.length)
    const columns = known ? inputs.slice(1).reduce<string[]>((acc, i) => acc.filter(c => i.columns!.includes(c)), [...inputs[0].columns!]) : null
    return { rule: rules.length === 1 ? rules[0] : null, format, columns: columns?.length ? columns : null }
}

/**
 * Picks the entry of tables of a whole scenario that applies to a table (its index; null if none, in which case the usual automatic detection applies).
 * 1. An entry with the same rule and the same format (a table of the same rule with a different format is not matched; those moved to match are found in step 2).
 * 2. An entry whose match has the same format and whose match.columns are all among the table's columns (the earlier one in tables wins; when saving, they are ordered by number of columns, most first).
 */
export const WholeScenarioTableOf = (tables: readonly ScenarioTableDef[], facts: ScenarioTableFacts): number | null => {
    if (facts.rule !== null) {
        const i = tables.findIndex(t => t.rule === facts.rule && t.plan.format === facts.format)
        if (i >= 0) { return i }
    }
    if (!facts.columns) { return null }
    const names = new Set(facts.columns)
    const j = tables.findIndex(t => t.match !== null && t.match.format === facts.format && t.match.columns.every(c => names.has(c)))
    return j >= 0 ? j : null
}

/**
 * Exports a user scenario as a pack definition (ScenarioDef). Fields a pack needs but a user scenario lacks (id, group, publisher, licenseClass, license,
 * attribution, version, homepage) are written as empty values (whoever makes the pack fills them in; checkPack fails otherwise).
 * title and hint are written in the single language locale. A whole scenario writes tables and seriesRules instead of plan.
 */
export const ExportUserScenario = (
    scenario: Pick<UserScenarioRecord, "title" | "hint"> & { plan: ScenarioPlanDef | null, tables?: ScenarioTableDef[] | null, series_rules?: ImportSeriesRules | null },
    locale: string,
): ScenarioDef => ({
    id: "",
    group: "",
    title: { [locale]: scenario.title },
    ...(scenario.hint ? { hint: { [locale]: scenario.hint } } : {}),
    publisher: { [locale]: "" },
    version: "",
    licenseClass: "" as ScenarioDef["licenseClass"],
    license: "",
    attribution: "",
    homepage: "",
    ...(scenario.tables
        ? { tables: scenario.tables, ...(scenario.series_rules ? { seriesRules: scenario.series_rules } : {}) }
        : { plan: scenario.plan! }),
})
