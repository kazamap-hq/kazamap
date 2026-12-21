// Core of open data scenarios. The definitions (distributor, data, acquisition URLs, scopes, initial values of the Plan) belong to region packs
// (for the jp pack, plugins/all_jp/jp/shared/scenarios.ts). This file only looks them up in the registry to build a Plan and validates scopes and acquisition URLs.
//
// - The Plan holds only scenario.id and the chosen scopes (source.scopes). URLs are never written in a Plan. Column names and types come from the scenario definition.
// - Hosts that may be fetched are collected from the scenario definitions (acquire.hosts).
// - A definition is a data-only manifest. Expanding URL templates, validating scope values and detecting files are done here (the core).
// - Kinds of reference data (the keys of import.reference in app.yaml) and their columns (role to column name) are the ReferenceKindDef of a region pack.
//   The provides of a scenario points at that id.
//
// Must not depend on Node APIs.

import { CodeKeyOf, ColumnPresets, Localized, ScenarioGroups, Scenarios, ReferenceOf } from "../plugin/registry"
import { ColumnPresetColumnOf, ColumnPresetHeader } from "./column_presets"
import {
    type AcquireScenarioDef, type LicenseClass, type LicenseDef, type PlanScenarioDef, type ScenarioAcquireDef, type ScenarioDef, type ScenarioDetectDef, type ScenarioDownload, type ScenarioScopeDef, PackPattern,
    type RasterScenarioDef,
    SCENARIO_SCOPE_ID_RE, SCENARIO_SCOPE_VALUE_MAX,
} from "../plugin/types"
import type { ImportPlanInput } from "../types/import"

export { SCENARIO_SCOPE_ID_RE, SCENARIO_SCOPE_VALUE_MAX }

/** Has an initial Plan (can be looked up by scenario.id of the Plan) */
export const HasScenarioPlan = (scenario: ScenarioDef): scenario is PlanScenarioDef => !!scenario.plan
/** Can be fetched automatically */
export const CanAcquireScenario = (scenario: ScenarioDef): scenario is AcquireScenarioDef => !!scenario.plan && !!scenario.acquire
/** A raster scenario (the Plan is kind: "raster") */
export const IsRasterScenario = (scenario: ScenarioDef): scenario is RasterScenarioDef => !!scenario.raster
/** A raster scenario that can be fetched automatically */
export const CanAcquireRasterScenario = (scenario: ScenarioDef): scenario is RasterScenarioDef & { acquire: ScenarioAcquireDef } => !!scenario.raster && !!scenario.acquire

/** Reference data kind (ID or alias) to the scenario that builds that reference data (the same table kind, sameTableAs, is the earlier kind). null if not in this build */
export const ScenarioOfKind = (kind: string): PlanScenarioDef | null => {
    const def = ReferenceOf(kind)
    const id = def?.sameTableAs ?? def?.id ?? kind
    return Scenarios().filter(HasScenarioPlan).find(p => p.provides?.reference === id) ?? null
}

/** Default table name of reference data (the default of import.reference in app.yaml; without a scenario, ref_<kind id with . replaced by _>) */
export const ReferenceDefaultTable = (kind: string): string => ScenarioOfKind(kind)?.plan.defaultTable ?? `ref_${kind.replaceAll(".", "_")}`

/** Display name (distributor > data) */
export const ScenarioTitle = (scenario: ScenarioDef, locale: string): string => {
    const group = ScenarioGroups().find(g => g.id === scenario.group)
    return [group ? Localized(group.label, locale) : null, Localized(scenario.title, locale)].filter(Boolean).join(" › ")
}

/**
 * Column headings of a table imported by a scenario (the table view takes them from the scenario in the attribution).
 * - labels: column name to display name. The columnLabels of the scenario, or else the label of the column preset (columnPreset) shortened for headings
 *   (ColumnPresetHeader: drops the trailing parenthesized description and adds the unit). Looked up by the name after matching or by the source column name.
 * - groups: column name to the upper-level text (columnGroups).
 * Empty if there is no scenario or no definition.
 */
export const ScenarioColumnHeaders = (scenarioId: string, locale: string, columns: string[]): { labels: Map<string, string>, groups: Map<string, string> } => {
    const labels = new Map<string, string>()
    const groups = new Map<string, string>()
    const scenario = Scenarios().find(p => p.id === scenarioId)
    if (!scenario) { return { labels, groups } }
    const columnPreset = ColumnPresets().find(p => p.id === scenarioId)
    for (const name of columns) {
        const applied = columnPreset?.columns.find(c => c.name === name)
        const label = Localized(scenario.columnLabels?.[name], locale)
            || (applied ? ColumnPresetHeader(applied) : columnPreset && ColumnPresetColumnOf(columnPreset, name)?.header)
        if (label) { labels.set(name, label) }
    }
    for (const g of scenario.columnGroups ?? []) {
        const label = Localized(g.label, locale)
        if (label) { g.columns.forEach(c => groups.set(c, label)) }
    }
    return { labels, groups }
}

// ------------------------------------------------------------------ Scopes

/** Chosen scopes (scope id to values). If none is chosen, the whole data */
export type ScenarioScopes = Record<string, string[]>

/** Maximum number of values for one scope (the max of the scenario, or the size of the fixed list if smaller) */
export const SCENARIO_SCOPE_VALUES_MAX = 1000

export interface ScenarioScopeIssue {
    /** Position seen from source.scopes (["pref"], ["city", 3]) */
    path: (string | number)[]
    reason: "not_applicable" | "invalid_scope_value" | "scope_required" | "scope_too_many" | "duplicate"
    message: string
}

/**
 * Whether a scope value has the right form: it is in the fixed list, or matches pattern (the whole value), and if codeKey is set, can be made a key by that code key.
 * It does not pass if the code key is not in this build.
 */
const scopeValueOk = (def: ScenarioScopeDef, value: string): boolean => {
    if (def.values) { return def.values.some(x => x.value === value) }
    // The fixed list of the data file is not read yet (web UI: the API holds the list and compares against it in its own check)
    if (def.list && "data" in def.list) { return value.length <= SCENARIO_SCOPE_VALUE_MAX }
    if (!def.pattern || value.length > SCENARIO_SCOPE_VALUE_MAX || !PackPattern(def.pattern).test(value)) { return false }
    if (!def.codeKey) { return true }
    const key = CodeKeyOf(def.codeKey)
    return !!key && key.normalize(value) !== null
}

/**
 * Validates scopes (in Plan validation and before fetching). Values go into the acquisition URL, so only values in the fixed list, or passing the scenario pattern (and codeKey), are accepted.
 * SECURITY (acquisition URL): a value that fails this check is never put into a template.
 */
export const ScenarioScopeIssues = (scenario: ScenarioDef, scopes: ScenarioScopes): ScenarioScopeIssue[] => {
    const issues: ScenarioScopeIssue[] = []
    const defs = scenario.acquire?.scopes ?? []
    for (const [id, values] of Object.entries(scopes)) {
        const def = defs.find(s => s.id === id)
        if (!def) {
            if (values.length > 0) { issues.push({ path: [id], reason: "not_applicable", message: "this scenario has no such scope" }) }
            continue
        }
        if (new Set(values).size !== values.length) { issues.push({ path: [id], reason: "duplicate", message: "duplicated" }) }
        const max = Math.min(def.max ?? Infinity, def.values?.length ?? Infinity, SCENARIO_SCOPE_VALUES_MAX)
        if (values.length > max) { issues.push({ path: [id], reason: "scope_too_many", message: `up to ${max}` }) }
        values.forEach((v, i) => {
            if (!scopeValueOk(def, v)) { issues.push({ path: [id, i], reason: "invalid_scope_value", message: "not a value you can choose" }) }
        })
    }
    for (const def of defs) {
        if (def.required && !(scopes[def.id]?.length)) { issues.push({ path: [def.id], reason: "scope_required", message: "choose at least one" }) }
    }
    return issues
}

/**
 * Replaces {scope id} in a template with the value, and {scope id.name} with the part (parts) of that value (values are put in the URL after encodeURIComponent;
 * the value is already validated, and the parts come from a fixed list whose form was checked at registration).
 */
const fillTemplate = (template: string, scope: ScenarioScopeDef | undefined, value: string | null, encode: boolean) => {
    if (!scope || value === null) { return template }
    const enc = (v: string) => encode ? encodeURIComponent(v) : v
    const parts = scope.values?.find(v => v.value === value)?.parts ?? {}
    return Object.entries(parts).reduce((t, [k, v]) => t.replaceAll(`{${scope.id}.${k}}`, enc(v)), template.replaceAll(`{${scope.id}}`, enc(value)))
}

/**
 * Files to fetch (validates the scopes, then expands the templates of acquire.files). Throws if validation fails.
 * Whether a URL stays within the hosts of the scenario is checked at load time (template validation of LoadPacks) and at fetch time (IsAllowedScenarioUrl of scenario_fetch.ts in the API).
 * expanded: scope values replaced by their children (expand of list.master; the API looks them up in the master). Validation (count, overlap) uses the chosen scopes,
 * and the replaced values also go into URLs, so each one is checked for form. The same value is fetched once.
 */
export const ScenarioDownloads = (scenario: ScenarioDef & { acquire: ScenarioAcquireDef }, scopes: ScenarioScopes, expanded?: ScenarioScopes): ScenarioDownload[] => {
    const issues = ScenarioScopeIssues(scenario, scopes)
    if (issues.length > 0) { throw new Error(`invalid scopes: ${issues.map(i => `${i.path.join(".")} ${i.reason}`).join(", ")}`) }
    for (const [id, values] of Object.entries(expanded ?? {})) {
        const def = scenario.acquire.scopes?.find(s => s.id === id)
        if (!def || !(scopes[id]?.length) || values.some(v => !scopeValueOk(def, v))) { throw new Error(`invalid expanded scope: ${id}`) }
    }
    const chosen = (id: string) => expanded?.[id] ? [...new Set(expanded[id])] : scopes[id] ?? []
    // For a scope other than each that must have exactly one value (the WorldPop year), that value replaces it in every file (only scopes that are required with max: 1 in the registration pass)
    const fixed = (scenario.acquire.scopes ?? []).filter(s => s.required && s.max === 1 && chosen(s.id).length === 1)
    const fillFixed = (template: string, each: string | undefined, encode: boolean) =>
        fixed.filter(s => s.id !== each).reduce((t, s) => fillTemplate(t, s, chosen(s.id)[0], encode), template)
    return scenario.acquire.files.flatMap(f => {
        if (f.onlyIfEmpty && chosen(f.onlyIfEmpty).length > 0) { return [] }
        const values: (string | null)[] = !f.each ? [null]
            : chosen(f.each).length > 0 ? chosen(f.each)
            : f.ifEmpty === "all" ? (scenario.acquire.scopes?.find(s => s.id === f.each)?.values ?? []).map(v => v.value)
            : []
        // only: only the values for which this file is fetched (such as W05, where the year of the edition and the inner hierarchy differ by value)
        const scope = f.each ? scenario.acquire.scopes?.find(s => s.id === f.each) : undefined
        return values.filter(v => !f.only || (v !== null && f.only.includes(v))).map(v => ({
            url: fillFixed(fillTemplate(f.url, scope, v, true), f.each, true),
            entry: fillFixed(fillTemplate(f.entry, scope, v, false), f.each, false),
            ...(f.part ? { part: f.part } : {}),
        }))
    })
}

/**
 * Conditions of scopes that filter by rows (ScenarioScopeDef.rows; for a single worldwide file, by country or region). Only scopes with chosen values count (if none is chosen, empty = all rows).
 * Validates the scopes before returning (throws if validation fails). The SQL is built by the user of this (read.ts of the API): column names as identifiers, values as literals.
 */
export const ScenarioRowFilters = (scenario: ScenarioDef, scopes: ScenarioScopes): { column: string, values: string[] }[] => {
    const issues = ScenarioScopeIssues(scenario, scopes)
    if (issues.length > 0) { throw new Error(`invalid scopes: ${issues.map(i => `${i.path.join(".")} ${i.reason}`).join(", ")}`) }
    return (scenario.acquire?.scopes ?? []).flatMap(s => s.rows && scopes[s.id]?.length ? [{ column: s.rows.column, values: [...scopes[s.id]] }] : [])
}

// ------------------------------------------------------------------ License

/** Order of license classes (permissive to strict). Decides the strictest class when there are several licenses */
const LICENSE_CLASS_ORDER: readonly LicenseClass[] = ["public_domain", "open", "commercial_ok", "share_alike", "partial", "usage_dependent", "noncommercial"]
/** Classes shown with a "!" marker on the screen (the terms must be read to use the data correctly) */
export const LICENSE_ATTENTION_CLASSES: readonly LicenseClass[] = ["share_alike", "partial", "usage_dependent", "noncommercial"]
/** Classes that need the "I checked the terms" check before an import */
export const LICENSE_CONFIRM_CLASSES: readonly LicenseClass[] = ["share_alike", "noncommercial"]

/** The strictest class */
export const StrictestLicenseClass = (classes: readonly LicenseClass[]): LicenseClass =>
    classes.reduce((a, b) => LICENSE_CLASS_ORDER.indexOf(b) > LICENSE_CLASS_ORDER.indexOf(a) ? b : a, "public_domain" as LicenseClass)

/** One effective license and the scope values that have it (for a license of the whole data, values is empty) */
export interface ScenarioLicense {
    license: LicenseDef
    /** Scope id and values (empty for a license of the whole data) */
    values: { scope: string, value: string }[]
}

/**
 * Licenses in effect for the chosen scopes: that of the whole data (licenseClass, license, attribution and homepage of the scenario) plus those of the chosen values.
 * Value licenses that are the same (class, name, attribution, page) are merged, and the values that have it are listed.
 */
export const ScenarioLicenses = (scenario: ScenarioDef, scopes: ScenarioScopes): ScenarioLicense[] => {
    const whole: ScenarioLicense = {
        license: { licenseClass: scenario.licenseClass, license: scenario.license, attribution: scenario.attribution, url: scenario.homepage },
        values: [],
    }
    const byKey = new Map<string, ScenarioLicense>()
    for (const def of scenario.acquire?.scopes ?? []) {
        for (const value of scopes[def.id] ?? []) {
            const license = def.values?.find(v => v.value === value)?.license
            if (!license) { continue }
            const key = JSON.stringify([license.licenseClass, license.license, license.attribution, license.url ?? ""])
            const entry = byKey.get(key) ?? byKey.set(key, { license, values: [] }).get(key)!
            entry.values.push({ scope: def.id, value })
        }
    }
    return [whole, ...byKey.values()]
}

/** Total of the sizes of the chosen values (null if any value has no size) */
export const ScenarioScopeBytes = (scenario: ScenarioDef, scopes: ScenarioScopes): number | null => {
    let total = 0
    let any = false
    for (const def of scenario.acquire?.scopes ?? []) {
        for (const value of scopes[def.id] ?? []) {
            const bytes = def.values?.find(v => v.value === value)?.approxBytes
            // Scopes without sizes (the WorldPop year; files are chosen by country or region) are not counted
            if (bytes === undefined && !def.values?.some(v => v.approxBytes !== undefined)) { continue }
            if (bytes === undefined) { return null }
            total += bytes
            any = true
        }
    }
    return any ? total : null
}

/** Hosts that may be fetched (collected from the hosts of the scenarios in this build) */
export const ScenarioFetchHosts = (): string[] => [...new Set(Scenarios().flatMap(p => p.acquire?.hosts ?? []))]

/** Whether the URL of a file to fetch is https on an allowed host (the API checks before fetching and at every redirect; the default hosts are those of all scenarios) */
export const IsAllowedScenarioUrl = (url: string, hosts: readonly string[] = ScenarioFetchHosts()): boolean => {
    try {
        const u = new URL(url)
        return u.protocol === "https:" && hosts.includes(u.hostname) && u.port === "" && u.username === "" && u.password === ""
    } catch {
        return false
    }
}

// ------------------------------------------------------------------ Plan

export interface ScenarioPlanOptions {
    /** Automatic fetch (the whole data if no scope is chosen), or a file the user supplied */
    source: { type: "scenario", scopes: ScenarioScopes } | { type: "upload", filename: string, entry?: string }
    schema: string
    table: string
    create_schema?: boolean
    /** Replaces an existing reference data table with a new version (TRUNCATE + COPY) */
    replace: boolean
    /**
     * Kinds of reference data whose table exists and is readable (id of ReferenceKindDef; exists and readable of references in GET /imports/targets).
     * If everything the scenario geometryWithReference needs (ScenarioGeometryReferences) is there, the import uses that geometry.
     */
    references?: string[]
}

/** Kinds of reference data needed by the scenario geometry for when reference data exists (geometryWithReference). Empty if none */
export const ScenarioGeometryReferences = (scenario: PlanScenarioDef): string[] => {
    const key = scenario.plan.geometryWithReference ? CodeKeyOf(scenario.plan.geometryWithReference.code) : null
    return key ? [key.reference.boundary, ...(key.reference.via ? [key.reference.via] : [])].map(k => ReferenceOf(k)?.id ?? k) : []
}

/** The Plan of a scenario (initial values built by the web UI and the AI; the run is an ordinary import) */
export const BuildScenarioPlan = (scenario: PlanScenarioDef, options: ScenarioPlanOptions): ImportPlanInput => {
    // Settings on the import side (default table name, whether files can be supplied, how position references join, indexes) are not put in the Plan
    const { defaultTable: _table, fileImportable: _file, join: _join, indexes: _indexes, geometryWithReference: withReference, ...part } = scenario.plan
    const needed = ScenarioGeometryReferences(scenario)
    const joined = !!withReference && needed.length > 0 && needed.every(k => options.references?.includes(k))
    return {
        version: 1,
        kind: "table",
        source: options.source,
        scenario: { id: scenario.id, version: scenario.version },
        target: { schema: options.schema, table: options.table, create_schema: options.create_schema ?? false, if_exists: options.replace ? "replace" : "error" },
        table_mode: "plain",
        ...structuredClone(part),
        ...(joined ? { geometry: structuredClone(withReference) } : {}),
    }
}

/**
 * Default display name of a raster scenario (the title plus the display names of the chosen scope values, such as "Population (100 m, by country) Kenya 2026").
 * It is the initial value of the name shown in lists and overlays (name of the Plan) and can be edited on the screen.
 */
export const ScenarioRasterName = (scenario: RasterScenarioDef, scopes: ScenarioScopes, locale: string): string =>
    [Localized(scenario.title, locale), ...(scenario.acquire?.scopes ?? []).flatMap(def =>
        (scopes[def.id] ?? []).map(v => Localized(def.values?.find(x => x.value === v)?.label, locale) || v))].join(" ")

/** The Plan of a raster scenario (kind: "raster"; builds a COG for maps; only a COG is made) */
export const BuildScenarioRasterPlan = (scenario: RasterScenarioDef, options: { source: ScenarioPlanOptions["source"], name: string }): ImportPlanInput => ({
    version: 1,
    kind: "raster",
    source: options.source,
    scenario: { id: scenario.id, version: scenario.version },
    format: scenario.raster.format,
    name: options.name,
    srid: scenario.raster.srid ?? null,
    resampling: scenario.raster.resampling ?? "auto",
    cog: true,
})

/** A sample of the supplied file (columns and values) */
export interface ScenarioFileSample {
    format: string
    columns: { name: string, geometry: boolean }[]
    values: Map<string, unknown>
}

/** Whether it fits the detect of the manifest (all conditions) */
export const MatchesScenarioDetect = (detect: ScenarioDetectDef, input: ScenarioFileSample): boolean => {
    if (detect.formats && !detect.formats.includes(input.format)) { return false }
    if (detect.geometry && !input.columns.some(c => c.geometry)) { return false }
    if (detect.columnCount !== undefined && input.columns.length !== detect.columnCount) { return false }
    const names = new Set(input.columns.map(c => c.name.toUpperCase()))
    if (!detect.columns.every(n => names.has(n.toUpperCase()))) { return false }
    return Object.entries(detect.values ?? {}).every(([column, pattern]) => {
        const v = input.values.get(column)
        return typeof v === "string" && PackPattern(pattern).test(v.trim())
    })
}

/** Whether the supplied file belongs to a reference data scenario (only those that can be imported by supplying a file; if so, "import as reference data" is offered) */
export const DetectScenarioFile = (input: ScenarioFileSample): PlanScenarioDef | null =>
    Scenarios().filter(HasScenarioPlan).find(p => p.plan.fileImportable && !!p.detect && MatchesScenarioDetect(p.detect, input)) ?? null
