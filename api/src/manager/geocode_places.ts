import _ from "ansuko"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import pg from "pg"
import { from as copyFrom } from "pg-copy-streams"
import { AdvisoryLockArgs, Client, Query, Rows, RollbackAndRelease, type pgClient } from "kazamap-shared/helpers/db"
import { CanAcquireScenario, ScenarioDownloads } from "kazamap-shared/ingest/scenarios"
import { Geocoders, ScenarioOf } from "kazamap-shared/plugin/registry"
import type { GeocodePlace } from "kazamap-plugin-api"
import type { RegionMasterDetailFileSet } from "kazamap-shared/types/generated_basemap"
import type { ImportProgress } from "kazamap-shared/types/import"
import { GuardTransaction } from "@src/manager/db_guard"
import { IngestTempRoot } from "@src/manager/ingest/store"
import { PostgisSchema } from "@src/manager/pg_type"
import { fetchAndRead, RegionMasterDetailError, scopeChunks, type DetailScenario, type ReadChunk } from "@src/manager/region_master_details"
import { SearchKey } from "@src/manager/region_masters"
import { IsReadingQuery, SearchReadingKey, SearchReadingVersion } from "kazamap-shared/helpers/search_reading"

// Building town blocks and lot numbers for the search box: reads the geocoder searchPlaces declaration of a pack (a scenario id and a function row -> one place)
// by fetching and reading the open-data scenario (FetchScenarioSources, RunReadInChild; same as fetchAndRead of region_master_details.ts),
// and writes into geocode_places in the system schema with its own code (the import WriteImport, imports rows and jobs are not used; they cannot write to the system schema).
// One transaction per scenario: old rows are deleted and reinserted (refetch). Staleness is judged by the scenario version.
// Rows of scenarios no longer used (the pack was removed) are deleted by removeUnused. Building is triggered from the later part of setup and from the admin settings job; this file holds only the body.
//
// SECURITY (SQL):
// - Writes use the api connection (kazamap_app) and touch only two tables in the system schema and temp tables in pg_temp.
// - Values go in as parameters or COPY. Identifiers are only fixed names and the PostGIS schema (escapeIdentifier). Strings returned by a pack function enter only COPY values (escaped).
// - The URLs fetched are only the scenario definition template expanded with the range values (same rules as scenario_fetch.ts).

/** Maximum length of one place (a string returned by a pack function; rows that are too long are not used). */
const PLACE_CODE_MAX = 64
const PLACE_NAME_MAX = 200

export interface GeocodePlaceDeclared {
    /** Id of the declared geocoder. */
    geocoder: string
    scenario: string
}

export interface GeocodePlaceLoaded {
    scenario: string
    scenario_version: string
    row_count: number
}

export interface GeocodePlaceResult {
    loaded: GeocodePlaceLoaded[]
    /** Scenarios whose version was the same and were not refetched. */
    unchanged: string[]
    /** Scenarios no longer used (deleted). */
    removed: string[]
}

/** Progress (shown on screen by the job). import is the detailed progress inside fetch and read. */
export interface GeocodePlaceProgress {
    scenario: string
    /** Which scenario (from 1) and the total number. */
    index: number
    total: number
    stage: "downloading" | "reading" | "writing"
    import?: ImportProgress
    /** For downloading and reading: which fetch (from 0) and the name per fetch (when fetching per range value). */
    chunk?: { index: number, labels: (Record<string, string> | null)[] }
}

/** Current state of a scenario (used by the settings screen and the yellow marker for old versions). */
export interface GeocodePlaceStatus extends GeocodePlaceDeclared {
    state: "missing" | "stale" | "current"
    row_count: number | null
}

export interface GeocodePlaceEstimate {
    scenario: string
    seconds: number
    basis: "previous" | "size"
}

interface Target extends GeocodePlaceDeclared {
    place: (row: Record<string, string | null>) => GeocodePlace | null
    levels: Set<string>
}

/** Sources of town blocks and lot numbers declared by the geocoders of the active regions (the earlier one is used for the same scenario). */
const targets = (): Target[] => _.uniqBy(
    Geocoders().flatMap(g => (g.searchPlaces ?? []).map(p => ({ geocoder: g.id, scenario: p.scenario, place: p.place, levels: new Set(g.levels.map(l => l.id)) }))),
    t => t.scenario,
)

/** Declared sources of town blocks and lot numbers (scenario ids; whether anything can be built and whether to show it on the settings screen). */
export const GeocodePlaceDeclarations = (): GeocodePlaceDeclared[] => targets().map(({ geocoder, scenario }) => ({ geocoder, scenario }))

interface VersionRow { source: string, scenario_version: string, row_count: number, elapsed_ms: number }
const VERSIONS_SQL = "SELECT source, scenario_version, row_count, elapsed_ms FROM $T{geocode_place_versions}"

/**
 * Index version (stored in geocode_place_versions.scenario_version): the scenario version plus the version of the pack that supplies the reading normalization ("2024.1+reading:ja_jp@0.1.0").
 * A change in reading normalization makes a rebuild necessary (stale).
 */
const builtVersionOf = (scenarioVersion: string): string => {
    const reading = SearchReadingVersion()
    return reading ? `${scenarioVersion}+reading:${reading}` : scenarioVersion
}

interface Prepared {
    targets: Target[]
    scenarios: Map<string, DetailScenario>
    statuses: GeocodePlaceStatus[]
    versions: Map<string, VersionRow>
}

/** Declarations, scenarios, and the current state per scenario. scenario_not_found when a scenario cannot be found. */
const prepare = async (): Promise<Prepared> => {
    const list = targets()
    const scenarios = new Map<string, DetailScenario>()
    for (const t of list) {
        const p = ScenarioOf(t.scenario)
        if (!p || !CanAcquireScenario(p)) { throw new RegionMasterDetailError("scenario_not_found", t.scenario) }
        scenarios.set(t.scenario, p as DetailScenario)
    }
    const versions = new Map((await Rows<VersionRow>(VERSIONS_SQL) ?? []).map(r => [r.source, r]))
    const statuses = list.map(t => {
        const v = versions.get(t.scenario)
        return { geocoder: t.geocoder, scenario: t.scenario, state: !v ? "missing" as const : v.scenario_version === builtVersionOf(scenarios.get(t.scenario)!.version) ? "current" as const : "stale" as const, row_count: v?.row_count ?? null }
    })
    return { targets: list, scenarios, statuses, versions }
}

/** Current state per scenario (for the settings screen; a rebuild is pressed by an admin). */
export const GeocodePlaceStatuses = async (): Promise<GeocodePlaceStatus[]> => (await prepare()).statuses

/** First-time estimate: seconds per 1 MB of the scenario approxBytes (fetch time not included. Provisional value: measure on real hardware and fix). */
const PLACE_SECONDS_PER_MB = 2

/** Estimated time for a refetch (shown before pressing): the previous duration, or a rough estimate from approxBytes when there is none. */
export const GeocodePlaceEstimates = async (options: { force?: boolean } = {}): Promise<GeocodePlaceEstimate[]> => {
    const { scenarios, statuses, versions } = await prepare()
    return statuses.filter(s => options.force || s.state !== "current").map(s => {
        const previous = versions.get(s.scenario)?.elapsed_ms ?? 0
        return previous
            ? { scenario: s.scenario, seconds: Math.ceil(previous / 1000), basis: "previous" as const }
            : { scenario: s.scenario, seconds: Math.ceil(scenarios.get(s.scenario)!.acquire.approxBytes / 1e6 * PLACE_SECONDS_PER_MB), basis: "size" as const }
    })
}

/** Scenario definitions (name, size) of the declared scenarios (the list on the settings screen). */
export const GeocodePlaceScenarios = (): Map<string, DetailScenario> => {
    const out = new Map<string, DetailScenario>()
    for (const t of targets()) {
        const p = ScenarioOf(t.scenario)
        if (p && CanAcquireScenario(p)) { out.set(t.scenario, p as DetailScenario) }
    }
    return out
}

/** Files to be supplied for closed networks (per scenario; names stay as the last part of the source URL; same shape as RegionMasterDetailFiles). */
export const GeocodePlaceFiles = async (): Promise<RegionMasterDetailFileSet[]> => {
    const out: RegionMasterDetailFileSet[] = []
    for (const [id, scenario] of GeocodePlaceScenarios()) {
        const downloads = (await scopeChunks(scenario)).flatMap(c => ScenarioDownloads(scenario, c.scopes))
        out.push({
            scenario: id,
            title: scenario.title,
            approx_bytes: scenario.acquire.approxBytes,
            files: _.uniqBy(downloads.map(d => ({ name: path.posix.basename(new URL(d.url).pathname), url: d.url })), f => f.name),
        })
    }
    return out
}

// ------------------------------------------------------------------ read row -> one place

/** Restores a COPY text format value (\N is null; the inverse of copyValue in read.ts). */
const COPY_UNESCAPES: Record<string, string> = { "\\": "\\", t: "\t", n: "\n", r: "\r" }
const fromCopy = (v: string | undefined): string | null => v === undefined || v === "\\N" ? null : v.replace(/\\(.)/g, (_m, c: string) => COPY_UNESCAPES[c] ?? c)
const toCopy = (v: string | null): string => v === null ? "\\N" : v.replace(/[\\\t\n\r]/g, c => c === "\\" ? "\\\\" : c === "\t" ? "\\t" : c === "\n" ? "\\n" : "\\r")

/** Whether a place returned by a pack function is usable (a malformed or too long one is not used). */
const usable = (p: GeocodePlace | null, levels: Set<string>): p is GeocodePlace =>
    !!p && levels.has(p.level) && typeof p.code === "string" && p.code !== "" && p.code.length <= PLACE_CODE_MAX
    && typeof p.name === "string" && p.name !== "" && p.name.length <= PLACE_NAME_MAX
    && (p.nameLocal === undefined || (typeof p.nameLocal === "string" && p.nameLocal.length <= PLACE_NAME_MAX))
    && (p.kana === undefined || (typeof p.kana === "string" && p.kana.length <= PLACE_NAME_MAX))
    && (p.kanaLocal === undefined || (typeof p.kanaLocal === "string" && p.kanaLocal.length <= PLACE_NAME_MAX))
    && (p.parentCode === undefined || (typeof p.parentCode === "string" && p.parentCode.length <= PLACE_CODE_MAX))

/** Builds one search place from a row of the read COPY file, as a COPY row of the temp table (level, code, parent_code, name, name_local, key, own_key, kana_key, own_kana_key, g, srid). */
async function* placeLines(chunks: ReadChunk[], target: Target, signal: AbortSignal): AsyncGenerator<string> {
    for (const c of chunks) {
        const lines = createInterface({ input: createReadStream(c.copyFile), crlfDelay: Infinity })
        for await (const line of lines) {
            signal.throwIfAborted()
            // Columns are kz_uid, data columns, geometry (plain of WriteCopyFile in read.ts)
            const cols = line.split("\t")
            const g = fromCopy(cols[1 + c.columns])
            if (!g) { continue }
            const row: Record<string, string | null> = {}
            c.names.forEach((n, i) => { row[n] = fromCopy(cols[1 + i]) })
            const p = target.place(row)
            if (!usable(p, target.levels)) { continue }
            yield [p.level, p.code, p.parentCode ?? null, p.name, p.nameLocal ?? null, SearchKey(p.name), SearchKey(p.nameLocal ?? p.name), SearchReadingKey(p.kana ?? ""), SearchReadingKey(p.kanaLocal ?? ""), g, String(c.srid)].map(toCopy).join("\t") + "\n"
        }
        await rm(c.copyFile, { force: true })
    }
}

const COPY_TABLE = "pg_temp.kz_place_copy"

/** Writes one scenario (one transaction; old rows are deleted and reinserted). The duration runs from fetching to the end of writing. */
const writeScenario = async (target: Target, scenario: DetailScenario, chunks: ReadChunk[], options: { signal: AbortSignal, startedAt: number }): Promise<GeocodePlaceLoaded> => {
    const client = await Client(true)
    try {
        await GuardTransaction(client, "ingest", undefined)
        const lock = AdvisoryLockArgs("geocode_places")
        await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
        const postgis = await PostgisSchema(client)
        if (!postgis) { throw new Error("PostGIS is not installed") }
        const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
        const cols = ["level", "code", "parent_code", "name", "name_local", "key", "own_key", "kana_key", "own_kana_key", "g", "srid"]
        await Query({ text: `CREATE TEMP TABLE ${COPY_TABLE.slice("pg_temp.".length)} (${cols.map(n => `${n} text`).join(", ")}) ON COMMIT DROP` }, client)
        await pipeline(Readable.from(placeLines(chunks, target, options.signal)), client.query(copyFrom(`COPY ${COPY_TABLE} (${cols.join(", ")}) FROM STDIN`)), { signal: options.signal })
        await Query({ text: "DELETE FROM $T{geocode_places} WHERE source = $1", values: [scenario.id] }, client)
        // One row per code. Points only (converted to 4326; rows with no coordinates or broken ones are not used)
        const point = `${fn("ST_Transform")}(${fn("ST_SetSRID")}(${fn("ST_GeomFromWKB")}(pg_catalog.decode(g, 'hex')), srid::int), 4326)`
        const inserted = (await Rows<{ n: number }>(
            `WITH ins AS (
                INSERT INTO $T{geocode_places} (source, level, code, parent_code, name, name_local, key, own_key, kana_key, own_kana_key, geom)
                SELECT $1, level, code, parent_code, name, name_local, key, own_key, kana_key, own_kana_key, geom FROM (
                    SELECT DISTINCT ON (level, code) level, code, parent_code, name, name_local, key, own_key, kana_key, own_kana_key, ${point} AS geom
                    FROM ${COPY_TABLE} ORDER BY level, code
                ) AS s WHERE ${fn("GeometryType")}(geom) = 'POINT' AND NOT ${fn("ST_IsEmpty")}(geom)
                RETURNING 1
            ) SELECT pg_catalog.count(*)::int AS n FROM ins`, [scenario.id], client))?.[0]?.n ?? 0
        await Query({ text: `DROP TABLE ${COPY_TABLE}` }, client)
        await Query({
            text: `INSERT INTO $T{geocode_place_versions} (source, scenario_version, row_count, elapsed_ms) VALUES ($1, $2, $3, $4)
                ON CONFLICT (source) DO UPDATE SET scenario_version = EXCLUDED.scenario_version, row_count = EXCLUDED.row_count, elapsed_ms = EXCLUDED.elapsed_ms, loaded_at = pg_catalog.clock_timestamp()`,
            values: [scenario.id, builtVersionOf(scenario.version), inserted, Date.now() - options.startedAt],
        }, client)
        await Query({ text: "COMMIT" }, client)
        console.log("[GEOCODE_PLACES]", `loaded ${scenario.id}: ${inserted}`)
        return { scenario: scenario.id, scenario_version: scenario.version, row_count: inserted }
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Deletes the rows and records of scenarios no longer used (the pack was removed). */
const removeUnused = async (keep: string[]): Promise<string[]> => {
    const unused = (await Rows<VersionRow>(VERSIONS_SQL) ?? []).map(r => r.source).filter(s => !keep.includes(s))
    if (!unused.length) { return [] }
    const client = await Client(true)
    try {
        for (const source of unused) {
            await Query({ text: "DELETE FROM $T{geocode_places} WHERE source = $1", values: [source] }, client)
            await Query({ text: "DELETE FROM $T{geocode_place_versions} WHERE source = $1", values: [source] }, client)
        }
        await Query({ text: "COMMIT" }, client)
    } finally {
        await RollbackAndRelease(client)
    }
    return unused
}

/**
 * Fetches and inserts town blocks and lot numbers. A scenario whose current state (GeocodePlaceStatuses) is current is not refetched (force refetches it). Scenarios no longer used are deleted.
 * files: files supplied per scenario for closed networks (scenarios without them are fetched automatically; names stay as at the source).
 */
export const LoadGeocodePlaces = async (options: {
    force?: boolean
    files?: Record<string, string[]>
    signal: AbortSignal
    progress?: (p: GeocodePlaceProgress) => void
}): Promise<GeocodePlaceResult> => {
    const { targets: list, scenarios, statuses } = await prepare()
    const stale = (scenario: string) => options.force || statuses.find(s => s.scenario === scenario)?.state !== "current"
    const todo = list.filter(t => stale(t.scenario))
    const result: GeocodePlaceResult = { loaded: [], unchanged: list.filter(t => !stale(t.scenario)).map(t => t.scenario), removed: [] }
    const root = path.join(IngestTempRoot(), "geocode_places")
    await mkdir(root, { recursive: true })
    for (const [i, target] of todo.entries()) {
        const scenario = scenarios.get(target.scenario)!
        const report = (stage: GeocodePlaceProgress["stage"], p?: ImportProgress, chunk?: GeocodePlaceProgress["chunk"]) =>
            options.progress?.({ scenario: scenario.id, index: i + 1, total: todo.length, stage, ...p ? { import: p } : {}, ...chunk ? { chunk } : {} })
        const startedAt = Date.now()
        const workDir = await mkdtemp(path.join(root, "places-"))
        try {
            const chunks = await fetchAndRead(scenario, workDir, { files: options.files?.[scenario.id], codeColumn: false, signal: options.signal, progress: report })
            options.signal.throwIfAborted()
            report("writing")
            result.loaded.push(await writeScenario(target, scenario, chunks, { signal: options.signal, startedAt }))
        } finally {
            await rm(workDir, { recursive: true, force: true })
        }
    }
    result.removed = await removeUnused(list.map(t => t.scenario))
    return result
}

export interface BuiltPlace {
    /** Id of the declared geocoder (to look up the display name of a stage). */
    geocoder: string
    level: string
    code: string
    name: string
    lng: number
    lat: number
}

// In-memory index of town block names. Substring match (LIKE '%...%') cannot use an index and took 0.5-1 s of SQL at 190k rows (measured on dev).
// Town blocks change only at build time, so the search names of all rows are held in api memory (tens of MB at 190k rows; read once at first, then a few ms).
// Rebuilding is detected from loaded_at of geocode_place_versions (changes each time a scenario is built). No column or index is added to the DB.
interface PlaceRow { source: string, level: string, code: string, parent: string | null, own: string, name: string, key: string, ownKey: string, kanaKey: string, ownKanaKey: string, x: number, y: number }
let placeIndex: { stamp: string, rows: PlaceRow[] } | null = null

const placeRows = async (scenarios: string[], client: pgClient): Promise<PlaceRow[] | null> => {
    const stamp = ((await Rows<{ source: string, at: string }>(
        "SELECT source, loaded_at::text AS at FROM $T{geocode_place_versions} WHERE source = ANY($1::text[]) ORDER BY source", [scenarios], client)) ?? []).map(r => `${r.source}@${r.at}`).join("|")
    if (placeIndex && placeIndex.stamp === stamp) { return placeIndex.rows }
    const postgis = await PostgisSchema(client)
    if (!postgis) { return null }
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const rows = (await Rows<{ source: string, level: string, code: string, parent: string | null, own: string, name: string, key: string, own_key: string, kana_key: string, own_kana_key: string, x: number, y: number }>(
        `SELECT p.source, p.level, p.code, p.parent_code AS parent, COALESCE(p.name_local, p.name) AS own, p.name, p.key, p.own_key, p.kana_key, p.own_kana_key, ${fn("ST_X")}(p.geom) AS x, ${fn("ST_Y")}(p.geom) AS y
         FROM $T{geocode_places} AS p WHERE p.source = ANY($1::text[])`, [scenarios], client)) ?? []
    const built = rows.map(r => ({ source: r.source, level: r.level, code: r.code, parent: r.parent, own: r.own, name: r.name, key: r.key, ownKey: r.own_key, kanaKey: r.kana_key, ownKanaKey: r.own_kana_key, x: Number(r.x), y: Number(r.y) }))
    placeIndex = { stamp, rows: built }
    return built
}

/**
 * Looks up built town blocks and lot numbers by name (the search order is address -> built town blocks -> master). Empty when nothing is built (the table is empty).
 * Only rows of scenarios whose declaration is still active. With 3 or more characters of input, a match is a substring of the full name; with 1-2 characters, only a prefix of the own name or the full name
 * (same rule as SearchMasterPlaces). Order: full name matches, own name matches, prefix, substring; ties by shorter name, then code.
 * It reads the in-memory index (placeIndex; SQL substring match reads every row and is slow). The read uses the api connection, and the input is never passed to SQL.
 * SECURITY (SQL): only the SELECT that builds the index is SQL. The scenario is a parameter and the only identifier is the PostGIS schema.
 */
export const SearchBuiltPlaces = async (raw: string, limit: number): Promise<BuiltPlace[]> => {
    const needle = SearchKey(raw)
    const list = targets()
    if (!needle || list.length === 0) { return [] }
    const client = await Client(true)
    let all: PlaceRow[] | null
    try {
        all = await placeRows(list.map(t => t.scenario), client)
    } finally {
        await RollbackAndRelease(client)
    }
    if (!all) { return [] }
    const contains = [...needle].length >= 3
    // Readings: when the input is readings only (kana) and 2 or more characters, also look up by reading prefix (candidates appear while typing; no substring match).
    // Only rows not matched by name get a rank behind name matches (10 and up)
    const kana = IsReadingQuery(raw) && [...SearchReadingKey(raw)].length >= 2 ? SearchReadingKey(raw) : null
    const hits: { r: PlaceRow, rank: number }[] = []
    for (const r of all) {
        const ownStart = r.ownKey.startsWith(needle)
        const keyStart = r.key.startsWith(needle)
        if (ownStart || keyStart || (contains && r.key.includes(needle))) {
            hits.push({ r, rank: r.key === needle ? 0 : r.ownKey === needle ? 1 : ownStart ? 2 : keyStart ? 3 : 4 })
        } else if (kana && (r.ownKanaKey.startsWith(kana) || r.kanaKey.startsWith(kana))) {
            hits.push({ r, rank: r.kanaKey === kana ? 10 : r.ownKanaKey === kana ? 11 : r.ownKanaKey.startsWith(kana) ? 12 : 13 })
        }
    }
    hits.sort((a, b) => a.rank - b.rank || a.r.name.length - b.r.name.length || (a.r.code < b.r.code ? -1 : a.r.code > b.r.code ? 1 : 0))
    const rows = hits.slice(0, limit).map(h => ({ source: h.r.source, level: h.r.level, code: h.r.code, name: h.r.name, x: h.r.x, y: h.r.y }))
    const geocoderOf = new Map(list.map(t => [t.scenario, t.geocoder]))
    return rows.map(r => ({ geocoder: geocoderOf.get(r.source) ?? "", level: r.level, code: r.code, name: r.name, lng: r.x, lat: r.y }))
}

// ------------------------------------------------------------------ tree (browsing from the upper levels down): town blocks under master rows

/** One row of the tree (a town block. label is its own name; full is the whole name readable as an address). */
export interface BuiltPlaceNode extends BuiltPlace {
    own: string
}

/** Town blocks per leading n characters of the parent code (for jp, the parent of a town block is a 6-digit municipality code while master municipalities and wards are 5 digits, so the prefixes match). */
const byParentPrefix = new WeakMap<PlaceRow[], Map<number, Map<string, PlaceRow[]>>>()
const prefixMap = (rows: PlaceRow[], len: number): Map<string, PlaceRow[]> => {
    let all = byParentPrefix.get(rows)
    if (!all) { all = new Map(); byParentPrefix.set(rows, all) }
    let m = all.get(len)
    if (!m) {
        m = new Map()
        for (const r of rows) {
            if (!r.parent) { continue }
            const k = r.parent.slice(0, len)
            const list = m.get(k)
            if (list) { list.push(r) } else { m.set(k, [r]) }
        }
        all.set(len, m)
    }
    return m
}

/** Whether town blocks exist under a master row (code) and how many if so (0 when not built). */
const builtRows = async (): Promise<{ rows: PlaceRow[], geocoderOf: Map<string, string> } | null> => {
    const list = targets()
    if (list.length === 0) { return null }
    const client = await Client(true)
    try {
        const rows = await placeRows(list.map(t => t.scenario), client)
        return rows ? { rows, geocoderOf: new Map(list.map(t => [t.scenario, t.geocoder])) } : null
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Function that tells whether a master row has town blocks under it (the "drillable" marker of the tree). Always false when nothing is built. */
export const BuiltPlacesUnderChecker = async (): Promise<(masterCode: string) => boolean> => {
    const b = await builtRows()
    return masterCode => !!b && prefixMap(b.rows, masterCode.length).has(masterCode)
}

/** Town blocks whose parent code starts with masterCode (narrowed by substring of own name or reading prefix when filter is given). Ascending by name, at most limit rows. */
export const BuiltPlaceChildren = async (masterCode: string, filter: string, limit: number): Promise<{ rows: BuiltPlaceNode[], more: boolean }> => {
    const b = await builtRows()
    if (!b) { return { rows: [], more: false } }
    const needle = SearchKey(filter)
    const kana = IsReadingQuery(filter) ? SearchReadingKey(filter) : null
    const hits = (prefixMap(b.rows, masterCode.length).get(masterCode) ?? [])
        .filter(r => !needle || r.ownKey.includes(needle) || (kana !== null && r.ownKanaKey.startsWith(kana)))
        .sort((a, c) => a.code < c.code ? -1 : a.code > c.code ? 1 : 0)
    return {
        rows: hits.slice(0, limit).map(r => ({ geocoder: b.geocoderOf.get(r.source) ?? "", level: r.level, code: r.code, name: r.name, own: r.own, lng: r.x, lat: r.y })),
        more: hits.length > limit,
    }
}
