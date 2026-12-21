import UseApiManager from "@_manager/api"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import type { KazaLayer } from "kazamap-shared/style"
import type { Layer } from "kazamap-shared/types/layers"
import type { QueryCatalog } from "kazamap-shared/types/query_catalog"
import type { QueryColumn, QueryColumnKind, QueryGeometryCell, QueryRunResult, QuerySchemas, QuerySettings, QuerySort, QueryTiles, QueryWriteResult } from "kazamap-shared/types/queries"
import { QUERY_LIMIT_DEFAULT, QUERY_LIMIT_MAX, QUERY_LIMIT_MIN } from "kazamap-shared/types/queries"
import { IsGeometryType, LAYER_SIZES, LINE_TYPES, POINT_TYPES, POLYGON_TYPES } from "kazamap-shared/style"
import type * as maplibregl from "maplibre-gl"
import type { ExpressionSpecification, FilterSpecification } from "maplibre-gl"
import { useCallback, useEffect, useRef, useState } from "react"
import { parsePgTimestamptz } from "../table/edit_buffer"
import { refLabelText } from "../map/label"
import { type HoverChannel, createHoverChannel } from "../table/grid_state"
import {
    FitMapTo, GeometriesBoxes, type HighlightColors, type UserLayer, type UserLayerSpec, kazamapTileUrl, highlightLayers, initialStyle, savedLayerSpecs, toUserLayerSpecs, userLayerId,
} from "../map/utils"
import { HIGHLIGHT_LAYER_PREFIX } from "../layer/default_layers"

// Query tab state, sorting and local storage. Non-component code lives here (for Fast Refresh).

// ---- Sorting (bigint / numeric are not compared as strings) ----

/** Compares numeric / bigint text. NaN is largest, Infinity / -Infinity are outside the numbers (same order as PG) */
export const compareDecimal = (a: string, b: string): number => {
    const rank = (s: string) => s === "NaN" ? 3 : s === "Infinity" ? 2 : s === "-Infinity" ? 0 : 1
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb || ra !== 1) { return ra - rb }
    const split = (s: string) => {
        const neg = s.startsWith("-")
        const [int = "", frac = ""] = s.replace(/^[-+]/, "").split(".")
        const i = int.replace(/^0+/, "")
        const f = frac.replace(/0+$/, "")
        // Treat -0 and 0 as equal
        return { neg: neg && (i !== "" || f !== ""), i, f }
    }
    const x = split(a)
    const y = split(b)
    if (x.neg !== y.neg) { return x.neg ? -1 : 1 }
    const abs = x.i.length !== y.i.length ? x.i.length - y.i.length
        : x.i !== y.i ? (x.i < y.i ? -1 : 1)
            : x.f === y.f ? 0 : x.f.padEnd(y.f.length, "0") < y.f.padEnd(x.f.length, "0") ? -1 : 1
    return x.neg ? -abs : abs
}

/** Compares real / double precision text (Number() reads NaN / Infinity / -Infinity). NaN is largest (same as PG) */
export const compareFloat = (a: string, b: string): number => {
    const x = Number(a)
    const y = Number(b)
    if (Number.isNaN(x) || Number.isNaN(y)) { return Number(Number.isNaN(x)) - Number(Number.isNaN(y)) }
    return x === y ? 0 : x < y ? -1 : 1
}

const compareText = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1

/** timestamptz offsets may differ by row, so values are compared as instants (sub-second microseconds are compared by text digits) */
const compareTimestamptz = (a: string, b: string): number => {
    const x = parsePgTimestamptz(a)
    const y = parsePgTimestamptz(b)
    if (!x || !y) { return compareText(a, b) }
    const d = Math.floor(x.date.getTime() / 1000) - Math.floor(y.date.getTime() / 1000)
    return d !== 0 ? Math.sign(d) : compareText(x.fraction.padEnd(7, "0"), y.fraction.padEnd(7, "0"))
}

/** Sortable kinds (geometry and bytea are not sorted) */
export const SORTABLE_KINDS: QueryColumnKind[] = ["integer", "decimal", "float", "boolean", "json", "timestamptz", "datetime", "other"]

/**
 * Comparison by column kind. NULL is last ascending and first descending (PG's default NULLS LAST / FIRST).
 * TanStack reverses the result for descending, so treating NULL as largest is enough.
 */
export const compareCells = (kind: QueryColumnKind, a: unknown, b: unknown): number => {
    if (a === null || a === undefined || b === null || b === undefined) {
        return Number(a === null || a === undefined) - Number(b === null || b === undefined)
    }
    switch (kind) {
        case "integer": return (a as number) - (b as number)
        case "decimal": return compareDecimal(String(a), String(b))
        case "float": return compareFloat(String(a), String(b))
        case "boolean": return Number(a) - Number(b)
        case "timestamptz": return compareTimestamptz(String(a), String(b))
        case "json": return compareText(JSON.stringify(a), JSON.stringify(b))
        default: return compareText(typeof a === "object" ? JSON.stringify(a) : String(a), typeof b === "object" ? JSON.stringify(b) : String(b))
    }
}

// ---- Map ----

/**
 * Run options. lazy: reads 100 rows at a time (the default loads all at once).
 * sort: server-side sort for lazy (null when loading all, since sorting is client side).
 * searchPath: search_path to run the SQL with (null = connection default).
 */
export interface QueryRun {
    sql: string
    limit: number
    lazy: boolean
    sort: QuerySort | null
    searchPath: string[] | null
}

/**
 * Whether a saved query layer matches this run (SQL and search_path). If the run uses the default (null), search_path is not compared
 * (a layer saved with the default holds the order the default resolved to at that time).
 */
export const IsSameQueryLayer = (layer: Layer | null | undefined, run: QueryRun): layer is Layer =>
    layer?.source.kind === "query" && layer.source.sql === run.sql
    && (run.searchPath === null || _.isEqual(layer.source.search_path, run.searchPath))

/**
 * Query tab result (owned by TableView, used by the grid and map). With saved, the map shows its tiles (all rows);
 * otherwise GeoJSON is built from the result rows.
 */
export interface QueryResultState {
    /** Options that produced this result (the editor SQL may have changed since; saving a layer uses this) */
    ran: QueryRun
    /** For lazy, the loaded pages joined (mergePages) */
    data: QueryRunResult
    /** Changes on every run (the map refits). Unchanged when loading more lazily or sorting */
    runId: number
    /** Saved as a layer (the map draws its tiles with the saved style) */
    saved: Layer | null
    /** Lazy, with more rows to load (used for the map and row count notes) */
    partial: boolean
    /** Result of a write statement. data holds the RETURNING rows (toWriteRunResult). Not kept in the last state (never rerun on reopen) */
    write?: QueryWriteInfo | null
}

// ---- Writes ----

/** Parts of a write result shown in the result area */
export type QueryWriteInfo = Pick<QueryWriteResult, "command" | "row_count" | "rescanned" | "effect">

export const IsWriteResult = (r: unknown): r is QueryWriteResult => (r as QueryWriteResult | null)?.kind === "write"

/** Turns a write response into grid form (values as text, column kind other; no geometry column, so no map or save) */
export const toWriteRunResult = (w: QueryWriteResult): QueryRunResult => ({
    columns: w.columns,
    rows: w.rows,
    truncated: w.truncated,
    truncated_by: w.truncated_by,
    limit: w.limit,
    offset: 0,
    ordered: null,
    elapsed_ms: w.elapsed_ms,
})


const DML_WORDS = ["INSERT", "UPDATE", "DELETE", "MERGE"]
const TRANSACTION_WORDS = ["BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE"]
/** Statements that only change the session (api effect: session). The connection is dropped after COMMIT, so nothing remains and no confirmation is asked */
const SESSION_WORDS = ["SET", "RESET", "DISCARD", "PREPARE", "DEALLOCATE", "LISTEN", "UNLISTEN"]
/** Modifiers before the object kind, as in CREATE OR REPLACE TEMP TABLE */
const KIND_MODIFIERS = ["OR", "REPLACE", "TEMP", "TEMPORARY", "UNLOGGED", "GLOBAL", "LOCAL", "UNIQUE", "MATERIALIZED", "RECURSIVE", "TRUSTED", "PROCEDURAL", "DEFAULT"]

/**
 * Name of a statement likely to take the write path ("INSERT", "CREATE TABLE" and so on), or null for reads.
 * SECURITY (SQL): this only decides whether to show a confirmation; it is not a defense. The api decides (SplitUserSql), and a wrong
 * guess here only skips or adds a confirmation. Words inside comments, strings and quoted names are ignored.
 * SHOW, EXPLAIN without ANALYZE, SET and other session-only statements take the write path in the api, but leave nothing, so no
 * confirmation. If lazy load enters the write path without confirmation, it runs once and loads nothing more (table/query.tsx).
 * When changing: do not move any permission check here.
 */
export const WriteCommandOf = (sql: string): string | null => {
    const stripped = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/g, " ")
    const words: string[] = stripped.toUpperCase().match(/[A-Z_][A-Z0-9_]*/g) ?? []
    const [head] = words
    if (!head) { return null }
    if (["SELECT", "VALUES", "TABLE"].includes(head)) {
        if (words.includes("INTO")) { return "SELECT INTO" }
        return /\bFOR\s+(NO\s+KEY\s+)?(UPDATE|SHARE)\b|\bFOR\s+KEY\s+SHARE\b/.test(words.join(" ")) ? "SELECT FOR UPDATE" : null
    }
    if (head === "WITH") { return words.find(w => DML_WORDS.includes(w)) ?? null }
    if (head === "SHOW" || (head === "EXPLAIN" && !words.includes("ANALYZE"))) { return null }
    // Transaction control is rejected by the api (unsupported_statement), so no confirmation
    if (TRANSACTION_WORDS.includes(head)) { return null }
    if (SESSION_WORDS.includes(head)) { return null }
    if (["CREATE", "DROP", "ALTER"].includes(head)) {
        const kind = words.slice(1).find(w => !KIND_MODIFIERS.includes(w))
        return kind ? `${head} ${kind}` : head
    }
    return head
}

// ---- Lazy load ----

/** Joins loaded pages. Cut at the row limit; truncated means the limit was reached with more rows left (same meaning as loading all) */
export const mergePages = (pages: QueryRunResult[], limit: number): QueryRunResult => {
    const [first] = pages
    const last = pages.at(-1)!
    const rows = pages.flatMap(p => p.rows)
    const truncatedBy = last.truncated_by === "size" ? "size"
        : rows.length >= limit && (rows.length > limit || last.truncated_by === "limit") ? "limit"
            : null
    return {
        ...first,
        rows: rows.slice(0, limit),
        truncated: truncatedBy !== null,
        truncated_by: truncatedBy,
        limit,
        offset: 0,
        elapsed_ms: pages.reduce((n, p) => n + p.elapsed_ms, 0),
    }
}

/** Next offset (rows loaded so far). undefined when the last page has no more, the row limit is reached or the size limit cut it */
export const nextOffset = (pages: QueryRunResult[], limit: number): number | undefined => {
    const loaded = pages.reduce((n, p) => n + p.rows.length, 0)
    return pages.at(-1)?.truncated_by === "limit" && loaded < limit ? loaded : undefined
}

/** Positions of geometry columns (0-based) */
export const geometryColumns = (columns: QueryColumn[]) =>
    columns.flatMap((c, i) => c.kind === "geometry" ? [i] : [])

export interface QueryFeatureCollection {
    type: "FeatureCollection"
    features: { type: "Feature", id: number, properties: { row: number, [QUERY_REF_LABEL_PROPERTY]?: string | null }, geometry: object }[]
}

/** Property holding the reference label text (the result GeoJSON is built on screen, so a fixed name that cannot clash with columns is used) */
export const QUERY_REF_LABEL_PROPERTY = "__kazamap_ref_label"

/**
 * Builds GeoJSON from result rows. properties hold only the row position (popups read the row). Rows that cannot be shown
 * (unknown SRID and so on) are counted. With labelIndex (the label column position), the label text is added too.
 */
export const toFeatureCollection = (rows: unknown[][], geomIndex: number, labelIndex: number | null = null): { fc: QueryFeatureCollection, skipped: number } => {
    let skipped = 0
    const features: QueryFeatureCollection["features"] = []
    rows.forEach((row, i) => {
        const cell = row[geomIndex] as QueryGeometryCell | null
        if (!cell) { return }
        if (!cell.geojson) {
            skipped++
            return
        }
        const properties = labelIndex === null ? { row: i } : { row: i, [QUERY_REF_LABEL_PROPERTY]: refLabelText(row[labelIndex]) }
        features.push({ type: "Feature", id: i, properties, geometry: cell.geojson })
    })
    return { fc: { type: "FeatureCollection", features }, skipped }
}

/** Extent of the GeoJSON (the narrower longitude arc; two boxes across the antimeridian). null without coordinates */
export const bboxOf = (fc: QueryFeatureCollection): LonLatBoxes | null => GeometriesBoxes(fc.features.map(f => f.geometry))

const quote = (s: string) => `"${s.replaceAll('"', '""')}"`

/** Initial SQL of the query tab (the whole table) */
export const tableQuerySql = (schema: string, name: string) => `SELECT *\nFROM ${quote(schema)}.${quote(name)}`

/** Style of the current display ("current display" when saving): the saved layer's style, or the initial style before saving */
export const queryStyle = (saved: Layer | null, color: string): KazaLayer[] =>
    saved?.style?.style.layers ?? initialStyle("any", saved?.color ?? color)

// ---- Result map with all rows (POST /queries/tiles) ----

/**
 * Tiles drawing the result map with all rows (an unsaved, on-the-fly query layer). The grid stops at the row limit, but tile-server
 * draws every row of the SQL on the map.
 * Recreated on every run (per runId): the api bumps cache_buster, so rerunning the same SQL draws current data.
 * Not requested while drawing a saved layer, for write results, or without a geometry column. On failure (no tile-server, no login
 * connection for the role in strict mode and so on) data stays empty and the caller draws the GeoJSON of the loaded rows.
 */
export const useQueryTiles = (result: QueryResultState | null, geomIndex: number | null, enabled = true) => {
    const { PostFirst } = UseApiManager()
    const ran = result?.ran
    return useQuery({
        queryKey: ["query_tiles", result?.runId ?? null, ran?.sql ?? null, ran?.searchPath ?? null, geomIndex],
        queryFn: () => PostFirst<QueryTiles>("queries/tiles", { sql: ran!.sql, geom_column: geomIndex, search_path: ran!.searchPath ?? null })
            .then(r => r ?? null),
        enabled: enabled && !!ran && geomIndex !== null && !result?.saved && !result?.write,
        retry: false,
        staleTime: Infinity,
        refetchOnWindowFocus: false,
    })
}

/** Highlight of features with the hovered cell's value (tile features have no row position, so they are found by value). useQueryCellHighlight replaces the filter */
const CELL_HIGHLIGHT_LAYERS: { name: string, types: string[] }[] = [
    { name: "cell-fill", types: POLYGON_TYPES },
    { name: "cell-outline", types: POLYGON_TYPES },
    { name: "cell-line", types: LINE_TYPES },
    { name: "cell-circle", types: POINT_TYPES },
]
/** A filter that matches nothing (no tile attribute has this name) */
const NO_MATCH: FilterSpecification = ["has", "__kazamap_no_match__"]
const cellFilter = (types: string[], match: FilterSpecification): FilterSpecification => ["all", IsGeometryType(types), match] as FilterSpecification

const cellHighlightLayers = (sourceLayer: string, color: string): UserLayerSpec[] => {
    const sl = { "source-layer": sourceLayer }
    const id = (name: string) => `${HIGHLIGHT_LAYER_PREFIX}${name}`
    const [fill, outline, line, circle] = CELL_HIGHLIGHT_LAYERS
    return [
        { id: id(fill.name), type: "fill", ...sl, filter: cellFilter(fill.types, NO_MATCH), paint: { "fill-color": color, "fill-opacity": 0.35 } },
        { id: id(outline.name), type: "line", ...sl, filter: cellFilter(outline.types, NO_MATCH), paint: { "line-color": color, "line-width": LAYER_SIZES.outline.highlight } },
        { id: id(line.name), type: "line", ...sl, filter: cellFilter(line.types, NO_MATCH), paint: { "line-color": color, "line-width": LAYER_SIZES.line.highlight } },
        {
            id: id(circle.name), type: "circle", ...sl, filter: cellFilter(circle.types, NO_MATCH),
            paint: { "circle-color": color, "circle-radius": LAYER_SIZES.circle.highlight, "circle-stroke-color": "#fff", "circle-stroke-width": 1 },
        },
    ]
}

/** Type OIDs that ST_AsMVT stores as numbers or booleans (others are PG text strings; same split as tile-server's tile.ts) */
const OID = { bool: 16, int8: 20, int2: 21, int4: 23, float4: 700, float8: 701 }

/**
 * Grid cell value -> filter for features with that value (tile attribute prop). Values that cannot be compared (NULL, geometry,
 * bytea, arrays and so on) give null (no highlight).
 * - Booleans as is. Integers (smallint / integer arrive as numbers, bigint as strings): compared as text.
 * - Floats (arrive as strings): compared as numbers, allowing for real rounding.
 * - Others (numeric, text, dates and so on): compared as PG text (dates miss if the api and tile-server time zone settings differ).
 */
export const cellMatchFilter = (column: QueryColumn, prop: string, value: unknown): FilterSpecification | null => {
    if (value === null || value === undefined) { return null }
    const get: ExpressionSpecification = ["get", prop]
    const oid = column.type_oid
    if (oid === OID.bool) { return typeof value === "boolean" ? ["==", get, value] as FilterSpecification : null }
    if ([OID.int2, OID.int4, OID.int8].includes(oid)) {
        return ["string", "number"].includes(typeof value) ? ["==", ["to-string", get], String(value)] as FilterSpecification : null
    }
    if ([OID.float4, OID.float8].includes(oid)) {
        const n = Number(value)
        if (!Number.isFinite(n)) { return null }
        return ["all", ["==", ["typeof", get], "number"], ["<=", ["abs", ["-", ["to-number", get], n]], Math.max(Math.abs(n) * 1e-6, 1e-12)]] as FilterSpecification
    }
    if (column.kind === "geometry" || column.kind === "binary") { return null }
    return typeof value === "string" || typeof value === "number" ? ["==", ["to-string", get], String(value)] as FilterSpecification : null
}

/**
 * Highlights tile features with the same value as the hovered grid cell (cell: `row:column`; a primary key cell gives one feature).
 * Replaces the layer filter directly in MapLibre (the style is not rebuilt on every cursor move). Does nothing without tiles (GeoJSON drawing).
 */
export const useQueryCellHighlight = (
    map: maplibregl.Map | null, layerId: string, tiles: QueryTiles | null | undefined, result: QueryResultState | null, cell: HoverChannel | undefined,
) => {
    useEffect(() => {
        if (!map || !tiles || !result || !cell) { return }
        const apply = (match: FilterSpecification) => {
            for (const l of CELL_HIGHLIGHT_LAYERS) {
                const id = userLayerId(layerId, `${HIGHLIGHT_LAYER_PREFIX}${l.name}`)
                if (map.getLayer(id)) { map.setFilter(id, cellFilter(l.types, match)) }
            }
        }
        const unsubscribe = cell.subscribe(key => {
            const [row, col] = key === null ? [] : key.split(":").map(Number)
            const prop = col === undefined ? null : tiles.properties[col] ?? null
            const column = col === undefined ? null : result.data.columns[col]
            const match = prop && column ? cellMatchFilter(column, prop, result.data.rows[row]?.[col]) : null
            apply(match ?? NO_MATCH)
        })
        return () => {
            unsubscribe()
            apply(NO_MATCH)
        }
    }, [map, layerId, tiles, result, cell])
}

/**
 * Map layers of a query result. Once saved, its tiles (all rows, saved style). Before saving, the tiles from POST /queries/tiles when
 * available (all rows, initial style + cell value highlight), otherwise GeoJSON of the result rows (initial style + highlight; feature
 * ids are row positions, so feature-state can highlight them).
 * style is the result style before saving (the simple map color, or the initial style from color).
 */
export const queryUserLayer = (
    id: string, saved: Layer | null, fc: QueryFeatureCollection | null, color: string, highlight: HighlightColors, style?: KazaLayer[], tiles?: QueryTiles | null,
): UserLayer | null =>
    saved ? { id, source: { type: "vector", tiles: [kazamapTileUrl(saved.tile_url)] }, layers: savedLayerSpecs(saved, color, null) }
        : tiles ? {
            id,
            source: { type: "vector", tiles: [kazamapTileUrl(tiles.tile_url)] },
            layers: [...toUserLayerSpecs(style ?? initialStyle("any", color), tiles.source_layer), ...cellHighlightLayers(tiles.source_layer, highlight.hover)],
        }
        : fc ? {
            id,
            source: { type: "geojson", data: fc as GeoJSON.FeatureCollection },
            layers: [...toUserLayerSpecs(style ?? initialStyle("any", color)), ...highlightLayers("any", undefined, highlight)],
        }
            : null

/** What the map shows: the table, the query result, or both overlaid */
export type MapSource = "table" | "query" | "both"
export const MAP_SOURCES: MapSource[] = ["table", "query", "both"]

// ---- Last state (localStorage per table; results up to about 1 MB) ----

const STORAGE_PREFIX = "kazamap:query:"
/** Max size for also storing the result (JSON characters) */
export const STORED_RESULT_MAX_CHARS = 1024 * 1024

export interface StoredQueryState {
    /** Editor SQL, row limit, load mode (lazy), search_path (null = connection default) */
    sql: string
    limit: number
    lazy: boolean
    searchPath?: string[] | null
    /** Position of the chosen geometry column */
    geom: number | null
    /** Options of the last run (the editor SQL may have changed since) */
    ran: QueryRun | null
    /** Its result (for lazy, the loaded part), only when small. When large it is null and ran is rerun on reopen (lazy from the first page) */
    data: QueryRunResult | null
    /** Lazy, with more rows to load (on reopen, continues after data) */
    partial: boolean
    /** ran saved as a layer (map_layers uid). On reopen, drawn with that layer if the SQL is the same */
    saved?: string | null
}

export const clampLimit = (n: unknown) =>
    typeof n === "number" && Number.isInteger(n) ? Math.min(QUERY_LIMIT_MAX, Math.max(QUERY_LIMIT_MIN, n)) : QUERY_LIMIT_DEFAULT

const parseSearchPath = (v: unknown): string[] | null =>
    Array.isArray(v) && v.every(s => typeof s === "string") ? v as string[] : null

const parseSort = (v: unknown): QuerySort | null => {
    const s = v as Partial<QuerySort> | null
    return s && Number.isInteger(s.column) && typeof s.desc === "boolean" ? { column: s.column!, desc: s.desc } : null
}

/** null when unreadable or broken (localStorage may throw in private windows and so on) */
export const loadQueryState = (uid: string): StoredQueryState | null => {
    try {
        const raw = localStorage.getItem(STORAGE_PREFIX + uid)
        const v = raw ? JSON.parse(raw) as Partial<StoredQueryState> : null
        if (!v || typeof v.sql !== "string") { return null }
        const ran: QueryRun | null = v.ran && typeof v.ran.sql === "string"
            ? {
                sql: v.ran.sql, limit: clampLimit(v.ran.limit), lazy: v.ran.lazy === true, sort: v.ran.lazy === true ? parseSort(v.ran.sort) : null,
                searchPath: parseSearchPath(v.ran.searchPath),
            }
            : null
        const data = ran && Array.isArray(v.data?.rows) && Array.isArray(v.data?.columns) ? v.data : null
        return {
            sql: v.sql, limit: clampLimit(v.limit), lazy: v.lazy === true, searchPath: parseSearchPath(v.searchPath),
            geom: typeof v.geom === "number" ? v.geom : null, ran, data,
            partial: !!data && ran?.lazy === true && v.partial === true,
            saved: typeof v.saved === "string" ? v.saved : null,
        }
    } catch {
        return null
    }
}

/** Drops only the result when it is large (ran is rerun on reopen) */
export const saveQueryState = (uid: string, state: StoredQueryState) => {
    try {
        let json = JSON.stringify(state)
        if (state.data && json.length > STORED_RESULT_MAX_CHARS) {
            json = JSON.stringify({ ...state, data: null } satisfies StoredQueryState)
        }
        localStorage.setItem(STORAGE_PREFIX + uid, json)
    } catch (e) {
        console.warn("QUERY_STORAGE", e)
    }
}

/**
 * On reopen, restores the saved layer (StoredQueryState.saved) to the result, only when the result's SQL (restored or rerun)
 * matches the layer's (not if other SQL ran first). Once only.
 */
export const useRestoreSavedLayer = (savedUid: string | null | undefined, result: QueryResultState | null, setResult: (r: QueryResultState) => void) => {
    const { GetFirst } = UseApiManager()
    // uid at open time (later localStorage changes are not followed), and whether it has been restored
    const [uid] = useState(savedUid ?? null)
    const done = useRef(!uid)
    // Read once on open. The key is outside ['layers'] so layer writes do not invalidate and reread it.
    // Dropped on close (so an old version is not restored on reopen).
    const layer = useQuery({
        queryKey: ["layer_restore", uid],
        queryFn: () => GetFirst<Layer>(`layers/${encodeURIComponent(uid!)}`).then(r => r ?? null),
        enabled: !!uid,
        retry: false,
        staleTime: Infinity,
        gcTime: 0,
        refetchOnWindowFocus: false,
    })
    useEffect(() => {
        if (done.current || !result || layer.isPending) { return }
        done.current = true
        const l = layer.data
        if (IsSameQueryLayer(l, result.ran) && !result.saved) { setResult({ ...result, saved: l }) }
    }, [result, layer.isPending, layer.data, setResult])
}

/**
 * Query result state (owned by TableView for the query tab, by MainView for the SQL panel). key is the QueryPanel scope.key.
 * Restores the result, geometry column and saved layer from the last state (localStorage).
 */
export const useQueryResultState = (key: string) => {
    const [stored] = useState(() => loadQueryState(key))
    const [result, setResult] = useState<QueryResultState | null>(() =>
        stored?.ran && stored.data ? { ran: stored.ran, data: stored.data, runId: 0, saved: null, partial: stored.partial } : null)
    // Restore the saved layer (when the SQL is the same)
    useRestoreSavedLayer(stored?.saved, result, setResult)
    const [geom, setGeom] = useState<number | null>(stored?.geom ?? null)
    // Row clicked on the map (highlighted in the grid), and the row hovered in the grid (highlighted in the map GeoJSON) and cell
    // (`row:column`; tile features with the same value are highlighted)
    const [row, setRow] = useState<number | null>(null)
    const [hover] = useState(createHoverChannel)
    const [cell] = useState(createHoverChannel)
    /** Passed to the grid's onHoverRow */
    const hoverRow = useCallback((i: number | null, column?: number | null) => {
        hover.set(i === null ? null : String(i))
        cell.set(i === null || _.isNil(column) ? null : `${i}:${column}`)
    }, [hover, cell])
    return { stored, result, setResult, geom, setGeom, row, setRow, hover, cell, hoverRow }
}

/**
 * Highlights the selected feature and the grid-hovered row in the query result (GeoJSON, feature id = row position) with feature-state.
 * Not for saved tiles, which have no ids (enabled = GeoJSON shown). Reapplied when fc changes.
 */
export const useQueryFeatureState = (
    map: maplibregl.Map | null, sourceId: string, enabled: boolean, selectedRow: number | null, hover: HoverChannel | undefined, fc: unknown,
) => {
    useEffect(() => {
        if (!map || !enabled || selectedRow === null || !map.getSource(sourceId)) { return }
        map.setFeatureState({ source: sourceId, id: selectedRow }, { selected: true })
        return () => {
            if (map.getSource(sourceId)) { map.removeFeatureState({ source: sourceId, id: selectedRow }, "selected") }
        }
    }, [map, sourceId, enabled, selectedRow, fc])
    useEffect(() => {
        if (!map || !enabled || !hover) { return }
        let prev: number | null = null
        const clear = () => {
            if (prev !== null && map.getSource(sourceId)) { map.removeFeatureState({ source: sourceId, id: prev }, "hover") }
            prev = null
        }
        const unsubscribe = hover.subscribe(key => {
            clear()
            if (key === null || !map.getSource(sourceId)) { return }
            prev = Number(key)
            map.setFeatureState({ source: sourceId, id: prev }, { hover: true })
        })
        return () => {
            unsubscribe()
            clear()
        }
    }, [map, sourceId, enabled, hover, fc])
}

/** Fits the query result extent on every run (saved tiles are not fitted, as their extent is unknown) */
export const useFitQueryRun = (map: maplibregl.Map | null, enabled: boolean, result: QueryResultState | null, fc: QueryFeatureCollection | null) => {
    const fittedRun = useRef<number | null>(null)
    useEffect(() => {
        if (!map || !enabled || !result || !fc || fittedRun.current === result.runId) { return }
        fittedRun.current = result.runId
        FitMapTo(map, bboxOf(fc), { padding: 40, maxZoom: 16, duration: 0 })
    }, [map, enabled, result, fc])
}

export type QueryResultStore = ReturnType<typeof useQueryResultState>

/** QueryPanel scope.key of the rail's SQL panel (localStorage and react-query key) */
export const SQL_PANEL_KEY = "sql_panel"

/** Whether queries are available (sql_access) and whether the connection role is superuser (GET /queries/settings). Also decides whether the query tab and SQL panel are shown */
export const useQuerySettings = () => {
    const { GetFirst } = UseApiManager()
    return useQuery({
        queryKey: ["queries", "settings"],
        queryFn: () => GetFirst<QuerySettings>("queries/settings").then(r => r ?? null),
        staleTime: Infinity,
    })
}

/**
 * Schemas selectable for search_path and the default search_path (GET /queries/schemas). Read with the effective role, so it is
 * refreshed every minute rather than on each open (others may change GRANTs).
 */
export const useQuerySchemas = (enabled: boolean) => {
    const { GetFirst } = UseApiManager()
    return useQuery({
        queryKey: ["queries", "schemas"],
        queryFn: () => GetFirst<QuerySchemas>("queries/schemas").then(r => r ?? null),
        enabled,
        staleTime: 60_000,
    })
}

/**
 * SQL editor completion candidates (GET /queries/catalog: tables and columns visible to the effective role, plus PostGIS functions).
 * Fetched once when the query tab opens, never per keystroke. Invalidated by a scan (panels.tsx).
 * The key is under ["tables", ...], so it is refetched wherever the table list is (import success, added columns, meta updates such
 * as is_hidden; all invalidateQueries(["tables"]) prefix matches), since tables_info is the source.
 * To pick up GRANT changes, refetched on reopen after 5 minutes. If it fails, there is just no completion.
 */
export const useQueryCatalog = (enabled: boolean) => {
    const { GetFirst } = UseApiManager()
    return useQuery({
        queryKey: QUERY_CATALOG_KEY,
        queryFn: () => GetFirst<QueryCatalog>("queries/catalog").then(r => r ?? null),
        enabled,
        staleTime: 5 * 60_000,
        retry: false,
    })
}

export const QUERY_CATALOG_KEY = ["tables", "catalog"]
