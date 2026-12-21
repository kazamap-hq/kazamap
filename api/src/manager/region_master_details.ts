import _ from "ansuko"
import { createReadStream } from "node:fs"
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import pg from "pg"
import { from as copyFrom } from "pg-copy-streams"
import { AdvisoryLockArgs, Client, Query, Rows, RollbackAndRelease, type pgClient } from "kazamap-shared/helpers/db"
import { BuildScenarioPlan, CanAcquireScenario, SCENARIO_SCOPE_VALUES_MAX, ScenarioDownloads, type ScenarioScopes } from "kazamap-shared/ingest/scenarios"
import { CurrentRegions, GeneratedBasemapEntries, MasterOf, ScenarioOf, ReferenceOf } from "kazamap-shared/plugin/registry"
import { GENERATED_DETAIL_MINZOOM, GENERATED_MAX_ZOOM, MasterListLevels, type PlanScenarioDef, type ScenarioAcquireDef } from "kazamap-shared/plugin/types"
import type { RegionMasterDetailFileSet } from "kazamap-shared/types/generated_basemap"
import { ParseImportPlan, type ImportProgress, type ImportTablePlan } from "kazamap-shared/types/import"
import { GuardTransaction } from "@src/manager/db_guard"
import { RunReadInChild, type ChildReadResult } from "@src/manager/ingest/child"
import { IngestError } from "@src/manager/ingest/error"
import { FetchScenarioSources } from "@src/manager/ingest/scenario_fetch"
import { ScenarioScopeValues } from "@src/manager/ingest/reference"
import type { SourceFile } from "@src/manager/ingest/source"
import { GetImportConfig, IngestTempRoot } from "@src/manager/ingest/store"
import { PostgisSchema } from "@src/manager/pg_type"
import { EnsureRegionMasters, MasterToday } from "@src/manager/region_masters"

// Source boundaries for the high zoom levels of blank basemaps.
// For the layers of the blank basemaps the enabled packs can build (generatedBasemaps), the detail.scenario scenario is fetched and read
// with the open data scenario machinery (FetchScenarioSources, RunReadInChild). Only the write is done here, into the system schema
// table region_master_details (the import's WriteImport, imports rows and jobs are not used).
// Each row (code) of a master level becomes one shape: the source boundary's shape if it has that code; otherwise the union of the
// shapes of the codes that are descendants of that row in the master (state = counties, designated city = wards); if neither exists, the
// master's shape fills in and this is recorded. z14 keeps the original shape; z11-13 are simplified with ST_CoverageSimplify.
// Callers are the second half of the setup and the admin settings screen (the build job). This file only does the work.
//
// SECURITY (SQL): writes go through the api connection (kazamap_app, same as the copy of region_masters) and only touch two system
// schema tables and pg_temp temp tables. Values are passed as parameters. Identifiers are fixed names, the PostGIS schema
// (escapeIdentifier) and column numbers of the COPY file (c0, ...; numbers only). The URLs fetched are only the scenario definition's
// templates expanded with scope values (the rules of scenario_fetch.ts apply unchanged).

/** One set of source boundaries (master, level, scenario). A scenario is fetched only once and used to build every set that uses it. */
export interface RegionMasterDetailGroup {
    master: string
    level: string
    scenario: string
    /** Points in time of the master (a layer's asOf, or today). If several layers use the same set, the rows valid at any of them. */
    days: string[]
}

export interface RegionMasterDetailLoaded {
/** One loaded set. */
    master: string
    level: string
    scenario: string
    scenario_version: string
    row_count: number
    /** Codes filled in with the master's shape. */
    filled_codes: string[]
    /** Codes partly filled in with the master's shape (descendants without a source boundary). */
    partial_codes: string[]
    simplify: SimplifyMethod
}

/** Result of a load. */
export interface RegionMasterDetailResult {
    loaded: RegionMasterDetailLoaded[]
    /** Sets that were not refetched because the version is the same. */
    unchanged: RegionMasterDetailGroup[]
    /** Sets that are no longer used (deleted; "master/level/source"). */
    removed: string[]
}

/** Progress, shown on screen by the build job. import is the detailed progress inside fetching and reading. */
export interface RegionMasterDetailProgress {
    scenario: string
    /** Which scenario this is (from 1) and the total. */
    index: number
    total: number
    stage: "downloading" | "reading" | "writing" | "merging" | "simplifying"
    /** The set of merging and simplifying ("master/level"). */
    group?: string
    /** For merging, the number of parents whose shapes were merged; for simplifying, the number of finished zoom levels. */
    step?: { done: number, total: number }
    import?: ImportProgress
    /**
     * For downloading and reading: which fetch this is (from 0), and the name of each fetch (when fetching per range value, such as a
     * prefecture or state; the name is locale -> text, or null unless exactly one value is split out).
     */
    chunk?: { index: number, labels: (Record<string, string> | null)[] }
}

/** Current state of a set (the admin settings screen and the stale marker). reasons are why it is stale: scenario (the scenario's version), master (the master's sha256), days (the selected master rows changed between the dates). */
export interface RegionMasterDetailStatus extends RegionMasterDetailGroup {
    state: "missing" | "stale" | "current"
    reasons: ("scenario" | "master" | "days")[]
}

/** Estimated time to refetch (shown before pressing the button). previous is the last duration; size is a rough estimate from the scenario's approxBytes (fetching time is not included). */
export interface RegionMasterDetailEstimate {
    scenario: string
    seconds: number
    basis: "previous" | "size"
}

export type RegionMasterDetailErrorReason = "master_not_loaded" | "scenario_not_found" | "scenario_fetch_disabled" | "missing_file" | "invalid_source"

/** Why a load cannot proceed (shown on the admin settings screen). Failures of fetching and reading stay IngestError. */
export class RegionMasterDetailError extends Error {
    constructor(public reason: RegionMasterDetailErrorReason, message?: string) {
        super(message ?? reason)
    }
}

type SimplifyMethod = "coverage" | "each"
export type DetailScenario = PlanScenarioDef & { acquire: ScenarioAcquireDef }

/** Simplification tolerance (degrees) for z11-13: half a pixel of a 256 px tile = 360 / (512 * 2^z). */
export const DetailSimplifyTolerance = (zoom: number): number => 360 / (512 * 2 ** zoom)

/**
 * Sets of source boundaries to fetch, from the layers of the blank basemaps the enabled packs can build (per master, level and scenario;
 * an array of levels is split per level). regions is handled like GeneratedBasemapEntries (when omitted, the currently enabled regions).
 */
export const RegionMasterDetailGroups = (regions: readonly string[] | undefined = CurrentRegions() ?? undefined): RegionMasterDetailGroup[] => {
    const groups = new Map<string, RegionMasterDetailGroup>()
    for (const { def } of GeneratedBasemapEntries(regions)) {
        for (const layer of def.layers) {
            if (!layer.detail) { continue }
            const day = layer.asOf ?? MasterToday(layer.master)
            for (const level of MasterListLevels(layer)) {
                const key = JSON.stringify([layer.master, level, layer.detail.scenario])
                const g = groups.get(key) ?? { master: layer.master, level, scenario: layer.detail.scenario, days: [] }
                if (!g.days.includes(day)) { g.days.push(day) }
                groups.set(key, g)
            }
        }
    }
    return [...groups.values()]
}

/** One fetch (how scopes are chosen, and the name when split per scope value). */
interface ScopeChunk { scopes: ScenarioScopes, label: Record<string, string> | null }

/**
 * Scopes to fetch: a required scope takes all its values (values, list.data, list.master); other scopes are not selected and the whole is read.
 * Values beyond the scope's max (and the per-import limit SCENARIO_SCOPE_VALUES_MAX) are fetched in several rounds (one per combination of scope values).
 */
export const scopeChunks = async (scenario: DetailScenario, whole = false): Promise<ScopeChunk[]> => {
    let chunks: { scopes: ScenarioScopes, labels: Record<string, string>[] }[] = [{ scopes: {}, labels: [] }]
    for (const s of scenario.acquire.scopes ?? []) {
        // A scope with a per-value file (each) is fetched and read one value at a time, even if it need not be selected: reading all of N03
        // at once made GEOS in dissolve use memory outside DuckDB's memory_limit and OOM on a 7.7 GiB dev machine. One at a time also keeps
        // a retry after an interruption small.
        // whole is for when a closed network was given the whole file (an optional scope is not selected and the whole is read at once).
        const perValue = !whole && scenario.acquire.files.some(f => f.each === s.id)
        if (!s.required && !perValue) { continue }
        const listed = s.values?.length
            ? s.values.map(v => ({ value: v.value, labels: v.label as Record<string, string> }))
            : (await ScenarioScopeValues(scenario.id, s.id, null, null))?.map(v => ({ value: v.value, labels: v.labels ?? { und: v.label } })) ?? []
        // If an optional scope's values cannot be listed, fetch the whole at once as before.
        if (!s.required && !listed.length) { continue }
        if (!listed.length) { throw new RegionMasterDetailError("invalid_source", `${scenario.id}: scope "${s.id}" has no values`) }
        const parts = _.chunk(listed, perValue ? 1 : Math.min(s.max ?? Infinity, SCENARIO_SCOPE_VALUES_MAX))
        chunks = chunks.flatMap(c => parts.map(p => ({
            scopes: { ...c.scopes, [s.id]: p.map(v => v.value) },
            // Only a scope with exactly one value gets a name for progress (a scope fetched together gets none).
            labels: p.length === 1 ? [...c.labels, p[0].labels] : c.labels,
        })))
    }
    return chunks.map(c => ({ scopes: c.scopes, label: chunks.length > 1 && c.labels.length ? joinLabels(c.labels) : null }))
}

/** Joins the names of the scopes into one (per locale; a locale without a name uses the first name). */
const joinLabels = (labels: Record<string, string>[]): Record<string, string> => {
    const locales = _.uniq(labels.flatMap(l => Object.keys(l)))
    return Object.fromEntries(locales.map(loc => [loc, labels.map(l => l[loc] ?? l.en_US ?? Object.values(l)[0] ?? "").join(" ")]))
}

/** Plan for a fetch (only handed to the reader; the destination is not used, so fixed names are given). */
const detailPlan = (scenario: DetailScenario, scopes: ScenarioScopes): ImportTablePlan => {
    const parsed = ParseImportPlan(BuildScenarioPlan(scenario, { source: { type: "scenario", scopes }, schema: "kz_detail", table: "kz_detail", replace: false }))
    if (!parsed.ok || parsed.plan.kind !== "table") {
        throw new RegionMasterDetailError("invalid_source", parsed.ok ? "not a table plan" : parsed.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "))
    }
    return parsed.plan
}

/**
 * Matches files handed over for closed networks to the files that would have been fetched. Names are the original distribution names
 * (the last part of the URL). missing_file (with the missing names) if some are absent. The reading DuckDB can only read inside the work
 * directory, so files are copied under the same fixed names as fetched ones (upload_<n>.<extension>).
 */
const uploadedSources = async (scenario: DetailScenario, scopes: ScenarioScopes, files: string[], dir: string): Promise<SourceFile[]> => {
    const downloads = ScenarioDownloads(scenario, scopes)
    const found = downloads.map(d => ({ d, name: path.posix.basename(new URL(d.url).pathname) })).map(x => ({ ...x, file: files.find(f => path.basename(f) === x.name) }))
    const missing = found.filter(x => !x.file).map(x => x.name)
    if (missing.length) { throw new RegionMasterDetailError("missing_file", missing.join(", ")) }
    const sources: SourceFile[] = []
    for (const [i, { d, name, file }] of found.entries()) {
        const ext = path.extname(name).toLowerCase()
        const dest = path.join(dir, `upload_${i}${/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ""}`)
        await copyFile(file!, dest)
        sources.push({ path: dest, entry: d.entry, ...(d.part ? { part: d.part } : {}), ...(d.entry.includes("*") ? { entryPattern: true } : {}) })
    }
    return sources
}

/** Names of the files per fetch (the last part of the URL). */
const downloadNames = (scenario: DetailScenario, chunks: ScopeChunk[]): { name: string, url: string }[] =>
    _.uniqBy(chunks.flatMap(c => ScenarioDownloads(scenario, c.scopes)).map(d => ({ name: path.posix.basename(new URL(d.url).pathname), url: d.url })), f => f.name)

/** Whole files that can be handed over in place of the per-value files (empty if the same as when not split). */
const wholeFiles = async (scenario: DetailScenario): Promise<{ name: string, url: string }[]> => {
    const split = downloadNames(scenario, await scopeChunks(scenario))
    const whole = downloadNames(scenario, await scopeChunks(scenario, true))
    return whole.every(w => split.some(f => f.name === w.name)) ? [] : whole
}

/**
 * Whether the handed-over files are whole files: if the per-value files are not all present but the whole files are, the whole is read
 * at once (reading all of N03 uses about 3.8 GiB in the read child process; the recommended memory is warned about on screen).
 */
const usesWholeFiles = async (scenario: DetailScenario, files: string[]): Promise<boolean> => {
    const has = (name: string) => files.some(f => path.basename(f) === name)
    const whole = await wholeFiles(scenario)
    if (!whole.length || !whole.every(w => has(w.name))) { return false }
    return !downloadNames(scenario, await scopeChunks(scenario)).every(f => has(f.name))
}

/** One read chunk (the COPY file, the column names in the COPY file's column order, the index of the code column, and the coordinate system). */
export interface ReadChunk { copyFile: string, columns: number, names: string[], codeIndex: number, srid: number }

/**
 * Fetches and reads a scenario (does not touch the DB; everything is read first so a transaction is not held open while waiting for downloads).
 * Source boundaries need the reference data's code column (codeColumn: true, the default). Town and block-number data (geocode_places)
 * only looks at the row's column names (false; codeIndex is -1).
 */
export const fetchAndRead = async (
    scenario: DetailScenario,
    workDir: string,
    options: { files?: string[], codeColumn?: boolean, signal: AbortSignal, progress: (stage: RegionMasterDetailProgress["stage"], p: ImportProgress | undefined, chunk: RegionMasterDetailProgress["chunk"]) => void },
): Promise<ReadChunk[]> => {
    const config = GetImportConfig()
    if (!options.files && !config.scenario_fetch) { throw new RegionMasterDetailError("scenario_fetch_disabled", scenario.id) }
    const needCode = options.codeColumn !== false
    const codeColumn = needCode ? ReferenceOf(scenario.provides?.reference ?? "")?.columns.code : undefined
    if (needCode && !codeColumn) { throw new RegionMasterDetailError("invalid_source", `${scenario.id}: no boundary reference`) }
    const out: ReadChunk[] = []
    const chunks = options.files && await usesWholeFiles(scenario, options.files) ? await scopeChunks(scenario, true) : await scopeChunks(scenario)
    const labels = chunks.map(c => c.label)
    for (const [i, { scopes }] of chunks.entries()) {
        const chunk = { index: i, labels }
        const dir = path.join(workDir, `chunk_${i}`)
        await mkdir(dir, { recursive: true })
        const plan = detailPlan(scenario, scopes)
        const sources = options.files
            ? await uploadedSources(scenario, scopes, options.files, dir)
            : await FetchScenarioSources(plan, dir, { maxBytes: config.max_upload_bytes, signal: options.signal, progress: p => options.progress("downloading", p, chunk), denyHosts: config.url.deny_hosts })
        const copyFile = path.join(workDir, `rows_${i}.copy`)
        const read: ChildReadResult = await RunReadInChild({
            plan, sources, workDir: dir, copyFile, maxExtractBytes: config.max_upload_bytes, userUid: null, memoryLimit: config.memory_limit,
        }, options.signal, p => options.progress("reading", p, chunk), config.read_timeout_ms)
        // Fetched and extracted files are removed once read (only the COPY file is kept).
        await rm(dir, { recursive: true, force: true })
        if (!read.geometry || read.codeJoin || read.geocode) { throw new RegionMasterDetailError("invalid_source", `${scenario.id}: the source has no native geometry`) }
        if (!read.geometry.srid) { throw new RegionMasterDetailError("invalid_source", `${scenario.id}: unknown srid`) }
        const codeIndex = codeColumn ? read.columns.findIndex(c => c.name === codeColumn) : -1
        if (codeColumn && codeIndex < 0) { throw new RegionMasterDetailError("invalid_source", `${scenario.id}: column "${codeColumn}" not found`) }
        // The columns of the COPY file are kz_uid, the data columns and the geometry (plain in WriteCopyFile of read.ts).
        out.push({ copyFile, columns: read.columns.length, names: read.columns.map(c => c.name), codeIndex, srid: read.geometry.srid })
    }
    return out
}

const COPY_TABLE = "pg_temp.kz_detail_copy"
const STAGE_TABLE = "pg_temp.kz_detail_stage"
const CODES_TABLE = "pg_temp.kz_detail_codes"
const PIECES_TABLE = "pg_temp.kz_detail_pieces"
const BUILT_TABLE = "pg_temp.kz_detail_built"

/** Loads what was read into a temp table and makes one shape per code (transformed to 4326; invalid shapes go through ST_MakeValid; polygons only). */
const stageChunks = async (client: pgClient, chunks: ReadChunk[], fn: (name: string) => string, signal: AbortSignal) => {
    await Query({ text: `CREATE TEMP TABLE ${STAGE_TABLE.slice("pg_temp.".length)} (code text, geom bytea, srid int) ON COMMIT DROP` }, client)
    for (const c of chunks) {
        const cols = ["kz_uid", ...Array.from({ length: c.columns }, (_v, i) => `c${i}`), "g"]
        await Query({ text: `CREATE TEMP TABLE ${COPY_TABLE.slice("pg_temp.".length)} (${cols.map(n => `${n} text`).join(", ")}) ON COMMIT DROP` }, client)
        await pipeline(createReadStream(c.copyFile), client.query(copyFrom(`COPY ${COPY_TABLE} (${cols.join(", ")}) FROM STDIN`)), { signal })
        await Query({
            text: `INSERT INTO ${STAGE_TABLE} (code, geom, srid)
                SELECT NULLIF(pg_catalog.btrim(c${c.codeIndex}), ''), pg_catalog.decode(g, 'hex'), $1::int FROM ${COPY_TABLE} WHERE g IS NOT NULL`,
            values: [c.srid],
        }, client)
        await Query({ text: `DROP TABLE ${COPY_TABLE}` }, client)
        await rm(c.copyFile, { force: true })
    }
    // Rows with the same code (scenarios that do not dissolve per-island features) become one. A code with a single row is not unioned (avoids a unary union of a large shape).
    const geom = `${fn("ST_Transform")}(${fn("ST_SetSRID")}(${fn("ST_GeomFromWKB")}(geom), srid), 4326)`
    await Query({
        text: `CREATE TEMP TABLE ${CODES_TABLE.slice("pg_temp.".length)} ON COMMIT DROP AS
            SELECT code, ${fn("ST_Multi")}(${fn("ST_CollectionExtract")}(CASE WHEN ${fn("ST_IsValid")}(g) THEN g ELSE ${fn("ST_MakeValid")}(g) END, 3)) AS geom
            FROM (
                SELECT code, CASE WHEN pg_catalog.count(*) = 1 THEN (pg_catalog.array_agg(g))[1] ELSE ${fn("ST_Union")}(g) END AS g
                FROM (SELECT code, ${geom} AS g FROM ${STAGE_TABLE} WHERE code IS NOT NULL) AS s
                GROUP BY code
            ) AS u`,
    }, client)
    await Query({ text: `CREATE INDEX ON ${CODES_TABLE} (code)` }, client)
    // Index for subtracting the overlapping source boundaries from the nodes filled with master shapes.
    await Query({ text: `CREATE INDEX ON ${CODES_TABLE} USING gist (geom)` }, client)
    await Query({ text: `DROP TABLE ${STAGE_TABLE}` }, client)
}

/**
 * One shape per row of a level: walk down from the row along parent_code. A node whose code exists in the source boundary uses that
 * shape; a node whose subtree has no source boundary at all takes the master's shape and is unioned (state = counties, designated city =
 * wards; if only some counties of a state lack a source boundary, those counties are filled with the master's shape).
 * If the row itself is in the source boundary, nothing below it is walked. If nothing in the subtree exists, the row's master shape is
 * used (filled); if only part exists it is recorded as partial.
 * A node filled with the master's shape only uses what remains after removing the overlapping source boundaries (any code), so a coarse
 * master shape does not overlap a neighboring source boundary and draw double lines. If a code that disappeared was absorbed by a
 * neighbor, nothing remains and the row is not created.
 * Master rows are those valid at any of days (for the same code, the version whose validity ends latest). The walk goes down at most
 * as many levels as the master has and never into the same level. Nodes without a shape are not used.
 * Rows with two or more shapes (state = union of counties) are unioned row by row so progress can be reported (a row with one shape is done in one statement).
 */
const buildGroup = async (
    client: pgClient, g: RegionMasterDetailGroup, fn: (name: string) => string, signal: AbortSignal, progress: (step: { done: number, total: number }) => void,
): Promise<{ rows: number, filled: string[], partial: string[] }> => {
    const depth = MasterOf(g.master)?.levels.length ?? 1
    await Query({
        text: `CREATE TEMP TABLE ${PIECES_TABLE.slice("pg_temp.".length)} ON COMMIT DROP AS
            WITH RECURSIVE m AS (
                SELECT DISTINCT ON (level, code) level, code, parent_code, geom
                FROM $T{region_masters}
                WHERE master_id = $1 AND EXISTS (SELECT 1 FROM pg_catalog.unnest($2::date[]) AS d(day) WHERE valid_from <= d.day AND d.day < valid_to)
                ORDER BY level, code, valid_to DESC
            ), marked AS (
                -- Nodes with an original boundary in their subtree (nodes with an original boundary and their ancestors)
                SELECT m.code, m.parent_code, 0 AS depth FROM m JOIN ${CODES_TABLE} AS d ON d.code = m.code
                UNION ALL
                SELECT p.code, p.parent_code, k.depth + 1 FROM marked AS k JOIN m AS p ON p.code = k.parent_code WHERE k.depth < $4
            ), walk AS (
                SELECT code AS root, code, geom, 0 AS depth FROM m WHERE level = $3
                UNION ALL
                SELECT w.root, c.code, c.geom, w.depth + 1 FROM walk AS w JOIN m AS c ON c.parent_code = w.code AND c.level <> $3
                WHERE w.depth < $4 AND NOT EXISTS (SELECT 1 FROM ${CODES_TABLE} AS x WHERE x.code = w.code) AND EXISTS (SELECT 1 FROM marked AS k WHERE k.code = w.code)
            ), pieces AS (
                SELECT w.root, CASE WHEN d.code IS NOT NULL THEN d.geom ELSE COALESCE(
                        (SELECT ${fn("ST_Difference")}(w.geom, ${fn("ST_Union")}(x.geom)) FROM ${CODES_TABLE} AS x WHERE ${fn("ST_Intersects")}(x.geom, w.geom)), w.geom)
                    END AS geom, d.code IS NULL AS from_master
                FROM walk AS w LEFT JOIN ${CODES_TABLE} AS d ON d.code = w.code
                WHERE (d.code IS NOT NULL OR NOT EXISTS (SELECT 1 FROM marked AS k WHERE k.code = w.code)) AND COALESCE(d.geom, w.geom) IS NOT NULL
            )
            SELECT root, geom, from_master FROM pieces WHERE NOT ${fn("ST_IsEmpty")}(geom)`,
        values: [g.master, g.days, g.level, depth],
    }, client)
    await Query({ text: `CREATE INDEX ON ${PIECES_TABLE} (root)` }, client)
    const merged = (union: boolean) => `SELECT root AS code, ${fn("ST_Multi")}(${fn("ST_CollectionExtract")}(${union ? `${fn("ST_Union")}(geom)` : "(pg_catalog.array_agg(geom))[1]"}, 3)) AS geom,
        pg_catalog.bool_and(from_master) AS filled, pg_catalog.bool_or(from_master) AS partial FROM ${PIECES_TABLE}`
    await Query({ text: `CREATE TEMP TABLE ${BUILT_TABLE.slice("pg_temp.".length)} ON COMMIT DROP AS ${merged(false)} GROUP BY root HAVING pg_catalog.count(*) = 1` }, client)
    const roots = (await Rows<{ root: string }>(`SELECT root FROM ${PIECES_TABLE} GROUP BY root HAVING pg_catalog.count(*) > 1 ORDER BY root`, [], client) ?? []).map(r => r.root)
    for (const [i, root] of roots.entries()) {
        signal.throwIfAborted()
        progress({ done: i, total: roots.length })
        await Query({ text: `INSERT INTO ${BUILT_TABLE} ${merged(true)} WHERE root = $1 GROUP BY root`, values: [root] }, client)
    }
    if (roots.length) { progress({ done: roots.length, total: roots.length }) }
    await Query({ text: `DROP TABLE ${PIECES_TABLE}` }, client)
    await Query({ text: `DELETE FROM ${BUILT_TABLE} WHERE ${fn("ST_IsEmpty")}(geom)` }, client)
    const stats = (await Rows<{ rows: number, filled: string[] | null, partial: string[] | null }>(
        `SELECT pg_catalog.count(*)::int AS rows, pg_catalog.array_agg(code ORDER BY code) FILTER (WHERE filled) AS filled,
            pg_catalog.array_agg(code ORDER BY code) FILTER (WHERE partial AND NOT filled) AS partial FROM ${BUILT_TABLE}`, [], client))?.[0]
    return { rows: stats?.rows ?? 0, filled: stats?.filled ?? [], partial: stats?.partial ?? [] }
}

const INSERT_DETAIL = (select: string) => `INSERT INTO $T{region_master_details} (master_id, level, source, code, zoom, geom)
    SELECT $1, $2, $3, code, $4::smallint, geom FROM (${select}) AS s`

/**
 * z14 keeps the original shape; z11-13 are simplified. ST_CoverageSimplify (PostGIS 3.4 with GEOS 3.12 or later) simplifies the whole
 * level as one coverage while keeping shared borders with neighbors. If it is unavailable or fails because the shapes do not form a
 * coverage, ST_SimplifyPreserveTopology is used per shape instead.
 */
const insertZooms = async (
    client: pgClient, g: RegionMasterDetailGroup, fn: (name: string) => string, coverage: boolean, progress: (step: { done: number, total: number }) => void,
): Promise<SimplifyMethod> => {
    const values = (zoom: number) => [g.master, g.level, g.scenario, zoom]
    await Query({ text: INSERT_DETAIL(`SELECT code, geom FROM ${BUILT_TABLE}`), values: values(GENERATED_MAX_ZOOM) }, client)
    const zooms = _.range(GENERATED_DETAIL_MINZOOM, GENERATED_MAX_ZOOM)
    const simplified = (expr: string) => `SELECT code, ${fn("ST_Multi")}(${fn("ST_CollectionExtract")}(${expr}, 3)) AS geom FROM ${BUILT_TABLE}`
    const nonEmpty = (select: string) => `SELECT * FROM (${select}) AS x WHERE NOT ${fn("ST_IsEmpty")}(geom)`
    if (coverage) {
        await Query({ text: "SAVEPOINT kz_detail_coverage" }, client)
        try {
            for (const z of zooms) {
                progress({ done: z - GENERATED_DETAIL_MINZOOM, total: zooms.length })
                await Query({ text: INSERT_DETAIL(nonEmpty(simplified(`${fn("ST_CoverageSimplify")}(geom, ${DetailSimplifyTolerance(z)}::float8) OVER ()`))), values: values(z) }, client)
            }
            await Query({ text: "RELEASE SAVEPOINT kz_detail_coverage" }, client)
            return "coverage"
        } catch (e) {
            console.warn("[REGION_MASTER_DETAILS]", `${g.master}/${g.level}: ST_CoverageSimplify failed, simplifying each shape`, (e as Error)?.message ?? e)
            await Query({ text: "ROLLBACK TO SAVEPOINT kz_detail_coverage" }, client)
        }
    }
    for (const z of zooms) {
        progress({ done: z - GENERATED_DETAIL_MINZOOM, total: zooms.length })
        await Query({ text: INSERT_DETAIL(nonEmpty(simplified(`${fn("ST_SimplifyPreserveTopology")}(geom, ${DetailSimplifyTolerance(z)}::float8)`))), values: values(z) }, client)
    }
    return "each"
}

const VERSIONS_SQL = "SELECT master_id, level, source, scenario_version, master_sha256, as_of::text[] AS as_of, elapsed_ms FROM $T{region_master_detail_versions}"

interface VersionRow { master_id: string, level: string, source: string, scenario_version: string, master_sha256: string, as_of: string[], elapsed_ms: number }

const UPSERT_VERSION_SQL = `INSERT INTO $T{region_master_detail_versions} (master_id, level, source, scenario_version, master_sha256, as_of, row_count, filled_codes, partial_codes, simplify, elapsed_ms)
    VALUES ($1, $2, $3, $4, $5, $6::date[], $7, $8::text[], $9::text[], $10, $11)
    ON CONFLICT (master_id, level, source) DO UPDATE SET scenario_version = EXCLUDED.scenario_version, master_sha256 = EXCLUDED.master_sha256,
        as_of = EXCLUDED.as_of, row_count = EXCLUDED.row_count, filled_codes = EXCLUDED.filled_codes, partial_codes = EXCLUDED.partial_codes, simplify = EXCLUDED.simplify,
        elapsed_ms = EXCLUDED.elapsed_ms, loaded_at = pg_catalog.clock_timestamp()`

/**
 * Whether the master rows chosen differ between the time of the fetch and now: true if any row is valid at only one of the two times
 * (a merger or split took effect in between). Looks at all levels (changes in the levels walked down to are also picked up; a change in
 * an unused level also makes it stale, which is accepted).
 */
const DAYS_CHANGED_SQL = `SELECT EXISTS (
    SELECT 1 FROM $T{region_masters}
    WHERE master_id = $1
        AND EXISTS (SELECT 1 FROM pg_catalog.unnest($2::date[]) AS d(day) WHERE valid_from <= d.day AND d.day < valid_to)
            IS DISTINCT FROM EXISTS (SELECT 1 FROM pg_catalog.unnest($3::date[]) AS d(day) WHERE valid_from <= d.day AND d.day < valid_to)
) AS changed`

/** Whether the rows chosen for the master differ between the dates in from and to (also used by generated_basemaps.ts to decide staleness of built basemaps). */
export const MasterDaysChanged = async (master: string, from: string[], to: string[]): Promise<boolean> =>
    !!(await Rows<{ changed: boolean }>(DAYS_CHANGED_SQL, [master, from, to]))?.[0]?.changed

/** Initial estimate: seconds per MB of the scenario's approxBytes. Measured by building two sets (state and county) from the US counties (83 MB) in 369 seconds. Fetching time is not included. */
const DETAIL_SECONDS_PER_MB = 4.5

const groupKey = (master: string, level: string, source: string) => `${master}/${level}/${source}`

interface Prepared {
    groups: RegionMasterDetailGroup[]
    /** sha256 per master. */
    masters: Map<string, string>
    scenarios: Map<string, DetailScenario>
    statuses: RegionMasterDetailStatus[]
    versions: Map<string, VersionRow>
}

/** The sets, master versions and scenarios, and the current state of each set. master_not_loaded if some master is not copied yet; scenario_not_found if a scenario cannot be fetched. */
const prepare = async (): Promise<Prepared> => {
    const groups = RegionMasterDetailGroups()
    const masters = new Map<string, string>()
    for (const id of new Set(groups.map(g => g.master))) {
        // A copy with 0 rows (an empty data file) also counts as not copied (same as masterScopeValues of the scope list).
        const v = (await Rows<{ sha256: string, row_count: number }>("SELECT sha256, row_count FROM $T{region_master_versions} WHERE master_id = $1", [id]))?.[0]
        if (!v?.row_count) { throw new RegionMasterDetailError("master_not_loaded", id) }
        masters.set(id, v.sha256)
    }
    const scenarios = new Map<string, DetailScenario>()
    for (const id of new Set(groups.map(g => g.scenario))) {
        const p = ScenarioOf(id)
        if (!p || !CanAcquireScenario(p)) { throw new RegionMasterDetailError("scenario_not_found", id) }
        scenarios.set(id, p as DetailScenario)
    }
    const versions = new Map((await Rows<VersionRow>(VERSIONS_SQL) ?? []).map(r => [groupKey(r.master_id, r.level, r.source), r]))
    const statuses: RegionMasterDetailStatus[] = []
    for (const g of groups) {
        const v = versions.get(groupKey(g.master, g.level, g.scenario))
        if (!v) {
            statuses.push({ ...g, state: "missing", reasons: [] })
            continue
        }
        const reasons: RegionMasterDetailStatus["reasons"] = []
        if (v.scenario_version !== scenarios.get(g.scenario)!.version) { reasons.push("scenario") }
        if (v.master_sha256 !== masters.get(g.master)) { reasons.push("master") }
        // Even with the same versions, it is stale if the selected rows changed because "today" changed (not checked when the dates are the same).
        if (!reasons.length && !_.isEqual([...v.as_of].sort(), [...g.days].sort())
            && await MasterDaysChanged(g.master, v.as_of, g.days)) {
            reasons.push("days")
        }
        statuses.push({ ...g, state: reasons.length ? "stale" : "current", reasons })
    }
    return { groups, masters, scenarios, statuses, versions }
}

/** Current state per set (the admin settings screen and the stale marker; an admin presses the button to rebuild). */
export const RegionMasterDetailStatuses = async (): Promise<RegionMasterDetailStatus[]> => (await prepare()).statuses

/**
 * Estimated time to refetch (shown before pressing the button so the user knows what to expect). Per scenario that would be refetched
 * (all with force): the last duration, or a rough estimate from approxBytes if there is none.
 */
export const RegionMasterDetailEstimates = async (options: { force?: boolean } = {}): Promise<RegionMasterDetailEstimate[]> => {
    const { scenarios, statuses, versions } = await prepare()
    const ids = [...new Set(statuses.filter(s => options.force || s.state !== "current").map(s => s.scenario))]
    return ids.map(id => {
        const previous = _.max(statuses.filter(s => s.scenario === id).map(s => versions.get(groupKey(s.master, s.level, s.scenario))?.elapsed_ms ?? 0))
        return previous
            ? { scenario: id, seconds: Math.ceil(previous / 1000), basis: "previous" as const }
            : { scenario: id, seconds: Math.ceil(scenarios.get(id)!.acquire.approxBytes / 1e6 * DETAIL_SECONDS_PER_MB), basis: "size" as const }
    })
}

/**
 * Memory of the api's environment in bytes (for the warning about whole files): the smaller of the container limit (memory.max in
 * cgroup v2, memory.limit_in_bytes in v1) and the whole machine's memory. The whole machine's memory is used if there is no limit (max, or a huge value) or it cannot be read.
 */
export const ApiMemoryBytes = async (): Promise<number | null> => {
    const total = os.totalmem() || null
    for (const file of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
        const raw = (await readFile(file, "utf8").catch(() => "")).trim()
        const n = /^\d+$/.test(raw) ? Number(raw) : NaN
        if (Number.isFinite(n) && n > 0) { return total ? Math.min(n, total) : n }
    }
    return total
}

/**
 * Files to be handed over for closed networks: per scenario used by the blank basemaps the enabled packs can build, the names of the
 * files that would be fetched and their source URLs (names are the last part of the URL; uploadedSources matches by name).
 * Scopes that need the copy of the master (list.master) are read from the copied master.
 */
export const RegionMasterDetailFiles = async (): Promise<RegionMasterDetailFileSet[]> => {
    const out: RegionMasterDetailFileSet[] = []
    for (const id of new Set(RegionMasterDetailGroups().map(g => g.scenario))) {
        const p = ScenarioOf(id)
        if (!p || !CanAcquireScenario(p)) { continue }
        const scenario = p as DetailScenario
        out.push({
            scenario: id,
            title: scenario.title,
            approx_bytes: scenario.acquire.approxBytes,
            files: downloadNames(scenario, await scopeChunks(scenario)),
            whole: await wholeFiles(scenario),
        })
    }
    return out
}

/**
 * Fetches the source boundaries and stores them. Sets whose current state (RegionMasterDetailStatuses) is current are not refetched (force refetches them). Sets that are no longer used are deleted.
 * files are the files handed over per scenario for closed networks (scenarios without any are fetched automatically).
 * The masters are copied first. If some master is not copied yet, nothing is done and master_not_loaded is thrown.
 */
export const LoadRegionMasterDetails = async (options: {
    force?: boolean
    files?: Record<string, string[]>
    signal: AbortSignal
    progress?: (p: RegionMasterDetailProgress) => void
}): Promise<RegionMasterDetailResult> => {
    await EnsureRegionMasters()
    const { groups, masters, scenarios, statuses } = await prepare()
    const stale = (s: RegionMasterDetailStatus) => options.force || s.state !== "current"
    const result: RegionMasterDetailResult = { loaded: [], unchanged: statuses.filter(s => !stale(s)).map(({ master, level, scenario, days }) => ({ master, level, scenario, days })), removed: [] }
    const todo = _.groupBy(statuses.filter(stale).map(({ master, level, scenario, days }) => ({ master, level, scenario, days })), g => g.scenario)
    const ids = Object.keys(todo)
    const root = path.join(IngestTempRoot(), "region_master_details")
    await mkdir(root, { recursive: true })
    for (const [i, scenarioId] of ids.entries()) {
        const scenario = scenarios.get(scenarioId)!
        const report = (stage: RegionMasterDetailProgress["stage"], extra: Pick<RegionMasterDetailProgress, "import" | "group" | "step" | "chunk"> = {}) =>
            options.progress?.({ scenario: scenarioId, index: i + 1, total: ids.length, stage, ...extra })
        const startedAt = Date.now()
        const workDir = await mkdtemp(path.join(root, "detail-"))
        try {
            const chunks = await fetchAndRead(scenario, workDir, { files: options.files?.[scenarioId], signal: options.signal, progress: (stage, p, chunk) => report(stage, { ...p ? { import: p } : {}, ...chunk ? { chunk } : {} }) })
            options.signal.throwIfAborted()
            report("writing")
            result.loaded.push(...await writeGroups(todo[scenarioId], scenario, chunks, masters, { signal: options.signal, startedAt, report }))
        } finally {
            await rm(workDir, { recursive: true, force: true })
        }
    }
    result.removed = await removeUnused(groups)
    // Refresh statistics. The blank basemap tiles are narrowed by master_id, level, source, zoom (primary key) and the shape's &&, so with stale statistics
    // (few rows counted, or never analyzed) the planner reads every row of a set by primary key and filters with && (expanding large shapes one row at a time:
    // 1.3 s per tile -> a few ms for 36,000 US cousub rows). Automatic ANALYZE does not run after statistics are reset (depending on how the DB restarted), so it is run here after writing.
    if (result.loaded.length || result.removed.length) {
        await Query({ text: "ANALYZE $T{region_master_details}" })
    }
    return result
}

/** Writes the sets of one scenario together (one transaction; old rows are deleted and reinserted). The duration is from the fetch until that set is written (the last set is the whole scenario). */
const writeGroups = async (
    groups: RegionMasterDetailGroup[], scenario: DetailScenario, chunks: ReadChunk[], masters: Map<string, string>,
    options: { signal: AbortSignal, startedAt: number, report: (stage: "merging" | "simplifying", extra: Pick<RegionMasterDetailProgress, "group" | "step">) => void },
): Promise<RegionMasterDetailLoaded[]> => {
    const client = await Client(true)
    try {
        await GuardTransaction(client, "ingest", undefined)
        const lock = AdvisoryLockArgs("region_master_details")
        await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
        const postgis = await PostgisSchema(client)
        if (!postgis) { throw new Error("PostGIS is not installed") }
        const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
        const coverage = !!(await Rows<{ ok: boolean }>(
            "SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS ok", [`${fn("st_coveragesimplify")}(${fn("geometry")}, double precision, boolean)`], client))?.[0]?.ok
        await stageChunks(client, chunks, fn, options.signal)
        const loaded: RegionMasterDetailLoaded[] = []
        for (const g of groups) {
            const group = `${g.master}/${g.level}`
            await Query({ text: "DELETE FROM $T{region_master_details} WHERE master_id = $1 AND level = $2 AND source = $3", values: [g.master, g.level, g.scenario] }, client)
            const { rows, filled, partial } = await buildGroup(client, g, fn, options.signal, step => options.report("merging", { group, step }))
            options.signal.throwIfAborted()
            const simplify = await insertZooms(client, g, fn, coverage, step => options.report("simplifying", { group, step }))
            await Query({ text: `DROP TABLE ${BUILT_TABLE}` }, client)
            await Query({
                text: UPSERT_VERSION_SQL,
                values: [g.master, g.level, g.scenario, scenario.version, masters.get(g.master), g.days, rows, filled, partial, simplify, Date.now() - options.startedAt],
            }, client)
            if (filled.length || partial.length) {
                console.warn("[REGION_MASTER_DETAILS]", `${group}: ${filled.length} rows (and ${partial.length} rows in part) are filled with the master shapes (not in ${g.scenario})`)
            }
            loaded.push({ master: g.master, level: g.level, scenario: g.scenario, scenario_version: scenario.version, row_count: rows, filled_codes: filled, partial_codes: partial, simplify })
        }
        await Query({ text: "COMMIT" }, client)
        console.log("[REGION_MASTER_DETAILS]", `loaded ${scenario.id}: ${loaded.map(l => `${l.master}/${l.level} ${l.row_count}`).join(", ")}`)
        return loaded
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Deletes the rows and records of sets that are no longer used (the pack was removed or the layers changed). */
const removeUnused = async (groups: RegionMasterDetailGroup[]): Promise<string[]> => {
    const keep = new Set(groups.map(g => groupKey(g.master, g.level, g.scenario)))
    const unused = (await Rows<{ master_id: string, level: string, source: string }>(VERSIONS_SQL) ?? []).filter(r => !keep.has(groupKey(r.master_id, r.level, r.source)))
    if (!unused.length) { return [] }
    const client = await Client(true)
    try {
        for (const r of unused) {
            await Query({ text: "DELETE FROM $T{region_master_details} WHERE master_id = $1 AND level = $2 AND source = $3", values: [r.master_id, r.level, r.source] }, client)
            await Query({ text: "DELETE FROM $T{region_master_detail_versions} WHERE master_id = $1 AND level = $2 AND source = $3", values: [r.master_id, r.level, r.source] }, client)
        }
        await Query({ text: "COMMIT" }, client)
    } finally {
        await RollbackAndRelease(client)
    }
    return unused.map(r => groupKey(r.master_id, r.level, r.source))
}
