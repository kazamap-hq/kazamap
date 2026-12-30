// The region pack contract (plugin-api/, kazamap-plugin-api) and the zod schemas core uses to validate it.
// Core reads from this file (contract types and constants are re-exported as is). Packs read only the types of kazamap-plugin-api, not this file.
// The zod schemas are not put in the contract so the contract stays dependency-free (no second zod copy; a pack repository can resolve types without npm install).
// That the schemas and contract types have the same shape is checked at type-check time by sameShape below.
import { z } from "zod"
import { ParseLonLatBoxes, SplitBBox } from "../helpers/lonlat_box"
import { ImportSeriesRulesSchema } from "../ingest/series"
import {
    type ColumnPresetColumn, type ColumnPresetPart, type ImportColumnType, LICENSE_CLASSES, PLUGIN_API_VERSION, PLUGIN_ID_RE,
    type LicenseDef, type PluginManifest, type ScenarioAcquireDef, type ScenarioDef, type ScenarioDetectDef, type ScenarioFileDef, type ScenarioGroupDef, type ScenarioGuideDef,
    PLUGIN_KINDS, SCENARIO_ASK_KEYS, type ScenarioPlanDef, type ScenarioGeometryDef, type ScenarioDateFormatDef, type ScenarioColumnDef, SCENARIO_RASTER_RESAMPLINGS, type ScenarioRasterDef, type ScenarioRegistrationDef, type ScenarioSeriesRulesDef,
    type ScenarioTableDef, type ScenarioTableMatchDef,
    SCENARIO_ROWS_COLUMN_RE, SCENARIO_SCOPE_ID_RE, SCENARIO_SCOPE_PART_KEY_RE, SCENARIO_SCOPE_PART_VALUE_RE, SCENARIO_SCOPE_VALUE_MAX, type ScenarioScopeDef, REFERENCE_NAME_RE, type ReferenceFilter,
    MASTER_DATE_RE, MASTER_FILE_RE, MASTER_NAME_RE, type MasterDef, type ScenarioScopeMasterList, type ScenarioScopeReferenceList,
    SCENARIO_SCOPE_DATA_FILE_RE, type ScenarioScopeDataList, type ScenarioScopeValueDef,
    BASEMAP_TONES, type BasemapColors, GENERATED_BASEMAP_ID_RE, GENERATED_LAYER_KINDS, GENERATED_LAYERS_MAX, GENERATED_MAX_ZOOM, GENERATED_STYLE_FILE_RE,
    GENERATED_VARIANTS_MAX, type GeneratedBasemapDef, type GeneratedLayerDef, MAP_PURPOSES, PREBUILT_BASEMAP_MAX_BYTES, PREBUILT_BASEMAP_URL_RE, SHA256_RE,
} from "../../plugin-api/index"

export * from "../../plugin-api/index"

/** Whether the schema type and the contract type have the same shape (each is assignable to the other). A difference fails type checking. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const sameShape = <A, B>(ok: Same<A, B>) => ok

/** [west, south, east, north] (4326) */
const boxTuple = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90), z.number(), z.number().min(-90).max(90)])
/**
 * One box (recommended.view). west > east, or east > 180 (the east written as +360), crosses the antimeridian.
 * South is less than north.
 */
const viewSchema = boxTuple.refine(b => b[1] < b[3] && SplitBBox(b) !== null, "invalid bbox (south must be less than north)")
/** Extent (PackBBox): one box, or an array of one or two boxes (a form ParseLonLatBoxes can read). South is less than north. */
const bboxSchema = z.union([boxTuple, z.array(boxTuple).min(1).max(2)])
    .refine(b => ParseLonLatBoxes(b)?.every(([, s, , n]) => s < n) ?? false, "invalid bbox (1 box, or 1-2 boxes split at the antimeridian; south must be less than north)")

/** kazamap-plugin.json. Validated with zod at startup (only a failing pack is disabled). */
export const PluginManifestSchema = z.object({
    id: z.string().regex(PLUGIN_ID_RE),
    apiVersion: z.literal(PLUGIN_API_VERSION),
    version: z.string().min(1),
    kind: z.enum(PLUGIN_KINDS).optional(),
    extension: z.boolean().optional(),
    rank: z.number().int().optional(),
    packs: z.array(z.object({ path: z.string().min(1), rank: z.number().int().optional() })).optional(),
    name: z.record(z.string(), z.string()).refine(v => Object.keys(v).length > 0),
    bbox: bboxSchema.optional(),
    license: z.string().min(1),
    maintainers: z.array(z.object({ name: z.string().min(1), github: z.string().min(1).optional(), url: z.string().min(1).optional() })).optional(),
    recommended: z.object({
        locale: z.string().optional(),
        basemap: z.string().optional(),
        font: z.string().optional(),
        view: viewSchema.optional(),
    }).optional(),
})
sameShape<z.infer<typeof PluginManifestSchema>, PluginManifest>(true)

// ------------------------------------------------------------------ Open data manifests (same shape as ScenarioDef in the contract)

const localized = z.record(z.string(), z.string())
const scenarioDefId = z.string().min(1).max(64)
const referenceRole = z.string().regex(REFERENCE_NAME_RE)

export const ReferenceFilterSchema = z.strictObject({
    absent: z.array(referenceRole).max(8).optional(),
    present: z.array(referenceRole).max(8).optional(),
})
sameShape<z.infer<typeof ReferenceFilterSchema>, ReferenceFilter>(true)

export const ScenarioGroupSchema = z.strictObject({
    id: scenarioDefId,
    label: localized,
    extension: z.boolean().optional(),
})
sameShape<z.infer<typeof ScenarioGroupSchema>, ScenarioGroupDef>(true)

export const LicenseSchema = z.strictObject({
    licenseClass: z.enum(LICENSE_CLASSES),
    license: z.string().min(1).max(1000),
    attribution: z.string().min(1).max(1000),
    url: z.string().regex(/^https?:\/\/[^\s"'<>]+$/).max(2048).optional(),
})
sameShape<z.infer<typeof LicenseSchema>, LicenseDef>(true)

export const ScenarioScopeReferenceListSchema = z.strictObject({
    reference: scenarioDefId,
    value: referenceRole,
    label: z.array(referenceRole).min(1).max(8),
    where: ReferenceFilterSchema.optional(),
    current: referenceRole.optional(),
})
sameShape<z.infer<typeof ScenarioScopeReferenceListSchema>, ScenarioScopeReferenceList>(true)

/** List from a region master. Whether the master, level and parent scope exist is checked by checkScenario in registry */
export const ScenarioScopeMasterListSchema = z.strictObject({
    master: scenarioDefId,
    level: z.union([z.string().regex(MASTER_NAME_RE), z.array(z.string().regex(MASTER_NAME_RE)).min(1).max(8)]),
    value: z.union([z.literal("code"), z.string().regex(new RegExp(`^extra\\.${MASTER_NAME_RE.source.slice(1, -1)}$`))]).optional(),
    parentScope: z.string().regex(SCENARIO_SCOPE_ID_RE).optional(),
    asOf: z.string().regex(MASTER_DATE_RE).optional(),
    exclude: z.array(z.string().min(1).max(SCENARIO_SCOPE_VALUE_MAX)).max(1000).optional(),
    expand: z.string().regex(MASTER_NAME_RE).optional(),
})
sameShape<z.infer<typeof ScenarioScopeMasterListSchema>, ScenarioScopeMasterList>(true)

/** One value of a scope's fixed list (one entry of values, or one entry of a data file list) */
export const ScenarioScopeValueSchema = z.strictObject({
    value: z.string().min(1).max(SCENARIO_SCOPE_VALUE_MAX),
    label: localized,
    license: LicenseSchema.optional(),
    approxBytes: z.number().int().nonnegative().optional(),
    parts: z.record(z.string().regex(SCENARIO_SCOPE_PART_KEY_RE), z.string().regex(SCENARIO_SCOPE_PART_VALUE_RE)).optional(),
    bbox: bboxSchema.optional(),
})
sameShape<z.infer<typeof ScenarioScopeValueSchema>, ScenarioScopeValueDef>(true)

/** Fixed list of a data file. Read by the api (UseScopeDataLoader in registry) */
export const ScenarioScopeDataListSchema = z.strictObject({
    data: z.string().regex(SCENARIO_SCOPE_DATA_FILE_RE),
})
sameShape<z.infer<typeof ScenarioScopeDataListSchema>, ScenarioScopeDataList>(true)

export const ScenarioScopeSchema = z.strictObject({
    id: z.string().regex(SCENARIO_SCOPE_ID_RE),
    label: localized,
    values: z.array(ScenarioScopeValueSchema).optional(),
    list: z.union([ScenarioScopeReferenceListSchema, ScenarioScopeMasterListSchema, ScenarioScopeDataListSchema]).optional(),
    bbox: ScenarioScopeMasterListSchema.pick({ master: true, level: true, value: true, asOf: true }).optional(),
    pattern: z.string().min(1).max(200).optional(),
    codeKey: z.string().min(1).max(64).optional(),
    hint: localized.optional(),
    required: z.boolean().optional(),
    max: z.number().int().positive().optional(),
    rows: z.strictObject({ column: z.string().regex(SCENARIO_ROWS_COLUMN_RE) }).optional(),
})
sameShape<z.infer<typeof ScenarioScopeSchema>, ScenarioScopeDef>(true)

export const ScenarioFileSchema = z.strictObject({
    url: z.string().min(1).max(2048),
    entry: z.string().min(1).max(512),
    part: z.literal("pos").optional(),
    each: z.string().regex(SCENARIO_SCOPE_ID_RE).optional(),
    ifEmpty: z.enum(["skip", "all"]).optional(),
    onlyIfEmpty: z.string().regex(SCENARIO_SCOPE_ID_RE).optional(),
    only: z.array(z.string().min(1).max(SCENARIO_SCOPE_VALUE_MAX)).min(1).max(1000).optional(),
})
sameShape<z.infer<typeof ScenarioFileSchema>, ScenarioFileDef>(true)

export const ScenarioAcquireSchema = z.strictObject({
    hosts: z.array(z.string().min(1).max(253)).min(1),
    scopes: z.array(ScenarioScopeSchema).optional(),
    files: z.array(ScenarioFileSchema).min(1),
    approxBytes: z.number().int().nonnegative(),
    emptyZipIsError: z.boolean().optional(),
})
sameShape<z.infer<typeof ScenarioAcquireSchema>, ScenarioAcquireDef>(true)

// Plan of a scenario (it may hold every table item of a Plan). Only the shape is checked here; contents (column names, types, SRID values and so on) are checked by Plan validation
const planName = z.string().min(1)
const transformSridField = z.literal(4326).nullable().optional()
const ScenarioGeometrySchema = z.union([
    z.strictObject({ type: z.literal("none") }),
    z.strictObject({ type: z.literal("native"), column: planName, srid: z.number().int().nullable(), transform_srid: transformSridField }),
    z.strictObject({ type: z.literal("xy"), x: planName, y: planName, srid: z.number().int(), column: planName, transform_srid: transformSridField }),
    z.strictObject({ type: z.enum(["wkt", "wkb", "geojson"]), source: planName, srid: z.number().int(), column: planName, transform_srid: transformSridField }),
    z.strictObject({ type: z.literal("grid"), source: planName, grid: z.string().min(1).max(64), column: planName }),
    z.strictObject({
        type: z.literal("code_join"), source: planName, code: z.string().min(1).max(64), column: planName, transform_srid: transformSridField,
        as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }),
    z.strictObject({
        type: z.literal("geocode"), geocoder: z.string().min(1).max(64), sources: z.array(planName).min(1).max(8), column: planName,
        level_column: planName.nullable().optional(), address_column: planName.nullable().optional(), transform_srid: transformSridField,
    }),
])
sameShape<z.infer<typeof ScenarioGeometrySchema>, ScenarioGeometryDef>(true)

const ScenarioDateFormatSchema = z.strictObject({
    patterns: z.array(z.string().min(1).max(200)).min(1).max(32),
    year: z.union([z.number().int(), z.literal("import")]).optional(),
    unmatched: z.union([z.enum(["error", "null", "today", "now"]), z.strictObject({ value: z.string().min(1).max(200) })]).optional(),
})
sameShape<z.infer<typeof ScenarioDateFormatSchema>, ScenarioDateFormatDef>(true)

const ScenarioColumnSchema = z.strictObject({
    source: planName, name: planName, type: z.custom<ImportColumnType>(v => typeof v === "string").nullable().optional(),
    include: z.boolean().optional(),
    normalize: z.array(z.string().min(1).max(64)).max(16).optional(),
    timezone: z.string().min(1).max(64).optional(),
    date_format: ScenarioDateFormatSchema.optional(),
    label: z.string().min(1).max(200).nullable().optional(),
})
sameShape<z.infer<typeof ScenarioColumnSchema>, ScenarioColumnDef>(true)

export const ScenarioPlanSchema = z.strictObject({
    format: z.string().min(1).max(64),
    encoding: z.string().min(1).max(32).optional(),
    sheet: z.string().min(1).max(1024).optional(),
    range: z.string().min(1).max(32).optional(),
    header_rows: z.number().int().min(0).max(20).optional(),
    exclude_rows: z.array(z.enum(["total", "note"])).max(2).optional(),
    columns: z.array(ScenarioColumnSchema).optional(),
    column_case: z.enum(["lower"]).optional(),
    source_column: z.boolean().optional(),
    geometry: ScenarioGeometrySchema,
    geometryWithReference: z.strictObject({
        type: z.literal("code_join"), source: planName, code: z.string().min(1).max(64), column: planName,
    }).optional(),
    lookups: z.array(z.strictObject({
        source: planName, name: planName, values: z.record(z.string(), z.string()), label: z.string().max(200).optional(),
    })).optional(),
    dissolve: z.strictObject({ by: z.array(planName).min(1) }).optional(),
    split: z.strictObject({
        level: z.number().int().min(1), max_vertices: z.number().int().optional(), code_column: planName.optional(), part_column: planName.optional(),
    }).optional(),
    table_mode: z.enum(["plain", "append"]).optional(),
    key_columns: z.array(planName).min(1).optional(),
    defaultTable: z.string().min(1).max(63),
    fileImportable: z.boolean(),
    join: z.strictObject({ keys: z.array(planName).min(1), columns: z.array(planName).min(1) }).optional(),
    indexes: z.array(z.array(planName).min(1)).optional(),
    transform: z.strictObject({ sql: z.string().min(1).max(100_000) }).optional(),
})
sameShape<z.infer<typeof ScenarioPlanSchema>, ScenarioPlanDef>(true)

// ------------------------------------------------------------------ Whole scenarios

/** Upper limit of tables in a whole scenario (same as groups of the grouping rules) */
export const SCENARIO_TABLES_MAX = 200
/** Upper limit of column names in match (the column limit of a PG table) */
export const SCENARIO_TABLE_MATCH_COLUMNS_MAX = 1600

export const ScenarioTableMatchSchema = z.strictObject({
    format: z.string().min(1).max(64),
    columns: z.array(z.string().min(1).max(1024)).min(1).max(SCENARIO_TABLE_MATCH_COLUMNS_MAX),
})
sameShape<z.infer<typeof ScenarioTableMatchSchema>, ScenarioTableMatchDef>(true)

export const ScenarioTableSchema = z.strictObject({
    rule: z.number().int().min(0).max(SCENARIO_TABLES_MAX - 1).nullable(),
    match: ScenarioTableMatchSchema.nullable(),
    plan: ScenarioPlanSchema,
})
sameShape<z.infer<typeof ScenarioTableSchema>, ScenarioTableDef>(true)

/** Issue found by checking a whole scenario (path is the position from tables) */
export interface ScenarioTablesProblem {
    path: (string | number)[]
    message: string
}

/**
 * Checks tables of a whole scenario and the grouping rules of pairs (after the shape check by ScenarioTableSchema). Shared by user scenarios (shared/types/user_scenarios.ts) and
 * the pack's checkPack (shared/plugin/registry.ts).
 * - Exactly one of rule and match (a table made by a rule has rule; others have match).
 * - rule is within groups of the grouping rules, and each rule appears only once (tables made from rows of the same rule are read the same way).
 * - The format of match is the same as the plan's format (files of another format do not match, so a different one would never be used).
 * - Each plan is a file or URL import (fileImportable) and has neither join (needs an automatically fetched file) nor geometryWithReference (position-reference
 *   joins belong only to single-table scenarios).
 */
export const ScenarioTablesProblems = (tables: readonly ScenarioTableDef[], rules: ScenarioSeriesRulesDef | null | undefined): ScenarioTablesProblem[] => {
    const problems: ScenarioTablesProblem[] = []
    const groups = rules?.groups?.length ?? 0
    const seen = new Set<number>()
    tables.forEach((t, i) => {
        if ((t.rule === null) === (t.match === null)) { problems.push({ path: [i], message: "either rule or match is required (not both)" }) }
        if (t.rule !== null) {
            if (t.rule >= groups) { problems.push({ path: [i, "rule"], message: `rule must point to one of the ${groups} series rule groups` }) }
            if (seen.has(t.rule)) { problems.push({ path: [i, "rule"], message: `rule ${t.rule} is used twice` }) }
            seen.add(t.rule)
        }
        if (t.match && t.match.format !== t.plan.format) { problems.push({ path: [i, "match", "format"], message: "match.format must be the same as plan.format" }) }
        if (!t.plan.fileImportable) { problems.push({ path: [i, "plan", "fileImportable"], message: "plans of tables must be file importable" }) }
        if (t.plan.join) { problems.push({ path: [i, "plan", "join"], message: "plans of tables cannot have join" }) }
        if (t.plan.geometryWithReference) { problems.push({ path: [i, "plan", "geometryWithReference"], message: "plans of tables cannot have geometryWithReference" }) }
    })
    return problems
}

export const ScenarioRasterSchema = z.strictObject({
    format: z.string().min(1).max(64),
    srid: z.number().int().positive().optional(),
    resampling: z.enum(SCENARIO_RASTER_RESAMPLINGS).optional(),
    fileImportable: z.boolean(),
})
sameShape<z.infer<typeof ScenarioRasterSchema>, ScenarioRasterDef>(true)

export const ScenarioDetectSchema = z.strictObject({
    formats: z.array(z.string().min(1)).optional(),
    columns: z.array(z.string().min(1)).min(1),
    columnCount: z.number().int().positive().optional(),
    geometry: z.boolean().optional(),
    values: z.record(z.string(), z.string().min(1).max(200)).optional(),
})
sameShape<z.infer<typeof ScenarioDetectSchema>, ScenarioDetectDef>(true)

export const ColumnPresetColumnSchema = z.strictObject({
    source: z.string().min(1),
    name: z.string().min(1),
    label: z.string(),
    unit: z.string().min(1).max(32).optional(),
    codes: z.record(z.string(), z.string()).optional(),
    code: z.boolean().optional(),
})
sameShape<z.infer<typeof ColumnPresetColumnSchema>, ColumnPresetColumn>(true)

export const ColumnPresetPartSchema = z.strictObject({
    columns: z.array(ColumnPresetColumnSchema),
    patterns: z.array(ColumnPresetColumnSchema.omit({ source: true }).extend({ re: z.string().min(1).max(200) })).optional(),
})
sameShape<z.infer<typeof ColumnPresetPartSchema>, ColumnPresetPart>(true)

const webUrl = z.string().regex(/^https:\/\/[^\s"'<>]+$/).max(2048)
const guideText = z.record(z.string(), z.string().min(1).max(2000)).refine(v => Object.keys(v).length > 0)
const guideTexts = z.array(guideText).max(40)

export const ScenarioGuideSchema = z.strictObject({
    url: webUrl,
    steps: guideTexts.min(1),
    file: guideText.optional(),
    notes: guideTexts.optional(),
})
sameShape<z.infer<typeof ScenarioGuideSchema>, ScenarioGuideDef>(true)

export const ScenarioRegistrationSchema = z.strictObject({
    url: webUrl,
    summary: guideText,
    steps: guideTexts.min(1),
    notes: guideTexts.optional(),
})
sameShape<z.infer<typeof ScenarioRegistrationSchema>, ScenarioRegistrationDef>(true)

export const ScenarioSchema = z.strictObject({
    id: scenarioDefId,
    group: scenarioDefId,
    extension: z.boolean().optional(),
    title: localized,
    hint: localized.optional(),
    publisher: localized,
    version: z.string().min(1).max(32),
    licenseClass: z.enum(LICENSE_CLASSES),
    license: z.string().min(1),
    attribution: z.string().min(1),
    homepage: z.string().min(1).max(2048),
    boundaryPolicy: localized.optional(),
    columnPreset: ColumnPresetPartSchema.optional(),
    detect: ScenarioDetectSchema.optional(),
    acquire: ScenarioAcquireSchema.optional(),
    plan: ScenarioPlanSchema.optional(),
    ask: z.array(z.enum(SCENARIO_ASK_KEYS)).min(1).max(SCENARIO_ASK_KEYS.length).optional(),
    raster: ScenarioRasterSchema.optional(),
    provides: z.strictObject({ reference: scenarioDefId }).optional(),
    guide: ScenarioGuideSchema.optional(),
    registration: ScenarioRegistrationSchema.optional(),
    notices: guideTexts.optional(),
    columnLabels: z.record(z.string().min(1).max(63), localized).optional(),
    columnGroups: z.array(z.strictObject({ label: localized, columns: z.array(z.string().min(1).max(63)).min(1).max(1600) })).max(400).optional(),
    seriesRules: ImportSeriesRulesSchema.optional(),
    tables: z.array(ScenarioTableSchema).min(1).max(SCENARIO_TABLES_MAX).optional(),
})
sameShape<z.infer<typeof ImportSeriesRulesSchema>, ScenarioSeriesRulesDef>(true)
sameShape<z.infer<typeof ScenarioSchema>, ScenarioDef>(true)

// ------------------------------------------------------------------ Region masters (same shape as MasterDef in the contract)

export const MasterSchema = z.strictObject({
    id: scenarioDefId,
    label: localized,
    levels: z.array(z.strictObject({ id: z.string().regex(MASTER_NAME_RE), label: localized })).min(1).max(8),
    file: z.string().regex(MASTER_FILE_RE).max(256),
    source: z.strictObject({
        name: localized,
        license: z.string().min(1).max(1000),
        attribution: z.string().min(1).max(1000),
        asOf: z.string().regex(MASTER_DATE_RE),
    }),
    nameJoin: z.record(z.string().min(1).max(16), z.strictObject({ separator: z.string().max(8), order: z.enum(["top_down", "bottom_up"]) })).optional(),
    // IANA time zone name (one that Intl knows)
    timeZone: z.string().max(64).refine(tz => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true } catch { return false } }, "unknown time zone").optional(),
    childOrder: z.enum(["code", "name"]).optional(),
})
sameShape<z.infer<typeof MasterSchema>, MasterDef>(true)

// ------------------------------------------------------------------ Basemaps generated from masters (same shape as GeneratedBasemapDef in the contract)
// Shape only. Whether the master, level and scenario exist, id overlaps and zoom combinations are checked by checkPack in registry; the contents of highlight colors and the style template
// are checked by check.ts and by core (before distribution).

const masterName = z.string().regex(MASTER_NAME_RE)
const generatedZoom = z.number().int().min(0).max(GENERATED_MAX_ZOOM)
const GeneratedLayerSchema = z.strictObject({
    id: masterName,
    master: scenarioDefId,
    level: z.union([masterName, z.array(masterName).min(1).max(8)]),
    kind: z.enum(GENERATED_LAYER_KINDS),
    minzoom: generatedZoom.optional(),
    maxzoom: generatedZoom.optional(),
    detail: z.strictObject({ scenario: scenarioDefId, minzoom: generatedZoom.optional() }).optional(),
    asOf: z.string().regex(MASTER_DATE_RE).optional(),
})
sameShape<z.infer<typeof GeneratedLayerSchema>, GeneratedLayerDef>(true)

// Appearance shown in the list (shared by the parent and variants)
const generatedView = {
    id: z.string().regex(GENERATED_BASEMAP_ID_RE),
    label: localized.refine(v => Object.keys(v).length > 0, "label is empty"),
    uses: z.array(z.enum(MAP_PURPOSES)).optional(),
    tone: z.enum(BASEMAP_TONES).optional(),
    colors: z.custom<BasemapColors>(v => !!v && typeof v === "object" && !Array.isArray(v), "colors must be an object").optional(),
    locales: z.array(z.string().min(1).max(16)).max(32).optional(),
    style: z.string().regex(GENERATED_STYLE_FILE_RE),
}
export const GeneratedBasemapSchema = z.strictObject({
    ...generatedView,
    attribution: z.string().min(1).max(2000),
    layers: z.array(GeneratedLayerSchema).min(1).max(GENERATED_LAYERS_MAX),
    variants: z.array(z.strictObject(generatedView)).min(1).max(GENERATED_VARIANTS_MAX).optional(),
    prebuilt: z.strictObject({
        url: z.string().max(2000).regex(PREBUILT_BASEMAP_URL_RE),
        sha256: z.string().regex(SHA256_RE),
        bytes: z.number().int().min(1).max(PREBUILT_BASEMAP_MAX_BYTES),
    }).optional(),
})
sameShape<z.infer<typeof GeneratedBasemapSchema>, GeneratedBasemapDef>(true)
