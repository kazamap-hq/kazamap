// Types of the API for listing open data scenarios and generating Plans.
//   GET  /scenarios?region=<region>&provides=<reference data kind>  list of manifests (data only; the web UI can look up the same ones from the registry built into it)
//   POST /scenarios/:id/plan  scope and import destination -> ImportPlanInput (only builds the Plan; the import itself is POST /imports)
//   GET  /scenarios/:id/scopes/:scope  list of values of a scope (for scopes that have a list; from imported reference data)
// Must not depend on Node APIs.
import { z } from "zod"
import type { LonLatBoxes } from "../helpers/lonlat_box"
import { SCENARIO_SCOPE_ID_RE, SCENARIO_SCOPE_VALUE_MAX, SCENARIO_SCOPE_VALUES_MAX } from "../ingest/scenarios"
import { type LicenseDef, type ScenarioDef, type ScenarioGroupDef } from "../plugin/types"

/** One item of GET /scenarios (a manifest plus the region that has it) */
export type ScenarioListItem = ScenarioDef & { region: string }

/** Response of GET /scenarios (groups include only those used by the listed scenarios) */
export interface ScenarioList {
    groups: ScenarioGroupDef[]
    scenarios: ScenarioListItem[]
}

/** Filters of GET /scenarios (both can be omitted) */
export interface ScenarioListQuery {
    /** Region (pack id) */
    region?: string
    /** Reference data kind (provides.reference; the id or an alias of ReferenceKindDef) */
    provides?: string
}

/** Validates the query of GET /scenarios */
export const ParseScenarioListQuery = (query: Record<string, unknown>): { ok: true, query: ScenarioListQuery } | { ok: false, message: string } => {
    const r = z.object({
        region: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).optional(),
        provides: z.string().min(1).max(64).optional(),
    }).safeParse(query)
    return r.success ? { ok: true, query: r.data } : { ok: false, message: r.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") }
}

/**
 * Body of POST /scenarios/:id/plan. Omitting source means automatic acquisition of everything (no scope chosen).
 * Omitting schema and table uses import.reference of app.yaml for reference data (provides), and the scenario's default table name otherwise.
 * Raster scenarios do not use schema, table, create_schema or replace; they use name (the name shown in the list; the title plus the chosen scope values when omitted).
 */
const scenarioPlanRequest = z.strictObject({
    source: z.discriminatedUnion("type", [
        z.strictObject({
            type: z.literal("scenario"),
            scopes: z.record(z.string().regex(SCENARIO_SCOPE_ID_RE), z.array(z.string().min(1).max(SCENARIO_SCOPE_VALUE_MAX)).max(SCENARIO_SCOPE_VALUES_MAX)).default({}),
        }),
        z.strictObject({ type: z.literal("upload"), filename: z.string().min(1).max(255), entry: z.string().min(1).max(1024).optional() }),
    ]).default({ type: "scenario", scopes: {} }),
    schema: z.string().min(1).max(63).optional(),
    table: z.string().min(1).max(63).optional(),
    create_schema: z.boolean().optional(),
    /** Replace an existing reference data table with the new version */
    replace: z.boolean().optional(),
    name: z.string().trim().min(1).max(200).optional(),
})
export type ScenarioPlanRequest = z.infer<typeof scenarioPlanRequest>

/** Validates the body of POST /scenarios/:id/plan */
export const ParseScenarioPlanRequest = (value: unknown): { ok: true, request: ScenarioPlanRequest } | { ok: false, message: string } => {
    const r = scenarioPlanRequest.safeParse(value ?? {})
    return r.success ? { ok: true, request: r.data } : { ok: false, message: r.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") }
}

/**
 * One item of GET /scenarios/:id/scopes/:scope (a scope value and its display name). A list from a region master (list.master) also has
 * display names per locale (labels; label is one of them) and ancestor codes (parents; used to narrow by the parent scope).
 */
export interface ScenarioScopeValue {
    value: string
    label: string
    labels?: Record<string, string>
    parents?: string[]
    /**
     * Extent of the value (one or two boxes of [west, south, east, north] in 4326). Present for a list from a region master, when the scope declares a bbox,
     * or when a value of a data file list has a bbox.
     */
    bbox?: LonLatBoxes
    /** License and size of a value in a data file list (list.data), the same as values of a fixed list. The URL parts (parts) are not returned. */
    license?: LicenseDef
    approxBytes?: number
}
