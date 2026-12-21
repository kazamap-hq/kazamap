// Registry of the packs included in the build, and the built-in lists narrowed to the enabled regions.
// Pack kinds: only region packs are listed under regions in app.yaml. Language, CRS and import packs inside a bundling pack follow the region packs of the same bundle;
// outside a bundle they are enabled whenever they are in the build (enabledIn).
import _ from "ansuko"
import { PLUGIN_MODULES } from "../plugins.gen"
import { BUILTIN_BASEMAPS, BUILTIN_FONTS, type BasemapDefinition, type FontDefinition } from "../types/map"
import { z } from "zod"
import { type LonLatBoxes, ParseLonLatBoxes } from "../helpers/lonlat_box"
import { GLOBAL_MODULE, GLOBAL_PACK_ID } from "./global/index"
import { type GlobalPlaceTexts, TranslateGlobalPlaces } from "./global/texts"
import { type DefTextsOfLocale, OverlayDefTexts } from "./def_texts"
import {
    type CodeKeyDef, type ColumnPresetDef, CORE_COLUMN_NORMALIZERS, GEOCODE_RANGE_OFFSET_MAX, GEOCODE_RANKS, type GeocodeLevelDef, type GeocodeRangeStepDef, type GeocoderDef, type GridDef, type LoadedPack, type LocalizedText,
    type NormalizerDef, PackPattern, type PackTexts as PackTextSet, type PlanScenarioDef, type RasterScenarioDef, type PluginFailure, type PluginInfo, type PluginModule, PluginManifestSchema, type ScenarioDef, type ScenarioScopeDef, ScenarioScopeValueSchema,
    CheckGeneratedLayerZooms, type GeneratedBasemapDef, GeneratedBasemapSchema, GeneratedBasemapViews, MASTER_NAME_RE, type MasterDef, MasterListLevels, MasterSchema, type ScenarioGroupDef, ScenarioGroupSchema, ScenarioSchema, ScenarioTablesProblems, type RasterReaderDef, type ReaderDef, REFERENCE_NAME_RE, REFERENCE_USES, type ReferenceFilter,
    type DefTextKind, type PackDefTexts, type PackEra, type PluginKind, type ReferenceKindDef, type RegionPack, type RegionWords, SQL_VALUE, type SridProvider, type TableReaderDef,
    type UiFontDef, UI_FONT_FAMILY_RE, UI_FONT_FILE_RE,
} from "./types"

/**
 * Unwraps the default import. Without a package.json (type: module) in the pack directory, tsx and others load it as CJS, so
 * default becomes { default: pack } (vite and esbuild load it as ESM, so it does not happen there). Handles both.
 */
const unwrapDefault = (pack: unknown): unknown => {
    let p = pack
    while (_.isPlainObject(p) && "default" in (p as object) && Object.keys(p as object).every(k => k === "default" || k === "__esModule")) {
        p = (p as { default: unknown }).default
    }
    return p
}

/**
 * Validates and loads packs. Only a failing pack is disabled (logged and added to failures); the rest are used.
 * Validation covers kazamap-plugin.json (zod), that the default of shared/index.ts is an object, and duplicate ids.
 * Packs are validated in the order given (one whose id overlaps an earlier pack is disabled); the result is stably sorted by rank.
 */
export const LoadPacks = (modules: PluginModule[]): { packs: LoadedPack[], failures: PluginFailure[] } => {
    const packs: (LoadedPack & { rank?: number })[] = []
    const failures: PluginFailure[] = []
    const fail = (id: string, error: string) => {
        console.warn("[PLUGINS]", `plugin "${id}" is disabled: ${error}`)
        failures.push({ id, error })
    }
    for (const m of modules) {
        const parsed = PluginManifestSchema.safeParse(m.manifest)
        const id = parsed.success ? parsed.data.id : String((m.manifest as { id?: unknown } | null)?.id ?? "?")
        if (!parsed.success) {
            fail(id, parsed.error.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "))
        } else if (id === GLOBAL_PACK_ID && m !== GLOBAL_MODULE) {
            // ids of world-wide layers (core definitions; global/index.ts)
            fail(id, "reserved id")
        } else if (parsed.data.kind === "bundle") {
            // A bundling pack is expanded into its packs by plugin-api/gen.mjs
            fail(id, "a bundle cannot be loaded as a pack")
        } else if (!_.isPlainObject(unwrapDefault(m.pack))) {
            fail(id, "shared/index.ts must export a RegionPack as default")
        } else if (packs.some(p => p.manifest.id === id)) {
            fail(id, "duplicate id")
        } else {
            const raw = unwrapDefault(m.pack) as RegionPack
            const kindError = checkKind(parsed.data.kind ?? "region", parsed.data.bbox !== undefined, raw)
            if (kindError) { fail(id, kindError); continue }
            const scenarioManifests = parseScenarios(raw)
            const manifests = typeof scenarioManifests === "string" ? scenarioManifests : withScopeData(id, m.dir, scenarioManifests)
            if (typeof manifests === "string") { fail(id, manifests); continue }
            const read = { ...raw, ...manifests }
            const pack = { ...read, ...snapshotSql(read) }
            const error = checkPack(id, pack, packs)
            if (error) { fail(id, error) } else {
                packs.push({ manifest: parsed.data, pack, ...m.bundle ? { bundle: m.bundle } : {}, ...m.bundle && m.bundleName ? { bundleName: m.bundleName } : {}, ...m.rank !== undefined ? { rank: m.rank } : {}, ...m.dir !== undefined ? { dir: m.dir } : {}, ...m.review ? { review: m.review } : {} })
            }
        }
    }
    // Stable sort by rank (Array.prototype.sort is stable; equal ranks keep the given order)
    const rankOf = (p: LoadedPack & { rank?: number }) => p.rank ?? p.manifest.rank ?? 0
    return { packs: [...packs].sort((a, b) => rankOf(a) - rankOf(b)).map(({ rank: _rank, ...p }) => p), failures }
}

/**
 * Copies definitions that carry SQL (normalizers, code keys, grids) with the values at load time.
 * This stops getters or later rewrites (a pack function pushing onto a macros array, for example) from running SQL different from what check.ts validated.
 * Only the SQL fields are copied (function fields stay as is). checkPack checks the shape of the templates.
 */
const snapshotSql = (pack: RegionPack): Pick<RegionPack, "normalizers" | "codeKeys" | "grids"> => {
    const copy = <T extends object>(defs: T[] | undefined, sqlKey: "sql" | "keySql"): T[] | undefined => Array.isArray(defs)
        ? Object.freeze(defs.map(d => {
            // Read own fields once with spread (prototype fields are read separately)
            const own: Record<string, unknown> = { ...d as Record<string, unknown> }
            const sql = sqlKey in own ? own[sqlKey] : (d as Record<string, unknown>)[sqlKey]
            const macros = "macros" in own ? own.macros : (d as { macros?: unknown }).macros
            return Object.freeze({ ...own, [sqlKey]: sql, ...Array.isArray(macros) ? { macros: Object.freeze([...macros]) } : {} })
        })) as T[]
        : defs
    return { normalizers: copy(pack.normalizers, "sql"), codeKeys: copy(pack.codeKeys, "keySql"), grids: copy(pack.grids, "sql") }
}

/**
 * Checks a code key's keySql (which runs in the user's PG) against the allow list for syntax trees (the api passes the checker at startup, using libpg-query).
 * Returns a list of issues. When no checker is passed, only the shape (checkSqlTemplate) is checked (web UI, golden tests, harness; check.ts checks everything separately).
 */
let codeKeySqlCheck: ((template: string) => string[]) | null = null

/** Sets the keySql checker. If packs are already loaded, they are loaded again (packs that fail are not loaded). */
export const UseCodeKeySqlCheck = (check: ((template: string) => string[]) | null) => {
    codeKeySqlCheck = check
    loaded = null
}

/**
 * Reader of the fixed value lists of scopes (list.data) (the api passes it at startup: JSON of the pack directory dir + file;
 * world-wide layers have no dir and return the core list). If none is passed, nothing is read (the web UI fetches lists with GET /scenarios/:id/scopes/:scope;
 * for list.data scopes without values, checks that need the list are skipped).
 */
let scopeDataLoader: ((pack: { id: string, dir?: string }, file: string) => unknown) | null = null

/** Sets the reader of fixed data file lists. If packs are already loaded, they are loaded again. */
export const UseScopeDataLoader = (loader: typeof scopeDataLoader) => {
    scopeDataLoader = loader
    loaded = null
}

/** Whether a list.data scope has not had its list read yet (web UI) */
const scopeDataUnloaded = (s: ScenarioScopeDef | undefined | null): boolean => !!s && !s.values && !!s.list && "data" in s.list

/**
 * Reads the list of a list.data scope and puts it into values (unchanged if no reader was passed). Returns a reason (the pack is not loaded) if it cannot be read or has a wrong shape.
 * values and list.data cannot both be written.
 */
const withScopeData = (packId: string, dir: string | undefined, manifests: Pick<RegionPack, "scenarioGroups" | "scenarios" | "masters" | "generatedBasemaps">): typeof manifests | string => {
    const values = z.array(ScenarioScopeValueSchema).min(1)
    const scenarios: ScenarioDef[] = []
    for (const p of manifests.scenarios ?? []) {
        if (!p.acquire?.scopes?.some(s => s.list && "data" in s.list)) { scenarios.push(p); continue }
        const scopes: ScenarioScopeDef[] = []
        for (const s of p.acquire.scopes) {
            if (!s.list || !("data" in s.list)) { scopes.push(s); continue }
            if (s.values) { return `scenarios.${p.id}.scope "${s.id}": values cannot be used with list.data` }
            if (!scopeDataLoader) { scopes.push(s); continue }
            let raw: unknown
            try { raw = scopeDataLoader({ id: packId, ...dir !== undefined ? { dir } : {} }, s.list.data) } catch (e) {
                return `scenarios.${p.id}.scope "${s.id}": cannot read ${s.list.data}: ${(e as Error)?.message ?? e}`
            }
            const r = values.safeParse(raw)
            if (!r.success) { return `scenarios.${p.id}.scope "${s.id}": ${s.list.data}: ${r.error.issues.slice(0, 3).map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` }
            scopes.push({ ...s, values: r.data })
        }
        scenarios.push({ ...p, acquire: { ...p.acquire, scopes } })
    }
    return { ...manifests, ...manifests.scenarios ? { scenarios } : {} }
}

/** Whether an SQL template (SQL_VALUE exactly once) and macros are strings. Returns the reason if not. */
const checkSqlTemplate = (where: string, template: unknown): string | null =>
    typeof template !== "string" ? `${where} must be a SQL template string (${SQL_VALUE})`
        : template.split(SQL_VALUE).length !== 2 ? `${where} must contain ${SQL_VALUE} exactly once` : null

/**
 * Validates with zod the open data manifest (data only; unknown fields and functions are rejected), the region master definition, and the definition of a basemap
 * built from a master. Returns the reason if invalid.
 */
const parseScenarios = (pack: RegionPack): Pick<RegionPack, "scenarioGroups" | "scenarios" | "masters" | "generatedBasemaps"> | string => {
    const groups = z.array(ScenarioGroupSchema).optional().safeParse(pack.scenarioGroups)
    const scenarios = z.array(ScenarioSchema).optional().safeParse(pack.scenarios)
    const masters = z.array(MasterSchema).optional().safeParse(pack.masters)
    const generated = z.array(GeneratedBasemapSchema).optional().safeParse(pack.generatedBasemaps)
    for (const [name, r] of [["scenarioGroups", groups], ["scenarios", scenarios], ["masters", masters], ["generatedBasemaps", generated]] as const) {
        if (!r.success) {
            const at = (path: PropertyKey[]) => [name, ...path].map(String).join(".")
            return r.error.issues.slice(0, 3).map(i => `${at(i.path)}: ${i.message}`).join("; ")
        }
    }
    return { scenarioGroups: groups.data, scenarios: scenarios.data, masters: masters.data, generatedBasemaps: generated.data }
}

/**
 * Namespaced definitions. Ids and aliases must not overlap within the same set. Import endpoints (normalizers, code keys, grids, format readers) are one set
 * (ids are told apart inside a Plan). Open data scenarios (including column presets) and distributors are separate sets.
 */
const namespacedDefs = (pack: RegionPack): { kind: string, defs: { id: string, aliases?: string[], macros?: string[] }[] }[] => [
    { kind: "ingest", defs: [...pack.normalizers ?? [], ...pack.codeKeys ?? [], ...pack.grids ?? [], ...pack.readers ?? []] },
    { kind: "scenario", defs: pack.scenarios ?? [] },
    { kind: "scenario_group", defs: pack.scenarioGroups ?? [] },
    // Reference data kinds, geocoders, and accuracy levels
    { kind: "reference", defs: pack.references ?? [] },
    { kind: "geocoder", defs: pack.geocoders ?? [] },
    { kind: "geocode_level", defs: (pack.geocoders ?? []).flatMap(g => g.levels ?? []) },
    // Region masters
    { kind: "master", defs: pack.masters ?? [] },
]

/**
 * Fields that a non-region pack may have. A region pack may have all fields (a region pack that does not split language and CRS packs, like us, has the
 * charset, date formats and SRID table). An import pack only declares: scenarios, distributors, reference data kinds and text translations.
 * It cannot have SQL templates (normalizers, code keys, grids), format readers or geocoders.
 */
const KIND_FIELDS: Partial<Record<PluginKind, readonly (keyof RegionPack)[]>> = {
    language: ["normalizers", "words", "encodings", "eras", "dateFormats", "texts", "reading", "parseCoordinate", "uiFonts"],
    crs: ["srid"],
    import: ["scenarioGroups", "scenarios", "references", "texts"],
}
/** Fields a CRS pack's srid cannot have (the prefecture-to-zone mapping and the reference data for areas containing a point belong to the region pack) */
const CRS_REGION_SRID_KEYS = ["subdivisions", "locateReference"] as const
/** Kinds that have no manifest bbox */
const KINDS_WITHOUT_BBOX: readonly PluginKind[] = ["language", "import"]

/** Per-kind field check of a pack. A field whose value is undefined counts as unwritten. */
const checkKind = (kind: PluginKind, hasBBox: boolean, pack: RegionPack): string | null => {
    if (hasBBox && KINDS_WITHOUT_BBOX.includes(kind)) { return `kind "${kind}" cannot have bbox` }
    const allowed = KIND_FIELDS[kind]
    if (!allowed) { return null }
    const extra = Object.keys(pack).filter(k => (pack as Record<string, unknown>)[k] !== undefined && !allowed.includes(k as keyof RegionPack))
    if (extra.length) { return `kind "${kind}" can only have ${allowed.join(", ")} (found: ${extra.join(", ")})` }
    if (kind === "crs") {
        const bad = CRS_REGION_SRID_KEYS.filter(k => pack.srid?.[k] !== undefined)
        if (bad.length) { return `kind "crs" cannot have srid.${bad.join(", srid.")} (they belong to the region pack)` }
    }
    return null
}

/** Form of a host allowed for fetching (a host name only; ports, userinfo, paths and literal IP addresses are rejected) */
const HOST_RE = /^(?=.{1,253}$)(?!\d+\.\d+\.\d+\.\d+$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/**
 * Checks the contents of a pack: ids start with the pack id and do not overlap ids or aliases of earlier packs; DuckDB macro names start with kz_<id>_;
 * and the scenario manifests (checkScenario).
 * Whether JS and SQL give the same results is checked by contract tests; fetch URLs are also checked by IsAllowedScenarioUrl before fetching.
 */
const checkPack = (id: string, pack: RegionPack, loaded: LoadedPack[]): string | null => {
    const taken = new Set(loaded.flatMap(p => namespacedDefs(p.pack).flatMap(g => g.defs.flatMap(d => [d.id, ...d.aliases ?? []].map(k => `${g.kind}:${k}`)))))
    const macroRe = new RegExp(`^\\s*CREATE OR REPLACE TEMP MACRO kz_${id}_[a-z0-9_]+\\s*\\(`, "i")
    for (const { kind, d } of namespacedDefs(pack).flatMap(g => g.defs.map(d => ({ kind: g.kind, d })))) {
        if (typeof d.id !== "string" || !d.id.startsWith(`${id}.`)) { return `"${d.id}" must start with "${id}."` }
        for (const k of [d.id, ...d.aliases ?? []]) {
            if (taken.has(`${kind}:${k}`)) { return `"${k}" is already used` }
            taken.add(`${kind}:${k}`)
        }
        const bad = (d.macros ?? []).find(sql => typeof sql !== "string" || !macroRe.test(sql))
        if (bad !== undefined) { return `macro must be "CREATE OR REPLACE TEMP MACRO kz_${id}_…": ${bad.slice(0, 80)}` }
    }
    for (const d of [...pack.normalizers ?? [], ...pack.grids ?? []]) {
        const error = checkSqlTemplate(`"${d.id}" sql`, d.sql)
        if (error) { return error }
    }
    for (const k of pack.codeKeys ?? []) {
        const error = checkSqlTemplate(`"${k.id}" keySql`, k.keySql)
        if (error) { return error }
        const problems = codeKeySqlCheck?.(k.keySql) ?? []
        if (problems.length) { return `"${k.id}" keySql is not allowed: ${problems.join("; ")}` }
    }
    const codeKeys = new Set([...loaded, { pack }].flatMap(p => (p.pack.codeKeys ?? []).flatMap(k => [k.id, ...k.aliases ?? []])))
    const references = new Map([...loaded, { pack }].flatMap(p => (p.pack.references ?? []).map(r => [r.id, r] as const)))
    for (const r of pack.references ?? []) {
        const error = checkReference(r)
        if (error) { return `reference "${r.id}": ${error}` }
        // Same table kind: the target is in the registry and has no sameTableAs itself (one level only)
        if (r.sameTableAs !== undefined) {
            const base = references.get(r.sameTableAs)
            if (!base || base.id === r.id || base.sameTableAs !== undefined) { return `reference "${r.id}": sameTableAs must be another reference without sameTableAs` }
        }
    }
    const masters = new Map([...loaded, { pack }].flatMap(p => (p.pack.masters ?? []).map(m => [m.id, m] as const)))
    for (const k of pack.codeKeys ?? []) {
        const error = k.reference?.master === undefined ? null : checkCodeKeyMaster(k, codeKeys, masters)
        if (error) { return `code key "${k.id}": reference.master: ${error}` }
        if (references.get(k.reference?.boundary)?.use !== "boundary") { return `code key "${k.id}": reference.boundary must be a boundary reference` }
        if (k.reference.via !== undefined && references.get(k.reference.via)?.use !== "code_map") { return `code key "${k.id}": reference.via must be a code_map reference` }
        if (k.reference.prefix !== undefined && !_.isBoolean(k.reference.prefix)) { return `code key "${k.id}": reference.prefix must be a boolean` }
        if (k.reference.prefix && k.reference.via !== undefined) { return `code key "${k.id}": reference.prefix cannot be used with reference.via` }
    }
    // locateReference is region pack reference data (putting it in a CRS pack would make it invalid in a build without the region pack)
    if (pack.srid?.locateReference !== undefined && references.get(pack.srid.locateReference)?.use !== "boundary") {
        return "srid.locateReference must be a boundary reference"
    }
    for (const g of pack.geocoders ?? []) {
        const error = checkGeocoder(g, references, masters)
        if (error) { return `geocoder "${g.id}": ${error}` }
    }
    for (const m of pack.masters ?? []) {
        if (new Set(m.levels.map(l => l.id)).size !== m.levels.length) { return `master "${m.id}": duplicate level id` }
    }
    for (const p of pack.scenarios ?? []) {
        const error = checkScenario(p, pack, codeKeys, references, masters)
        if (error) { return `scenario "${p.id}": ${error}` }
    }
    const scenarios = new Map([...loaded, { pack }].flatMap(p => (p.pack.scenarios ?? []).map(d => [d.id, d] as const)))
    // Generated basemaps are listed with the same ids as built-in ones, so basemaps with the same id as one generated by an earlier pack are dropped too (among basemaps, earlier ones win).
    // variants are listed with other ids too, so they are handled the same way
    const viewIds = (defs: GeneratedBasemapDef[] | undefined) => (defs ?? []).flatMap(GeneratedBasemapViews).map(v => v.id)
    const loadedGenerated = new Set(loaded.flatMap(p => viewIds(p.pack.generatedBasemaps)))
    const shadowed = (pack.basemaps ?? []).find(b => loadedGenerated.has(b.id))
    if (shadowed) { return `basemap "${shadowed.id}": the id is used by a generated basemap` }
    const basemapIds = new Set([...[...BUILTIN_BASEMAPS, ...loaded.flatMap(p => p.pack.basemaps ?? []), ...pack.basemaps ?? []].map(b => b.id), ...loadedGenerated])
    for (const b of pack.generatedBasemaps ?? []) {
        for (const [i, id] of viewIds([b]).entries()) {
            if (basemapIds.has(id)) { return `generated basemap "${b.id}": the id${i === 0 ? "" : ` "${id}" of variants`} is already used` }
            basemapIds.add(id)
        }
        const error = checkGeneratedBasemap(b, references, masters, scenarios)
        if (error) { return `generated basemap "${b.id}": ${error}` }
    }
    return checkDateWords(pack) ?? checkLanguageHooks(pack)
}

/**
 * Basemaps generated from masters: layer ids do not overlap; the master and level exist; zoom combinations are valid; the source boundary scenario exists, provides boundary reference data
 * (roles code and geometry) via an import with geometry (plan), and its required scopes can enumerate values.
 */
const checkGeneratedBasemap = (b: GeneratedBasemapDef, references: Map<string, ReferenceKindDef>, masters: Map<string, MasterDef>, scenarios: Map<string, ScenarioDef>): string | null => {
    const ids = new Set<string>()
    for (const l of b.layers) {
        const at = `layer "${l.id}"`
        if (ids.has(l.id)) { return `${at}: duplicate id` }
        ids.add(l.id)
        const levels = masters.get(l.master)?.levels.map(v => v.id)
        if (!levels) { return `${at}: unknown master "${l.master}"` }
        const unknown = MasterListLevels(l).find(v => !levels.includes(v))
        if (unknown !== undefined) { return `${at}: unknown level "${unknown}" of ${l.master}` }
        const zoomError = CheckGeneratedLayerZooms(l)
        if (zoomError) { return `${at}: ${zoomError}` }
        if (l.detail) {
            const p = scenarios.get(l.detail.scenario)
            if (!p) { return `${at}: unknown scenario "${l.detail.scenario}"` }
            if (!p.plan || p.plan.geometry.type === "none") { return `${at}: detail.scenario must be a scenario with a geometry plan` }
            const r = references.get(p.provides?.reference ?? "")
            if (r?.use !== "boundary" || !r.columns.code || !r.columns.geometry) { return `${at}: detail.scenario must provide a boundary reference (code and geometry)` }
            // When building, every value of the scopes is taken (scopes that need not be chosen are left unchosen = whole). Required scopes must be able to list values (reference data lists and pattern alone are not enough)
            const open = p.acquire?.scopes?.find(s => s.required && !s.values?.length && !(s.list && ("data" in s.list || "master" in s.list)))
            if (open) { return `${at}: detail.scenario scope "${open.id}" is required but its values cannot be listed (use values, list.data or list.master)` }
        }
    }
    return null
}

/** Shape of words for era names and AM/PM (no digits or spaces, which would make the boundary with digit symbols unclear). Up to 64 characters. */
const isDateWord = (w: unknown) => typeof w === "string" && w.length > 0 && w.length <= 64 && !/[0-9０-９\s]/.test(w)
const isYmd = (s: unknown) => {
    const m = typeof s === "string" ? /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(s) : null
    if (!m) { return false }
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
    return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3])
}

/**
 * Shape of what is passed to date formats (era tables, format candidates, AM/PM words). Mistakes in the symbols of format candidates are checked by check.ts
 * (format parsing is in shared/ingest/date_format.ts; importing it from here would be circular).
 */
const checkDateWords = (pack: RegionPack): string | null => {
    if (pack.eras !== undefined) {
        if (!Array.isArray(pack.eras)) { return "eras must be an array" }
        const names = new Set<string>()
        const starts = new Set<string>()
        for (const [i, e] of (pack.eras as unknown[]).entries()) {
            const era = e as Partial<PackEra> | null
            if (!_.isPlainObject(era) || Object.keys(era!).some(k => !["names", "start"].includes(k))) { return `eras[${i}] must be { names, start }` }
            if (!Array.isArray(era!.names) || era!.names.length !== 3 || !era!.names.every(isDateWord)) { return `eras[${i}].names must be 3 words (g, gg, ggg) without digits or spaces` }
            if (!isYmd(era!.start)) { return `eras[${i}].start must be a date (YYYY-MM-DD)` }
            if (starts.has(era!.start!)) { return `eras[${i}].start is duplicated` }
            starts.add(era!.start!)
            for (const n of new Set(era!.names.map(n => n.toUpperCase()))) {
                if (names.has(n)) { return `eras[${i}].names: "${n}" is used by another era` }
                names.add(n)
            }
        }
    }
    if (pack.dateFormats !== undefined && (!Array.isArray(pack.dateFormats) || !pack.dateFormats.every(f => typeof f === "string" && f.length > 0 && f.length <= 64))) {
        return "dateFormats must be strings (up to 64 characters)"
    }
    const ampm = pack.words?.ampm
    if (ampm !== undefined && (!_.isPlainObject(ampm) || Object.keys(ampm).some(k => !["am", "pm"].includes(k))
        || ![ampm.am, ampm.pm].every(ws => ws === undefined || (Array.isArray(ws) && ws.every(isDateWord))))) {
        return "words.ampm must be { am?: string[], pm?: string[] } without digits or spaces"
    }
    // Weekdays (7, from Sunday) and month names (12, from January). The same word must not be used in two places
    for (const [key, size, first, unit] of [["weekdays", 7, "Sunday", "day"], ["months", 12, "January", "month"]] as const) {
        const lists = pack.words?.[key]
        if (lists === undefined) { continue }
        if (!Array.isArray(lists) || lists.length !== size || !lists.every(ws => Array.isArray(ws) && ws.every(isDateWord))) {
            return `words.${key} must be ${size} arrays of words (${first} first) without digits or spaces`
        }
        const seen = new Map<string, number>()
        for (const [k, ws] of lists.entries()) {
            for (const w of ws) {
                const u = w.toUpperCase()
                if (seen.has(u) && seen.get(u) !== k) { return `words.${key}: "${w}" is used by another ${unit}` }
                seen.set(u, k)
            }
        }
    }
    return null
}

/**
 * Shape of language handling and UI fonts: the word for the first year of an era, characters that become - only between digits, search readings, how to read coordinates, and the UI font declaration.
 * The contents of the font list JSON are checked by CheckUiFontFaces when the web UI reads it (files are not read here).
 */
const checkLanguageHooks = (pack: RegionPack): string | null => {
    const first = pack.words?.eraFirstYear
    if (first !== undefined && (!Array.isArray(first) || !first.every(isDateWord))) { return "words.eraFirstYear must be words without digits or spaces" }
    const dashes = pack.words?.digitDashes
    if (dashes !== undefined && (!Array.isArray(dashes) || !dashes.every(c => typeof c === "string" && [...c].length === 1 && !/[0-9\s]/.test(c)))) {
        return "words.digitDashes must be single characters (not digits or spaces)"
    }
    const variants = pack.words?.addressVariants
    if (variants !== undefined && (!Array.isArray(variants) || !variants.every(g => Array.isArray(g) && g.length >= 2
        && g.every(c => typeof c === "string" && [...c].length === 1 && !/\s/.test(c))))) {
        return "words.addressVariants must be groups of two or more single characters (not spaces)"
    }
    if (pack.reading !== undefined && (!_.isPlainObject(pack.reading) || Object.keys(pack.reading).some(k => !["key", "isReading"].includes(k))
        || typeof pack.reading.key !== "function" || typeof pack.reading.isReading !== "function")) {
        return "reading must be { key, isReading } functions"
    }
    if (pack.parseCoordinate !== undefined && typeof pack.parseCoordinate !== "function") { return "parseCoordinate must be a function" }
    if (pack.uiFonts !== undefined) {
        if (!Array.isArray(pack.uiFonts)) { return "uiFonts must be an array" }
        for (const [i, f] of (pack.uiFonts as unknown[]).entries()) {
            const font = f as Partial<UiFontDef> | null
            if (!_.isPlainObject(font) || Object.keys(font!).some(k => !["family", "file", "fallbacks"].includes(k))) { return `uiFonts[${i}] must be { family, file, fallbacks? }` }
            if (typeof font!.family !== "string" || !UI_FONT_FAMILY_RE.test(font!.family)) { return `uiFonts[${i}].family is not a font family name` }
            if (typeof font!.file !== "string" || !UI_FONT_FILE_RE.test(font!.file)) { return `uiFonts[${i}].file must be data/ui_fonts/<name>.json` }
            if (font!.fallbacks !== undefined && (!Array.isArray(font!.fallbacks) || !font!.fallbacks.every(n => typeof n === "string" && UI_FONT_FAMILY_RE.test(n)))) {
                return `uiFonts[${i}].fallbacks must be font family names`
            }
        }
    }
    return null
}

/** Reference data kinds: the usage is known, column roles and name shapes are valid, and the roles the usage needs are present */
const checkReference = (r: ReferenceKindDef): string | null => {
    const use = REFERENCE_USES[r.use as keyof typeof REFERENCE_USES]
    if (!use) { return `unknown use "${r.use}"` }
    if (!_.isPlainObject(r.columns)) { return "columns must be an object" }
    const bad = Object.entries(r.columns).find(([role, column]) => !REFERENCE_NAME_RE.test(role) || typeof column !== "string" || !REFERENCE_NAME_RE.test(column))
    if (bad) { return `invalid column "${bad[0]}": ${String(bad[1])}` }
    const missing = use.required.find(role => !(role in r.columns))
    return missing ? `use "${r.use}" needs the column role "${missing}"` : null
}

/**
 * Masters that stand in for boundaries (CodeKeyDef.reference.master): not combined with prefix; the master and level exist (no duplicates); value shapes are valid;
 * and the code key (codeKey; this key if absent) is in the registry. The key SQL is the code key's keySql (the pack's, which only wraps the value expression), applied by core to the values of region_masters.
 */
const checkCodeKeyMaster = (k: CodeKeyDef, codeKeys: Set<string>, masters: Map<string, MasterDef>): string | null => {
    const m = k.reference.master!
    if (k.reference.prefix) { return "cannot be used with reference.prefix" }
    if (!_.isPlainObject(m) || typeof m.master !== "string" || (m.codeKey !== undefined && typeof m.codeKey !== "string") || !Array.isArray(m.levels) || m.levels.length === 0) { return "invalid shape" }
    const levels = masters.get(m.master)?.levels.map(l => l.id)
    if (!levels) { return `unknown master "${m.master}"` }
    const unknown = m.levels.find(l => !levels.includes(l))
    if (unknown !== undefined) { return `unknown level "${String(unknown)}"` }
    if (new Set(m.levels).size !== m.levels.length) { return "duplicate level" }
    if (m.value !== undefined && m.value !== "code" && !(typeof m.value === "string" && m.value.startsWith("extra.") && MASTER_NAME_RE.test(m.value.slice(6)))) { return `invalid value "${String(m.value)}"` }
    if (m.codeKey !== undefined && !codeKeys.has(m.codeKey)) { return `unknown code key "${m.codeKey}"` }
    return null
}

/** Whether the roles of the reference data condition are in the columns of that kind */
const filterRoles = (f: ReferenceFilter | undefined) => [...f?.absent ?? [], ...f?.present ?? []]

/**
 * Geocoder: reference data (use: "geocode") or a region master (the first is required), accuracy levels, split fields, dictionaries (if any; when the first is import reference data),
 * and the level matching roles and fields must be consistent within the declaration. Master roles are code and extra.<key>; master levels allow only point: first (no current).
 * SECURITY (SQL): core builds the SQL from the level declarations (manager/ingest/geocode.ts). Identifiers go through escapeIdentifier (role -> column name, REFERENCE_NAME_RE)
 * and address strings through escapeLiteral. The offset of an interpolation level (range) is embedded in SQL as a number, so it is checked here to be a finite number in range. When changing: keep these checks.
 */
const checkGeocoder = (g: GeocoderDef, references: Map<string, ReferenceKindDef>, masters: Map<string, MasterDef>): string | null => {
    if (typeof g.createParser !== "function") { return "createParser must be a function" }
    // Check first: if an element is not an object, `"master" in r` below throws a TypeError
    if (!Array.isArray(g.references) || g.references.some(r => !_.isPlainObject(r))) { return "references must be an array of objects" }
    if (!g.references.length || !g.references[0].required) { return "references[0] must be required" }
    // id of reference data and masters -> roles
    const refs = new Map<string, Set<string>>()
    const masterIds = new Set<string>()
    for (const r of g.references) {
        if ("master" in r) {
            const levels = masters.get(r.master)?.levels.map(l => l.id)
            if (!levels) { return `unknown master "${r.master}"` }
            if (!Array.isArray(r.levels) || r.levels.length === 0 || new Set(r.levels).size !== r.levels.length) { return `master "${r.master}": levels must be distinct and not empty` }
            const unknown = r.levels.find(l => !levels.includes(l))
            if (unknown !== undefined) { return `master "${r.master}": unknown level "${String(unknown)}"` }
            if (refs.has(r.master)) { return `duplicate reference "${r.master}"` }
            refs.set(r.master, new Set(["code", ...GeocodeMasterExtraKeys(g, r.master).map(k => `extra.${k}`)]))
            masterIds.add(r.master)
            continue
        }
        const def = references.get(r.kind)
        if (def?.use !== "geocode") { return `reference "${r.kind}" must be a geocode reference` }
        if (refs.has(r.kind)) { return `duplicate reference "${r.kind}"` }
        refs.set(r.kind, new Set(Object.keys(def.columns)))
    }
    const rolesOf = (kind: string) => refs.get(kind) ?? new Set<string>()
    if (!g.levels?.length) { return "levels must not be empty" }
    const levels = new Set(g.levels.map(l => l.id))
    const rank = g.levels.find(l => !(GEOCODE_RANKS as readonly string[]).includes(l.rank))
    if (rank) { return `level "${rank.id}": unknown rank "${rank.rank}"` }
    const fields = new Set(g.fields ?? [])
    const field = (g.fields ?? []).find(f => !REFERENCE_NAME_RE.test(f) || f === "k")
    if (field !== undefined || fields.size !== (g.fields ?? []).length || fields.size === 0) { return `invalid fields: ${field ?? "(duplicate or empty)"}` }
    if (g.missingHints !== undefined && !Array.isArray(g.missingHints)) { return "invalid missingHints: must be an array" }
    const hint = (g.missingHints ?? []).find(h => !fields.has(h?.field) || !_.isPlainObject(h?.hint))
    if (hint !== undefined) { return `invalid missingHints: ${JSON.stringify(hint?.field ?? null)}` }
    const dict = g.dictionary
    if (dict !== undefined) {
        const dictRef = g.references.find(r => "kind" in r && r.kind === dict?.reference)
        if (!dictRef) { return `dictionary: reference "${String(dict?.reference)}" is not in references` }
        const dictRoles = rolesOf(dict.reference)
        const unknownDict = [...dict?.columns ?? [], ...filterRoles(dict?.base), dict?.partition?.role, ...filterRoles(dict?.partition?.where)].find(r => !r || !dictRoles.has(r))
        if (!dict?.columns?.length || unknownDict !== undefined) { return `dictionary: unknown role "${unknownDict ?? ""}"` }
    }
    if (g.searchPlaces !== undefined) {
        // A level id is in levels; scenario is a string; place is a function (whether the scenario can be fetched is checked at build time)
        if (!Array.isArray(g.searchPlaces)) { return "searchPlaces must be an array" }
        const bad = g.searchPlaces.find(p => !_.isPlainObject(p) || typeof p.scenario !== "string" || !p.scenario || typeof p.place !== "function")
        if (bad !== undefined) { return "searchPlaces: each item needs a scenario (string) and place (function)" }
    }
    if (!g.steps?.length) { return "steps must not be empty" }
    for (const [i, s] of g.steps.entries()) {
        const at = `steps[${i}]`
        if (!refs.has(s.reference)) { return `${at}: reference "${s.reference}" is not in references` }
        const roles = rolesOf(s.reference)
        if (typeof s.level === "string" ? !levels.has(s.level) : !fields.has(s.level?.field)) { return `${at}: unknown level ${JSON.stringify(s.level)}` }
        if (!["first", "centroid", "surface", "range"].includes(s.point)) { return `${at}: point must be first, centroid, surface or range` }
        if (masterIds.has(s.reference) && (s.point !== "first" || "current" in s)) { return `${at}: a master step must be point "first" without current` }
        if (!s.match?.length) { return `${at}: match must not be empty` }
        const pair = s.match.find(([f, r]) => !fields.has(f) || !roles.has(r))
        if (pair) { return `${at}: unknown match ${JSON.stringify(pair)}` }
        const role = [...filterRoles(s.where), ...(s.point !== "range" && s.current ? [s.current.role] : [])].find(r => !roles.has(r))
        if (role !== undefined) { return `${at}: unknown role "${role}"` }
        if (s.point === "range") {
            const error = checkRange(s, fields, roles)
            if (error) { return `${at}: ${error}` }
        }
        if (!s.address?.length) { return `${at}: address must not be empty` }
        const part = s.address.find(p => typeof p === "string" ? p.length > 64
            : _.isPlainObject(p) && "column" in p ? masterIds.has(s.reference) || !roles.has(p.column)
                : !fields.has((p as { field: string })?.field))
        if (part !== undefined) { return `${at}: invalid address part ${JSON.stringify(part)}` }
    }
    return null
}

/**
 * extra keys a geocoder level uses with a master (extra.<key> in match and where; only shapes of MASTER_NAME_RE). Core (api) also reads only the columns decided here
 * (extras that are not used are not read).
 */
export const GeocodeMasterExtraKeys = (g: GeocoderDef, master: string): string[] => _.uniq(g.steps
    .filter(s => s.reference === master)
    .flatMap(s => [...(s.match ?? []).map(([, r]) => r), ...filterRoles(s.where)])
    .filter(r => typeof r === "string" && r.startsWith("extra.") && MASTER_NAME_RE.test(r.slice("extra.".length)))
    .map(r => r.slice("extra.".length)))

/** Interpolation level (range): the house number field, the roles of range, parity and left/right columns, and the shift distance (a finite number from 0 to GEOCODE_RANGE_OFFSET_MAX) */
const checkRange = (s: GeocodeRangeStepDef, fields: Set<string>, roles: Set<string>): string | null => {
    const r = s.range
    if (!_.isPlainObject(r)) { return "range must be an object" }
    if ("current" in s) { return "current cannot be used with range" }
    if (!fields.has(r.number)) { return `range: unknown field "${r.number}"` }
    const role = [r.from, r.to, r.side, ...(r.parity !== undefined ? [r.parity] : [])].find(x => !roles.has(x))
    if (role !== undefined) { return `range: unknown role "${role}"` }
    if (typeof r.offset !== "number" || !Number.isFinite(r.offset) || r.offset < 0 || r.offset > GEOCODE_RANGE_OFFSET_MAX) {
        return `range: offset must be a number from 0 to ${GEOCODE_RANGE_OFFSET_MAX}`
    }
    return null
}

/** Whether it can be read as a regular expression */
const compiles = (pattern: string) => { try { PackPattern(pattern); return true } catch { return false } }

/** Head of a URL template (https://<host>/). The host cannot contain {...} */
const TEMPLATE_HEAD_RE = /^https:\/\/([^/{}?#@:]+)\//
const PLACEHOLDER_RE = /\{([^{}]*)\}/g

/**
 * Content check of one manifest (after zod): there is a distributor; acquire needs a plan; fetch hosts are host names only; each scope has a fixed list or a pattern;
 * codeKey is in the registry; templates are https with a host in hosts, and {...} is only a scope of each or a part of its value (parts); regular expressions can be read; reference data has a plan.
 * SECURITY (SSRF, fetch hosts): the URL host is only what is written statically in the template (scope values enter only after the host, in the path or query:
 * TEMPLATE_HEAD_RE does not allow {...} in the host; values pass the fixed list or pattern and are inserted with encodeURIComponent). When changing: keep this.
 */
const checkScenario = (p: ScenarioDef, pack: RegionPack, codeKeys: Set<string>, references: Map<string, ReferenceKindDef>, masters: Map<string, MasterDef>): string | null => {
    if (!pack.scenarioGroups?.some(g => g.id === p.group)) { return `unknown group "${p.group}"` }
    if (p.provides && !references.has(p.provides.reference)) { return `unknown reference "${p.provides.reference}"` }
    if (p.provides && references.get(p.provides.reference)?.sameTableAs !== undefined) { return `provides: "${p.provides.reference}" uses the table of another reference` }
    if (p.plan?.transform && p.plan.join) { return "plan.transform cannot be used with plan.join" }
    // Whole scenario (how to read every table of a zip, sorted out): only for file and URL imports; not combined with automatic fetching, items the user must decide,
    // rasters, reference data or file detection. Grouping rules belong only to the whole scenario (not to single-table scenarios).
    // SECURITY (pack checks): each plan passes the same checks as a single-table plan (checkScenarioPlan below, and Plan validation at import time).
    if (p.tables) {
        if (p.plan || p.raster) { return "tables cannot be used with plan or raster" }
        if (p.acquire || p.ask || p.provides || p.detect) { return "tables cannot be used with acquire, ask, provides or detect" }
        // Automatic column matching (columnPreset) is for single-table scenarios; it is not used in whole scenarios
        if (p.columnPreset) { return "tables cannot be used with columnPreset" }
        const problem = ScenarioTablesProblems(p.tables, p.seriesRules)[0]
        if (problem) { return `tables.${problem.path.join(".")}: ${problem.message}` }
    }
    if (p.seriesRules && !p.tables) { return "seriesRules needs tables" }
    if (p.provides && !p.plan) { return "provides needs plan" }
    if (p.acquire && !p.plan && !p.raster) { return "acquire needs plan or raster" }
    // A raster scenario (Plan is kind: "raster") imports one file at a time. It is separate from table ones (plan, reference data, file detection, columns)
    if (p.raster && (p.plan || p.provides || p.detect || p.columnPreset)) { return "raster cannot be used with plan, provides, detect or columnPreset" }
    if (p.raster && p.acquire) {
        const [file, ...rest] = p.acquire.files
        const each = file.each ? p.acquire.scopes?.find(s => s.id === file.each) : undefined
        if (rest.length > 0 || file.part || file.ifEmpty || file.onlyIfEmpty || file.only) { return "raster: acquire needs exactly one file (without part, ifEmpty, onlyIfEmpty or only)" }
        if (file.each && !(each?.required && each.max === 1)) { return `raster: the each scope "${file.each}" must be required with max 1` }
    }
    // A registration guide goes with a manual download guide (registration alone does not say what to download)
    if (p.registration && !p.guide) { return "registration needs guide" }
    // A column normalizer is core's or this pack's way of reading values (using another pack's would make the Plan invalid in a build without that pack)
    const normalizers = [...CORE_COLUMN_NORMALIZERS, ...(pack.normalizers ?? []).map(d => d.id)] as string[]
    // A column left as is (the source column) cannot be used as reference data or dissolve, which use named columns
    if (p.plan && !p.plan.columns && (p.provides || p.plan.dissolve)) { return "plan.columns is required with provides or plan.dissolve" }
    if (p.plan?.columns && p.plan.column_case) { return "plan.column_case is only for plans without columns" }
    for (const [i, t] of (p.tables ?? []).entries()) {
        if (!t.plan.columns && t.plan.dissolve) { return `tables.${i}.plan.columns is required with plan.dissolve` }
        if (t.plan.columns && t.plan.column_case) { return `tables.${i}.plan.column_case is only for plans without columns` }
    }
    // Items the user must decide are only those written in the plan. Reference data uses a decided column, geometry and grouping
    if (p.ask) {
        if (!p.plan) { return "ask needs plan" }
        if (new Set(p.ask).size !== p.ask.length) { return "ask has duplicate keys" }
        const unwritten = p.ask.find(k => p.plan![k] === undefined)
        if (unwritten !== undefined) { return `ask: "${unwritten}" is not in plan (what plan leaves out is asked anyway)` }
        const fixed = p.provides ? p.ask.find(k => k === "columns" || k === "column_case" || k === "geometry" || k === "dissolve") : undefined
        if (fixed !== undefined) { return `ask: "${fixed}" cannot be asked with provides` }
    }
    const normalize = [p.plan, ...(p.tables ?? []).map(t => t.plan)].flatMap(plan => plan?.columns ?? []).flatMap(c => c.normalize ?? []).find(n => !normalizers.includes(n))
    if (normalize !== undefined) { return `unknown normalizer "${normalize}" (core ones or this pack's)` }
    if (p.plan?.join && !p.acquire?.files.some(f => f.part === "pos")) { return "plan.join needs files with part \"pos\"" }
    // Columns of a kind that uses the same table must be made by this scenario
    if (p.provides && p.plan?.columns) {
        const g = p.plan.geometry
        const names = new Set([...p.plan.columns.map(c => c.name), ...(g.type === "none" ? [] : [g.column])])
        for (const r of references.values()) {
            const missing = r.sameTableAs === p.provides.reference ? Object.values(r.columns).find(c => !names.has(c)) : undefined
            if (missing !== undefined) { return `reference "${r.id}" needs the column "${missing}" in plan.columns` }
        }
    }
    const withRef = p.plan?.geometryWithReference
    if (withRef) {
        if (withRef.type !== "code_join" || !codeKeys.has(withRef.code)) { return `plan.geometryWithReference: unknown code key "${withRef.code}"` }
        if (p.plan!.columns && !p.plan!.columns.some(c => c.source === withRef.source)) { return `plan.geometryWithReference: source "${withRef.source}" is not in plan.columns` }
        if (p.plan!.dissolve) { return "plan.geometryWithReference cannot be used with plan.dissolve" }
    }
    const patterns = [
        ...(p.acquire?.scopes ?? []).flatMap(s => s.pattern ? [s.pattern] : []),
        ...Object.values(p.detect?.values ?? {}),
        ...(p.columnPreset?.patterns ?? []).map(x => x.re),
    ]
    const bad = patterns.find(x => !compiles(x))
    if (bad !== undefined) { return `invalid pattern: ${bad.slice(0, 80)}` }
    if (!p.acquire) { return null }
    const { hosts, scopes = [], files } = p.acquire
    const host = hosts.find(h => !HOST_RE.test(h))
    if (host !== undefined) { return `host must be a plain hostname: ${host}` }
    for (const s of scopes) {
        if (!s.values?.length && !s.pattern && !scopeDataUnloaded(s)) { return `scope "${s.id}" needs values or pattern` }
        if (s.rows && s.list) { return `scope "${s.id}": rows cannot be used with list` }
        if (s.codeKey && !codeKeys.has(s.codeKey)) { return `scope "${s.id}": unknown code key "${s.codeKey}"` }
        if (s.bbox) {
            // Master that looks up the bbox of fixed-list values: a fixed list exists, and so do the master and level (the shape of values is checked by ScenarioScopeSchema)
            const { master } = s.bbox
            const levels = masters.get(master)?.levels.map(l => l.id) ?? []
            if (!s.values?.length || s.list) { return `scope "${s.id}": bbox needs values (and cannot be used with list)` }
            const unknown = MasterListLevels(s.bbox).find(l => !levels.includes(l))
            if (unknown !== undefined) { return `scope "${s.id}": bbox: unknown master or level "${master}" "${unknown}"` }
        }
        if (s.list && "master" in s.list) {
            // Region master: the master and level exist; the parent scope is another scope of the same scenario, and every level has a level above it
            const { master, parentScope } = s.list
            const levels = masters.get(master)?.levels.map(l => l.id) ?? []
            const wanted = MasterListLevels(s.list)
            const unknown = wanted.find(l => !levels.includes(l))
            if (unknown !== undefined) { return `scope "${s.id}": unknown master or level "${master}" "${unknown}"` }
            if (new Set(wanted).size !== wanted.length) { return `scope "${s.id}": duplicate level` }
            // Levels replaced by children (expand): among the levels shown in the list, those below other levels (replaced values also pass the same checks as list values)
            const { expand } = s.list
            if (expand !== undefined && (!wanted.includes(expand) || !wanted.some(l => levels.indexOf(l) < levels.indexOf(expand)))) {
                return `scope "${s.id}": expand must be one of the levels below another listed level`
            }
            if (parentScope !== undefined && (parentScope === s.id || !scopes.some(x => x.id === parentScope) || wanted.some(l => levels.indexOf(l) === 0))) {
                return `scope "${s.id}": parentScope must be another scope of the scenario (and the level must have a parent)`
            }
            // A parent scope's value must be a code of the level above in the same master (the UI narrows by comparing with ancestor codes). If the value space is declared
            // (list.master, bbox), value is the code of the same master. A fixed list without bbox cannot be checked, so it is left to the pack
            const parent = parentScope !== undefined ? scopes.find(x => x.id === parentScope) : undefined
            const space = parent?.list && "master" in parent.list ? parent.list : parent?.bbox
            if (parent && (parent.list && !("master" in parent.list) || space && (space.master !== master || (space.value ?? "code") !== "code"))) {
                return `scope "${s.id}": parentScope "${parentScope}" must have the codes of the same master ("${master}") as its values`
            }
        } else if (s.list && "data" in s.list) {
            // Fixed list of a data file: the list passes the same checks as values after it is read (withScopeData)
        } else if (s.list) {
            const roles = new Set(Object.keys(references.get(s.list.reference)?.columns ?? {}))
            const role = [s.list.value, ...s.list.label, ...filterRoles(s.list.where), ...(s.list.current ? [s.list.current] : [])].find(r => !roles.has(r))
            if (!references.has(s.list.reference) || role !== undefined) { return `scope "${s.id}": unknown list reference or role "${role ?? s.list.reference}"` }
        }
    }
    if (new Set(scopes.map(s => s.id)).size !== scopes.length) { return "duplicate scope id" }
    for (const f of files) {
        const head = TEMPLATE_HEAD_RE.exec(f.url)
        if (!head || !hosts.includes(head[1])) { return `url must be https://<one of hosts>/…: ${f.url.slice(0, 120)}` }
        // A scope that filters by rows (rows) does not choose which file to fetch
        const each = f.each ? scopes.find(s => s.id === f.each && !s.rows) : null
        if (f.each && !each) { return `unknown scope "${f.each}" in each (or it filters rows)` }
        if (f.onlyIfEmpty && !scopes.some(s => s.id === f.onlyIfEmpty && !s.rows)) { return `unknown scope "${f.onlyIfEmpty}" in onlyIfEmpty (or it filters rows)` }
        if (f.ifEmpty === "all" && !each?.values?.length && !scopeDataUnloaded(each)) { return `ifEmpty "all" needs a scope with values: ${f.each ?? "(none)"}` }
        if (f.ifEmpty && !f.each) { return "ifEmpty needs each" }
        // only is limited to values in the fixed list of an each scope (values that enter the URL remain those of the list as before)
        if (f.only && !scopeDataUnloaded(each) && !(each?.values?.length && f.only.every(v => each.values!.some(x => x.value === v)))) { return `only needs values of the each scope: ${f.each ?? "(none)"}` }
        // `*` in entry (matches everything) is handled only by Shapefile preprocessing. Positional references (part) pair one to one with the body, so they are not used
        if (f.entry.includes("*") && (p.plan?.format !== "shapefile" || f.part)) { return `entry with "*" is only for shapefile plans without part: ${f.entry.slice(0, 120)}` }
        // {scope id} or {scope id.part name}. The scope is an each scope or a fixed-list scope that must be chosen exactly once (the WorldPop year).
        // Parts must be present in every value of that scope's fixed list (URL parts per value)
        const usable = (id: string) => {
            const s = scopes.find(x => x.id === id && !x.rows)
            return s && (!!s.values?.length || scopeDataUnloaded(s)) && (id === f.each || (!!s.required && s.max === 1)) ? s : null
        }
        const placeholder = [...f.url.matchAll(PLACEHOLDER_RE), ...f.entry.matchAll(PLACEHOLDER_RE)].find(m => {
            const [id, part, ...rest] = m[1].split(".")
            const s = usable(id)
            if (id === f.each && part === undefined) { return false }
            if (!s || rest.length > 0) { return true }
            return part !== undefined && !scopeDataUnloaded(s) && !s.values!.every(v => v.parts?.[part] !== undefined)
        })
        if (placeholder) { return `placeholder "${placeholder[0]}" must be the each scope, a required scope with max 1, or a part every value of it has: ${f.url.slice(0, 120)}` }
    }
    return null
}

type Loaded = ReturnType<typeof LoadPacks> & { global: LoadedPack | null, defTexts: DefTextsOfLocale[] }

/** Translations of packs that have definition texts (texts[locale].defs), in rank order (earlier packs win). Not narrowed by region: translations belong to the language, not to contents. */
const defTextsOf = (packs: LoadedPack[]): DefTextsOfLocale[] => packs.flatMap(p => Object.entries(p.pack.texts ?? {}).flatMap(([locale, t]) =>
    _.isPlainObject(t) && _.isPlainObject(t.defs) ? [{ locale, defs: _.pickBy(t.defs, v => _.isPlainObject(v)) as PackDefTexts }] : []))

/** Country and region name translations (texts[locale].countries and regions; for scope values of world-wide layers) */
const placeTextsOf = (packs: LoadedPack[]): GlobalPlaceTexts[] => packs.flatMap(p => Object.entries(p.pack.texts ?? {}).flatMap(([locale, t]) =>
    _.isPlainObject(t) && (_.isPlainObject(t.countries) || _.isPlainObject(t.regions))
        ? [{ locale, countries: _.isPlainObject(t.countries) ? t.countries! : {}, regions: _.isPlainObject(t.regions) ? t.regions! : {} }] : []))

/** Fields of RegionPack that get translations overlaid (looked up by id; srid is handled separately) */
const DEF_TEXT_FIELDS = [
    "basemaps", "fonts", "normalizers", "codeKeys", "grids", "scenarioGroups", "scenarios", "references", "geocoders", "masters", "generatedBasemaps",
] as const satisfies readonly (keyof RegionPack & DefTextKind)[]

/** Overlays translations onto a pack's definitions (returns the same object when nothing changes) */
const translatePack = (p: LoadedPack, texts: DefTextsOfLocale[]): LoadedPack => {
    if (!texts.length) { return p }
    const [manifest] = OverlayDefTexts([p.manifest], "packs", texts)
    const src = p.pack
    const pack: Record<string, unknown> = { ...src }
    let changed = manifest !== p.manifest
    for (const field of DEF_TEXT_FIELDS) {
        const defs = src[field] as { id: string }[] | undefined
        if (!defs) { continue }
        const next = OverlayDefTexts(defs, field, texts)
        if (next !== defs) { pack[field] = next; changed = true }
    }
    if (src.srid) {
        const s = src.srid
        const srid = {
            ...s,
            ...s.srids ? { srids: OverlayDefTexts(s.srids, "srids", texts, e => String(e.srid)) } : {},
            ...s.datums ? { datums: OverlayDefTexts(s.datums, "datums", texts) } : {},
            ...s.datumGroups ? { datumGroups: OverlayDefTexts(s.datumGroups, "datumGroups", texts) } : {},
        }
        if (srid.srids !== s.srids || srid.datums !== s.datums || srid.datumGroups !== s.datumGroups) { pack.srid = srid; changed = true }
    }
    return changed ? { ...p, manifest, pack: pack as RegionPack } : p
}

/** Loads packs and separates world-wide layers (core definitions) from region packs. World-wide layers are loaded first (ids are global.<...>). Definition translations are overlaid. */
const loadModules = (modules: PluginModule[], withGlobal: boolean): Loaded => {
    const r = LoadPacks(withGlobal ? [GLOBAL_MODULE, ...modules] : modules)
    const defTexts = defTextsOf(r.packs)
    const places = placeTextsOf(r.packs)
    const packs = r.packs.map(p => {
        const t = translatePack(p, defTexts)
        return withGlobal && p.manifest.id === GLOBAL_PACK_ID && places.length ? { ...t, pack: TranslateGlobalPlaces(t.pack, places) } : t
    })
    const global = withGlobal ? packs.find(p => p.manifest.id === GLOBAL_PACK_ID) ?? null : null
    return { packs: packs.filter(p => p !== global), failures: r.failures, global, defTexts }
}

/**
 * Core definitions (built-in basemaps, fonts, the SRID table, CRS groups) with the translations of the build's language packs overlaid.
 * Remembered per list (array) until packs are loaded again.
 */
let coreDefTexts: { from: Loaded, cache: Map<readonly unknown[], unknown[]> } | null = null
export const CoreDefsWithTexts = <T>(defs: readonly T[], kind: DefTextKind, keyOf?: (d: T) => string): T[] => {
    const l = load()
    if (coreDefTexts?.from !== l) { coreDefTexts = { from: l, cache: new Map() } }
    const hit = coreDefTexts.cache.get(defs)
    if (hit) { return hit as T[] }
    const out = OverlayDefTexts([...defs], kind, l.defTexts, keyOf)
    coreDefTexts.cache.set(defs, out)
    return out
}

/**
 * Ids of the build's packs not read from a copy that went through the runtime guard (rewriting of a[k]; plugin-api/guard_keys.mjs): those without the marker
 * (an old plugins.gen.ts, or an import that bypassed the copy). Loading is not stopped; only a warning is issued.
 */
export const WarnUnguardedModules = (all: readonly PluginModule[]): string[] => {
    const ids = all.filter(m => m.guarded !== true).map(m => String((m.manifest as { id?: unknown } | null)?.id ?? "?"))
    for (const id of ids) { console.warn("[PLUGINS]", `plugin "${id}" is not guarded (run plugin-api/gen.mjs again)`) }
    return ids
}

let loaded: Loaded | null = null
const load = () => loaded ??= (WarnUnguardedModules(PLUGIN_MODULES), loadModules(PLUGIN_MODULES, true))

/**
 * Rebuilds the registry from the given packs instead of the build's plugins.gen.ts (for the contract test harness and checks that verify packs outside plugins/; plugin-api/harness).
 * World-wide layers are not included (they are not subject to pack contract tests). Not called from the api or web UI.
 */
export const UsePluginModules = (modules: PluginModule[]): ReturnType<typeof LoadPacks> => {
    const { packs, failures } = loaded = loadModules(modules, false)
    return { packs, failures }
}

/** Kind of a pack (region if omitted) */
export const PackKind = (p: LoadedPack): PluginKind => p.manifest.kind ?? "region"
const isRegion = (p: LoadedPack) => PackKind(p) === "region"

/** Packs in this build that passed validation (all kinds; not narrowed by enabled regions; for version mismatch checks and guides) */
export const Packs = (): LoadedPack[] => load().packs
/** Region packs in this build (for the region selection screen and recommendations) */
export const RegionPacks = (): LoadedPack[] => Packs().filter(isRegion)
export const PackFailures = (): PluginFailure[] => load().failures
export const PackInfos = (): PluginInfo[] => Packs().map(p => ({
    id: p.manifest.id, version: p.manifest.version, kind: p.manifest.kind ?? "region", name: p.manifest.name,
    ...p.bundle ? { bundle: p.bundle } : {}, ...p.bundleName ? { bundleName: p.bundleName } : {}, ...p.review ? { review: p.review } : {},
}))

/** Regions not in the build that were already warned about (called on every request, so each id is warned once) */
const warnedRegions = new Set<string>()

/**
 * Narrows the list of region ids (regions in app.yaml; the default if absent) to those in the build. Ids not in the build are warned about and ignored.
 * Works with core alone even if KAZAMAP_DEFAULT_REGIONS=jp is left over in a build without packs.
 */
export const ResolveRegions = (configured: readonly string[] | undefined, defaults: readonly string[]): string[] => {
    const ids = [...new Set(configured ?? defaults)]
    return ids.filter(id => {
        const ok = RegionPacks().some(p => p.manifest.id === id)
        if (!ok && !warnedRegions.has(id)) {
            warnedRegions.add(id)
            console.warn("[PLUGINS]", `region "${id}" is not in this build (ignored)`)
        }
        return ok
    })
}

/**
 * Whether it is enabled when narrowed by regions (all if regions is null). Region packs are those in regions. A non-region pack (language, CRS, import) inside a bundling pack is enabled only
 * when some region pack of the same bundle is enabled (ja_jp and jp_crs of all_jp follow jp; always if the bundle has no region pack); outside a bundle it is always enabled.
 * Items of blocked regions are not shown anywhere.
 */
const enabledIn = (regions: readonly string[] | null | undefined, all: LoadedPack[]) => (p: LoadedPack): boolean => {
    if (!regions) { return true }
    if (isRegion(p)) { return regions.includes(p.manifest.id) }
    if (!p.bundle) { return true }
    const siblings = all.filter(x => isRegion(x) && x.bundle === p.bundle)
    return !siblings.length || siblings.some(x => regions.includes(x.manifest.id))
}

/** Packs narrowed by region */
const packsOf = (regions?: readonly string[]) => Packs().filter(enabledIn(regions, Packs()))

/** How to get the enabled regions (null means everything in the build). The api passes app.yaml; the web UI passes the value of GET /system/plugins. */
let regionsSource: () => readonly string[] | null = () => null
let activePacks: { key: string, from: LoadedPack[], packs: LoadedPack[], content: LoadedPack[] } | null = null

/**
 * Sets how the enabled regions are obtained. Every function that looks into pack contents (import endpoints, open data, guessing and so on) sees only these region packs
 * (items of blocked regions are not shown anywhere). If never called, everything in the build is used (golden tests, the contract test harness).
 * The getter is called on every lookup, so editing app.yaml takes effect as is (callers must keep it light).
 */
export const UseActiveRegions = (source: () => readonly string[] | null) => { regionsSource = source }

/** Ids of the currently enabled regions (null means everything in the build; passed to import child processes so they see the same regions) */
export const CurrentRegions = (): string[] | null => {
    const regions = regionsSource()
    return regions ? [...regions] : null
}

const resolveActive = () => {
    const regions = regionsSource()
    const from = Packs()
    const key = regions ? regions.join(",") : "*"
    if (activePacks?.key !== key || activePacks.from !== from) {
        const content = from.filter(enabledIn(regions, from))
        activePacks = { key, from, packs: content.filter(isRegion), content }
    }
    return activePacks
}

/** Enabled region packs (kind region only; returns the same array while the list of regions does not change) */
export const ActivePacks = (): LoadedPack[] => resolveActive().packs
/** Enabled packs of kind region only (for the user's main region selection and the first view) */
export const ActiveRegionPacks = (): LoadedPack[] => ActivePacks().filter(isRegion)
/** Enabled packs (enabled region packs + enabled non-region packs (enabledIn); world-wide layers not included; returns the same array while the order does not change) */
const activeContentPacks = (): LoadedPack[] => resolveActive().content

/**
 * Packs to look contents up in: enabled packs (including non-region packs) + world-wide layers (not subject to region blocking; after region packs).
 * Region lists and extents (RegionBBoxes and so on) use ActivePacks (world-wide layers not included).
 */
let contentCache: { from: LoadedPack[], global: LoadedPack | null, packs: LoadedPack[] } | null = null
const contentPacks = (): LoadedPack[] => {
    const global = load().global
    const packs = activeContentPacks()
    if (contentCache?.from !== packs || contentCache.global !== global) {
        contentCache = { from: packs, global, packs: global ? [...packs, global] : packs }
    }
    return contentCache.packs
}

/** Built-in basemaps: core's + those of enabled regions. If regions is omitted, everything in the build (setup screen). The earlier one wins for the same id. */
export const BuiltinBasemaps = (regions?: readonly string[]): BasemapDefinition[] =>
    _.uniqBy([...CoreDefsWithTexts(BUILTIN_BASEMAPS, "basemaps"), ...packsOf(regions).flatMap(p => p.pack.basemaps ?? [])], b => b.id)

/**
 * Definitions of basemaps generated from masters, with the packs that own them (the style template is read from the pack directory dir).
 * regions is handled as in BuiltinBasemaps. They are not added to BuiltinBasemaps until generation finishes (ids are checked not to overlap when packs are loaded).
 */
export const GeneratedBasemapEntries = (regions?: readonly string[]): { def: GeneratedBasemapDef, pack: LoadedPack }[] =>
    packsOf(regions).flatMap(pack => (pack.pack.generatedBasemaps ?? []).map(def => ({ def, pack })))

/**
 * Collects from enabled region packs the town and house-number declarations that the search box can generate (searchPlaces of geocoders).
 * Used by the setup frame to show whether it can be generated for the chosen countries or regions (regions is handled as in GeneratedBasemapEntries).
 */
export const GeocodePlaceEntries = (regions?: readonly string[]): { geocoder: string, scenario: string }[] =>
    _.uniqBy(packsOf(regions).flatMap(p => (p.pack.geocoders ?? []).flatMap(g => (g.searchPlaces ?? []).map(s => ({ geocoder: g.id, scenario: s.scenario })))), e => e.scenario)

/** Built-in fonts: core's + those of enabled regions. The earlier one wins for the same id. */
export const BuiltinFonts = (regions?: readonly string[]): FontDefinition[] =>
    _.uniqBy([...CoreDefsWithTexts(BUILTIN_FONTS, "fonts"), ...packsOf(regions).flatMap(p => p.pack.fonts ?? [])], f => f.id)

// ------------------------------------------------------------------ Import endpoints
// Only enabled region packs (UseActiveRegions). The id of a blocked region gives plugin_required, the same as a build without the pack

const defsOf = <T>(pick: (p: RegionPack) => T[] | undefined): T[] => contentPacks().flatMap(p => pick(p.pack) ?? [])

/**
 * Translations of pack texts (for a locale; the earlier pack wins for the same key). Callers check keys and placeholders (CodeTextsFor in style export).
 * Looked up from all packs in the build and not narrowed by enabled regions (translations belong to the language, not to contents; same as defTextsOf for definition translations).
 */
export const PackTexts = (locale: string, pick: (t: PackTextSet) => Record<string, string> | undefined): Record<string, string> =>
    Object.assign({}, ...Packs().map(p => pick(p.pack.texts?.[locale] ?? {}) ?? {}).reverse())

/** Placeholders of a text ({name} and so on; returned sorted) */
export const TextPlaceholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()

/**
 * Locale to look up pack translations with (if there is none for the locale itself, one of the same language: "ja" -> "ja_JP"; data exports use the 2-letter languages ja and en).
 * Null if no pack has one.
 */
const packTextLocale = (locale: string): string | null => {
    const locales = new Set(Packs().flatMap(p => Object.keys(p.pack.texts ?? {})))
    if (locales.has(locale)) { return locale }
    const lang = locale.split(/[_-]/)[0]
    // The core language (English) uses core texts. A pack's en_GB and the like are not applied to an en_US destination
    if (lang === CORE_TEXT_LANG) { return null }
    return [...locales].find(l => l.split(/[_-]/)[0] === lang) ?? null
}

/** Language of the core texts (English) */
const CORE_TEXT_LANG = "en"

/**
 * Whether the language has translations (core's English, or a language some pack translates, including the same language). Used to move a value left in the user's language
 * (ja_JP after the pack was removed) to the system default instead of English.
 */
export const HasTextLocale = (locale: string): boolean =>
    locale.split(/[_-]/)[0] === CORE_TEXT_LANG || packTextLocale(locale) !== null

/**
 * Overlays a locale's translations onto core's (English) texts (only keys that exist in core and whose {...} placeholders match; English if there is no translation).
 * Used for comments in style exports, mail, notifications and names the api creates.
 */
export const TextsFor = <K extends string>(core: Readonly<Record<K, string>>, locale: string | null | undefined, pick: (t: PackTextSet) => Record<string, string> | undefined): Record<K, string> => {
    const out = { ...core } as Record<K, string>
    const found = locale ? packTextLocale(locale) : null
    if (!found) { return out }
    const texts = PackTexts(found, pick)
    for (const key of Object.keys(core) as K[]) {
        const t = Object.hasOwn(texts, key) ? texts[key] : undefined
        if (typeof t === "string" && TextPlaceholders(t).join() === TextPlaceholders(core[key]).join()) { out[key] = t }
    }
    return out
}

/** Fills {name} placeholders in a text (names not in vars are left as is) */
export const FillText = (text: string, vars: Readonly<Record<string, string | number>>): string =>
    text.replace(/\{(\w+)\}/g, (m, k: string) => Object.hasOwn(vars, k) ? String(vars[k]) : m)

/** Normalizers of how to read values (the packs'; core's half_width, hyphen and number are in normalize.ts) */
export const Normalizers = (): NormalizerDef[] => defsOf(p => p.normalizers)
/** Code keys (guessed in registration order) */
export const CodeKeys = (): CodeKeyDef[] => defsOf(p => p.codeKeys)
/** Grids (Standard Grid Square and others) */
export const Grids = (): GridDef[] => defsOf(p => p.grids)
/** SRID tables and hints (omitted fields are empty). Tables belong to CRS packs; classes and locateReference belong to region packs. */
export type SridProviderDef = Required<Pick<SridProvider, "srids" | "candidates" | "datumVariants" | "datums">> & SridProvider
const sridProviderOf = (s: SridProvider): SridProviderDef => ({ srids: [], candidates: [], datumVariants: {}, datums: [], ...s })

let sridProviders: { from: LoadedPack[], providers: { pack: LoadedPack, provider: SridProviderDef }[] } | null = null
const sridProvidersOf = () => {
    const from = contentPacks()
    if (sridProviders?.from !== from) {
        sridProviders = { from, providers: from.flatMap(pack => pack.pack.srid ? [{ pack, provider: sridProviderOf(pack.pack.srid) }] : []) }
    }
    return sridProviders.providers
}
export const SridProviders = (): SridProviderDef[] => sridProvidersOf().map(p => p.provider)

/** Extent (manifest bbox) of packs that have an SRID table. Counts whether a point read with a candidate from that table "falls in the region's extent" using that pack's extent. */
export const SridProviderRegions = (): { provider: SridProviderDef, bbox: LonLatBoxes | null }[] =>
    sridProvidersOf().filter(p => p.pack.manifest.id !== GLOBAL_PACK_ID).map(p => ({ provider: p.provider, bbox: ParseLonLatBoxes(p.pack.manifest.bbox) }))

/**
 * Packs that hold SRID tables and the names of their regions (for "range of ..." of candidates and names of classes; when there are several regions, a US candidate does not show a Japanese name).
 * The name of the region pack if it owns the table; for a CRS pack (jp_crs), the name of an enabled region pack of the same bundle. Null if the SRID or table is core's.
 */
export const SridOwnerOf = (srid: number): { provider: SridProviderDef, regionNames: LocalizedText[] } | null => {
    const owner = sridProvidersOf().find(p => p.pack.manifest.id !== GLOBAL_PACK_ID && p.provider.srids.some(e => e.srid === srid))
    if (!owner) { return null }
    const regions = isRegion(owner.pack) ? [owner.pack] : owner.pack.bundle ? ActivePacks().filter(x => x.bundle === owner.pack.bundle) : []
    return { provider: owner.provider, regionNames: regions.map(p => p.manifest.name) }
}

/** Definitions and the packs that own them (id and bundling pack; where the candidate chips come from) */
export const DefsWithPackOf = <T>(pick: (p: RegionPack) => T[] | undefined): { def: T, pack: string, bundle?: string }[] =>
    contentPacks().flatMap(p => (pick(p.pack) ?? []).map(def => ({ def, pack: p.manifest.id, ...p.bundle ? { bundle: p.bundle } : {} })))

/**
 * Packs that provide language handling (search readings, how to read coordinates, notation variants (long vowel marks between digits, ke / small ke)): everything in the build + world-wide layers.
 * It belongs to the language, so like translations (PackTexts) it is not narrowed by enabled regions (even with only us enabled, a Japanese pack lets coordinates written in Japanese, such as north latitude 35.68 and east longitude 139.76, be read).
 * Charset, era names, date formats and normalization stay narrowed by region even when they come from a language pack.
 */
let languageCache: { from: LoadedPack[], global: LoadedPack | null, packs: LoadedPack[] } | null = null
const languagePacks = (): LoadedPack[] => {
    const from = Packs()
    const global = load().global
    if (languageCache?.from !== from || languageCache.global !== global) {
        languageCache = { from, global, packs: global ? [...from, global] : from }
    }
    return languageCache.packs
}

/** Definitions of language handling and the packs that own them (DefsWithPackOf, not narrowed by region) */
export const LanguageDefsWithPackOf = <T>(pick: (p: RegionPack) => T[] | undefined): { def: T, pack: string, bundle?: string }[] =>
    languagePacks().flatMap(p => (pick(p.pack) ?? []).map(def => ({ def, pack: p.manifest.id, ...p.bundle ? { bundle: p.bundle } : {} })))

/** id or alias -> definition */
const findDef = <T extends { id: string, aliases?: string[] }>(defs: T[], id: string): T | null =>
    defs.find(d => d.id === id) ?? defs.find(d => d.aliases?.includes(id)) ?? null

export const NormalizerOf = (id: string) => findDef(Normalizers(), id)
export const CodeKeyOf = (id: string) => findDef(CodeKeys(), id)
export const GridOf = (id: string) => findDef(Grids(), id)

/**
 * Converts an alias (an id from before packs) to the current id. An id in no pack is returned as is (validation then reports "pack required").
 * Saved Plans and imports.summary are not rewritten; they pass through here when read.
 */
export const CanonicalId = (kind: "normalizer" | "code" | "grid", id: string): string =>
    findDef<{ id: string, aliases?: string[] }>(kind === "normalizer" ? Normalizers() : kind === "code" ? CodeKeys() : Grids(), id)?.id ?? id

/** Extents of regions (1 or 2 boxes per pack; manifest bbox. For SRID scoring and guessing lat/lon columns) */
export const RegionBBoxes = (): LonLatBoxes[] =>
    ActivePacks().flatMap(p => { const b = ParseLonLatBoxes(p.manifest.bbox); return b ? [b] : [] })

/** Word dictionaries (the packs' added together; core's words are held by the callers) */
export type RegionWordSet = Required<Pick<RegionWords, "totalRow" | "noteRowPatterns" | "minusSigns">> & {
    codeColumn: { tokens: string[], substrings: string[] }
    axis: Record<"lon" | "lat" | "x" | "y", { tokens: string[], substrings: string[] }>
    ampm: { am: string[], pm: string[] }
    /** 7 entries, from Sunday */
    weekdays: string[][]
    /** 12 entries, from January */
    months: string[][]
    eraFirstYear: string[]
    digitDashes: string[]
    /** Characters treated as the same in address comparison -> the character to normalize to (the first of the pair) */
    addressVariants: Map<string, string>
}

/** The word dictionaries are not rebuilt while the packs (enabled regions, build) stay the same (called per value in import samples) */
let wordsCache: { content: LoadedPack[], language: LoadedPack[], words: RegionWordSet } | null = null
export const RegionWordsOf = (): RegionWordSet => {
    const content = contentPacks()
    const language = languagePacks()
    if (wordsCache?.content !== content || wordsCache.language !== language) { wordsCache = { content, language, words: buildWords() } }
    return wordsCache.words
}

const buildWords = (): RegionWordSet => {
    const words = defsOf(p => p.words ? [p.words] : [])
    const languageWords = languagePacks().flatMap(p => p.pack.words ? [p.pack.words] : [])
    const axis = (a: "lon" | "lat" | "x" | "y") => ({
        tokens: words.flatMap(w => w.axis?.[a]?.tokens ?? []),
        substrings: words.flatMap(w => w.axis?.[a]?.substrings ?? []),
    })
    return {
        totalRow: words.flatMap(w => w.totalRow ?? []),
        noteRowPatterns: words.flatMap(w => w.noteRowPatterns ?? []),
        minusSigns: words.flatMap(w => w.minusSigns ?? []),
        codeColumn: { tokens: words.flatMap(w => w.codeColumn?.tokens ?? []), substrings: words.flatMap(w => w.codeColumn?.substrings ?? []) },
        axis: { lon: axis("lon"), lat: axis("lat"), x: axis("x"), y: axis("y") },
        ampm: { am: words.flatMap(w => w.ampm?.am ?? []), pm: words.flatMap(w => w.ampm?.pm ?? []) },
        weekdays: [0, 1, 2, 3, 4, 5, 6].map(k => words.flatMap(w => w.weekdays?.[k] ?? [])),
        months: _.range(12).map(k => words.flatMap(w => w.months?.[k] ?? [])),
        eraFirstYear: [...new Set(words.flatMap(w => w.eraFirstYear ?? []))],
        // Notation variants belong to language handling, so they are not narrowed by region (languagePacks)
        digitDashes: [...new Set(languageWords.flatMap(w => w.digitDashes ?? []))],
        // If the same character is in two pairs, the earlier pack's pair wins (words are in rank order)
        addressVariants: new Map(languageWords.flatMap(w => w.addressVariants ?? []).flatMap(g => g.map(c => [c, g[0]] as const)).reverse()),
    }
}

/** Charset of packs (the default, when the file cannot be read as UTF-8, is the first) */
export const RegionEncodings = (): string[] => [...new Set(defsOf(p => p.encodings))]

/** Era table (only the earlier-ranked of the packs that have one; mixing would make ranges disagree) */
export const RegionEras = (): PackEra[] => contentPacks().find(p => p.pack.eras?.length)?.pack.eras ?? []

/** Date format candidates (the packs'; core's candidates are in shared/ingest/date_format.ts) */
export const RegionDateFormats = (): string[] => [...new Set(defsOf(p => p.dateFormats))]

// ------------------------------------------------------------------ Format readers and open data

/** Format readers (looked up by id or alias) */
export const Readers = (): ReaderDef[] => defsOf(p => p.readers)
export const TableReaders = (): TableReaderDef[] => Readers().filter((r): r is TableReaderDef => r.kind === "table")
export const RasterReaders = (): RasterReaderDef[] => Readers().filter((r): r is RasterReaderDef => r.kind === "raster")
export const TableReaderOf = (format: string): TableReaderDef | null => findDef(TableReaders(), format)
export const RasterReaderOf = (format: string): RasterReaderDef | null => findDef(RasterReaders(), format)
/** Format aliases (fgd and fgd_dem from before packs) -> current id. Formats without a reader are returned as is. */
export const CanonicalFormat = (format: string): string => findDef(Readers(), format)?.id ?? format

/** Whether an extension pack (extension: true in the manifest) is enabled. Used for guides on fine-grained reference data such as ABR and for which scenarios to show */
export const ExtensionPackInstalled = (): boolean => activeContentPacks().some(p => p.manifest.extension === true)

/** Open data distributors and scenarios */
export const ScenarioGroups = (): ScenarioGroupDef[] => defsOf(p => p.scenarioGroups)
/** Open data manifests (including those that are only column presets) */
export const Scenarios = (): ScenarioDef[] => defsOf(p => p.scenarios)
/** Manifests and the region that owns them (pack id; world-wide layers are global). GET /scenarios */
export const ScenarioEntries = (): { region: string, scenario: ScenarioDef }[] =>
    contentPacks().flatMap(p => (p.pack.scenarios ?? []).map(scenario => ({ region: p.manifest.id, scenario })))
/** scenario.id of a Plan -> scenario (only those that have Plan defaults) */
export const ScenarioOf = (id: string): PlanScenarioDef | null => {
    const p = Scenarios().find(p => p.id === id)
    return p?.plan ? p as PlanScenarioDef : null
}
/** scenario.id of a Plan -> raster scenario (Plan kind is raster) */
export const RasterScenarioOf = (id: string): RasterScenarioDef | null => {
    const p = Scenarios().find(p => p.id === id)
    return p?.raster ? p as RasterScenarioDef : null
}

/** Display name "distributor > data" (per locale; shown for column presets; same order as ScenarioTitle in shared/ingest/scenarios.ts) */
const groupedTitle = (p: ScenarioDef): LocalizedText => {
    const group = ScenarioGroups().find(g => g.id === p.group)
    return group ? _.mapValues(p.title, (title, locale) => `${Localized(group.label, locale)} › ${title}`) : p.title
}

let columnPresets: { from: LoadedPack[], defs: ColumnPresetDef[] } | null = null
/** Column presets (columnPreset of manifests; National Land Numerical Information. Regular expressions are compiled once here) */
export const ColumnPresets = (): ColumnPresetDef[] => {
    const from = contentPacks()
    if (columnPresets?.from !== from) {
        columnPresets = {
            from,
            defs: Scenarios().flatMap(p => p.columnPreset ? [{
                id: p.id,
                title: groupedTitle(p),
                columns: p.columnPreset.columns,
                patterns: p.columnPreset.patterns?.map(({ re, ...rest }) => ({ ...rest, re: PackPattern(re, "i") })),
            }] : []),
        }
    }
    return columnPresets.defs
}

/** Picks a pack's display name by locale (English if absent, else the first; falls back to en_US) */
export const Localized = (text: LocalizedText | undefined, locale: string): string =>
    text ? text[locale] ?? text.en_US ?? Object.values(text)[0] ?? "" : ""

// ------------------------------------------------------------------ Reference data kinds and geocoders

// ------------------------------------------------------------------ Region masters

/** Region masters of enabled packs */
export const Masters = (): MasterDef[] => defsOf(p => p.masters)
export const MasterOf = (id: string): MasterDef | null => Masters().find(m => m.id === id) ?? null
/** Region masters of enabled packs and the packs that own them (copying looks at the data file location (dir) and the pack version; api/src/manager/region_masters.ts) */
export const MasterEntries = (): { def: MasterDef, pack: LoadedPack }[] => contentPacks().flatMap(pack => (pack.pack.masters ?? []).map(def => ({ def, pack })))

/** Reference data kinds (keys of import.reference in app.yaml) */
export const References = (): ReferenceKindDef[] => defsOf(p => p.references)
/** id or alias (municipality, abr_town and others from before packs) -> kind */
export const ReferenceOf = (id: string): ReferenceKindDef | null => findDef(References(), id)

/** Geocoders (in registration order; the first is used when a Plan omits geocoder) */
export const Geocoders = (): GeocoderDef[] => defsOf(p => p.geocoders)
export const GeocoderOf = (id: string): GeocoderDef | null => findDef(Geocoders(), id)

/** Accuracy levels (id or alias; pref and others from before packs) -> level definition */
export const GeocodeLevelOf = (id: string): GeocodeLevelDef | null => findDef(Geocoders().flatMap(g => g.levels), id)
