// Guesses how to build a geometry for an imported file that has no geometry of its own.
// Must not depend on Node APIs: the web UI preview and the API share it.
//
// Order of the guesses (the first match wins):
//   1. WKT / GeoJSON / WKB in string columns, judged by the shape of the values (the SRID of EWKT / EWKB is a hint)
//   2. WKB in BLOB columns
//   3. Lon/lat or X/Y columns found by name (lat, latitude, y, ... plus the words of the region packs)
//   4. Grid codes of a region pack (such as the Standard Grid Square (Hyojun Chiiki Mesh))
//   5. Addresses (geocoding), before 6 because an address is more precise than a code
//   6. Code keys of a region pack (municipality code, postal code)
//   7. Numeric column pairs that fall inside the lon/lat range of a region pack (only when a region pack is installed)
// The guess only proposes columns: the user can choose others on the screen.

import { CodeKeys, Grids, RegionBBoxes, RegionWordsOf } from "../plugin/registry"
import { LonInBoxes } from "../helpers/lonlat_box"
import type { CodeJoinKind } from "./code_join"
import { AddressGeocoderOf } from "./geocode"

export interface GuessColumn {
    name: string
    /** DuckDB type (a BLOB is a WKB candidate) */
    duckType: string
    /** First values, as display strings (NULL is null) */
    values: (string | null)[]
}

export type GeometryGuess =
    | {
        type: "xy"
        x: string
        y: string
        /** name: found by column name (lonlat is true for lon/lat names). range: found by the lon/lat range of a region */
        by: "name" | "range"
        lonlat: boolean
    }
    | {
        type: "wkt" | "wkb" | "geojson"
        source: string
        /** SRID= of EWKT, or the SRID of EWKB, if any */
        srid: number | null
    }
    | {
        /** Grid code of a region pack (such as jp.mesh). The SRID is the grid's */
        type: "grid"
        source: string
        grid: string
    }
    | {
        /** Code of a region pack (municipality code, postal code), joined to the boundaries of the reference data. The SRID is the reference data's */
        type: "code_join"
        source: string
        code: CodeJoinKind
    }
    | {
        /** Addresses, geocoded to points. The SRID is the reference data's. geocoder is the geocoder that recognized the addresses */
        type: "geocode"
        sources: string[]
        geocoder?: string
    }

/** String columns: at least this share of the non-empty values must match the format */
const STRING_MATCH_RATIO = 0.8
/** Numeric columns: at least this share of the non-empty values must parse as numbers */
const NUMERIC_RATIO = 0.8
/** Range check: at least this share of the numbers must fall in the range */
const RANGE_RATIO = 0.9

const WKT_RE = /^\s*(SRID\s*=\s*(\d+)\s*;\s*)?(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION|TRIANGLE|TIN|POLYHEDRALSURFACE)\s*(Z|M|ZM)?\s*(\(|EMPTY)/i
const HEX_RE = /^(?:\\x)?(?:[0-9a-fA-F]{2})+$/
const GEOJSON_RE = /^\s*\{[\s\S]*"type"\s*:\s*"(Point|LineString|Polygon|MultiPoint|MultiLineString|MultiPolygon|GeometryCollection)"/

const filled = (values: (string | null)[]) => values.filter((v): v is string => v !== null && v.trim() !== "")

/** SRID= of EWKT (null if absent) */
const ewktSrid = (v: string): number | null => {
    const m = WKT_RE.exec(v)
    return m?.[2] ? Number(m[2]) : null
}

/**
 * Checks for hex WKB (including EWKB) and reads the EWKB SRID.
 * Returns undefined if the value is not WKB, otherwise the SRID (null if absent).
 */
const hexWkb = (v: string): number | null | undefined => {
    const s = v.trim().replace(/^\\x/, "")
    if (s.length < 10 || !HEX_RE.test(s)) { return undefined }
    const order = s.slice(0, 2)
    if (order !== "00" && order !== "01") { return undefined }
    const u32 = (offset: number) => {
        const bytes = s.slice(offset * 2, offset * 2 + 8).match(/../g)!
        return parseInt((order === "01" ? bytes.reverse() : bytes).join(""), 16) >>> 0
    }
    const type = u32(1)
    // ISO Z / M add 1000 / 2000 / 3000. EWKB uses flags: 0x80000000 (Z), 0x40000000 (M), 0x20000000 (has SRID)
    const base = (type & 0x0fffffff) % 1000
    if (base < 1 || base > 17) { return undefined }
    if (type & 0x20000000) { return s.length >= 18 ? u32(5) : undefined }
    return null
}

/** Whether at least ratio of the non-empty values pass test */
const mostly = (values: string[], test: (v: string) => boolean, ratio = STRING_MATCH_RATIO) => {
    if (values.length === 0) { return false }
    let n = 0
    for (const v of values) { if (test(v)) { n++ } }
    return n >= values.length * ratio
}

/** First SRID found, reading the values one by one */
const firstSrid = (values: string[], read: (v: string) => number | null | undefined) => {
    for (const v of values) {
        const srid = read(v)
        if (typeof srid === "number" && srid > 0) { return srid }
    }
    return null
}

/** Geometry stored as strings (checks WKT, then GeoJSON, then WKB) */
const guessStringGeometry = (columns: GuessColumn[]): GeometryGuess | null => {
    for (const c of columns) {
        const values = filled(c.values)
        if (mostly(values, v => WKT_RE.test(v))) { return { type: "wkt", source: c.name, srid: firstSrid(values, ewktSrid) } }
    }
    for (const c of columns) {
        const values = filled(c.values)
        if (mostly(values, v => GEOJSON_RE.test(v) && /"(coordinates|geometries)"\s*:/.test(v))) {
            return { type: "geojson", source: c.name, srid: null }
        }
    }
    for (const c of columns) {
        const values = filled(c.values)
        if (mostly(values, v => hexWkb(v) !== undefined)) { return { type: "wkb", source: c.name, srid: firstSrid(values, hexWkb) } }
    }
    return null
}

// ------------------------------------------------------------------ lon/lat, X/Y

/** Parses a coordinate. Accepts full-width digits and surrounding spaces; thousands separators are not accepted. */
export const ParseCoordinate = (v: string | null): number | null => {
    if (v === null) { return null }
    const s = v.normalize("NFKC").trim()
    if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) { return null }
    const n = Number(s)
    return Number.isFinite(n) ? n : null
}

/** Numbers of a column, without unparsable values. null if fewer than NUMERIC_RATIO of the values parse */
const numbersOf = (c: GuessColumn): number[] | null => {
    const values = filled(c.values)
    if (values.length === 0) { return null }
    const nums = values.map(ParseCoordinate).filter((n): n is number => n !== null)
    return nums.length >= values.length * NUMERIC_RATIO ? nums : null
}

const inRange = (nums: number[], min: number, max: number) =>
    nums.length > 0 && nums.filter(n => n >= min && n <= max).length >= nums.length * RANGE_RATIO

type Axis = "lon" | "lat" | "x" | "y"

/** Splits a column name into words (NFKC, lowercase; splits at non-alphanumerics, camelCase and ASCII / non-ASCII boundaries) */
const tokensOf = (name: string): string[] => name
    .normalize("NFKC")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+|(?<=[a-z0-9])(?=[^\x00-\x7f])|(?<=[^\x00-\x7f])(?=[a-z0-9])/u)
    .filter(Boolean)

/** English words for coordinate columns. Region packs add their own words (such as the Japanese words for lon/lat) */
const CORE_AXIS_TOKENS: Record<Axis, string[]> = {
    lon: ["lon", "lng", "long", "longitude"],
    lat: ["lat", "latitude"],
    x: ["x", "easting"],
    y: ["y", "northing"],
}

/** Words of an axis. tokens must match a whole word; substrings may appear anywhere in the name (for names that are not split into words, as in Japanese) */
const axisWords = (axis: Axis) => {
    const region = RegionWordsOf().axis[axis]
    return { tokens: [...CORE_AXIS_TOKENS[axis], ...region.tokens], substrings: region.substrings }
}

const axisOf = (name: string): Axis | null => {
    const tokens = tokensOf(name)
    const normalized = name.normalize("NFKC").toLowerCase()
    for (const axis of ["lon", "lat", "x", "y"] as Axis[]) {
        const words = axisWords(axis)
        if (tokens.some(t => words.tokens.includes(t))) { return axis }
        if (words.substrings.some(s => normalized.includes(s))) { return axis }
    }
    return null
}

/** The name without the axis words, used to pair start_lat with start_lon */
const stemOf = (name: string, axis: Axis) => {
    const words = axisWords(axis)
    return words.substrings.reduce(
        (s, sub) => s.replaceAll(sub, ""),
        tokensOf(name).filter(t => !words.tokens.includes(t)).join("_"),
    )
}

/** Pairs a column from as with one from bs: same remaining name first, otherwise the first of each */
const pairOf = (as: { c: GuessColumn, axis: Axis }[], bs: { c: GuessColumn, axis: Axis }[]) => {
    for (const a of as) {
        const b = bs.find(b => stemOf(b.c.name, b.axis) === stemOf(a.c.name, a.axis))
        if (b) { return [a.c, b.c] as const }
    }
    return as[0] && bs[0] ? [as[0].c, bs[0].c] as const : null
}

const guessXy = (columns: GuessColumn[], byRange: boolean): GeometryGuess | null => {
    const numeric = columns.map(c => ({ c, nums: numbersOf(c) })).filter((e): e is { c: GuessColumn, nums: number[] } => e.nums !== null)
    const named = numeric.map(e => ({ ...e, axis: axisOf(e.c.name) })).filter((e): e is typeof e & { axis: Axis } => e.axis !== null)
    const pick = (axis: Axis) => named.filter(e => e.axis === axis)

    const lonlat = pairOf(pick("lon"), pick("lat"))
    if (lonlat) { return { type: "xy", x: lonlat[0].name, y: lonlat[1].name, by: "name", lonlat: true } }
    const xy = pairOf(pick("x"), pick("y"))
    if (xy) { return { type: "xy", x: xy[0].name, y: xy[1].name, by: "name", lonlat: false } }
    if (!byRange) { return null }

    // Not found by name: take the first lon column, then the first lat column, inside a region's range (regions in order).
    // Skipped without a region pack: with a world-wide range, every numeric column would match.
    for (const boxes of RegionBBoxes()) {
        const s = Math.min(...boxes.map(b => b[1]))
        const n = Math.max(...boxes.map(b => b[3]))
        // A range across the antimeridian is split into two boxes (for example the United States)
        const lon = numeric.find(x => x.nums.length > 0 && x.nums.filter(v => LonInBoxes(v, boxes)).length >= x.nums.length * RANGE_RATIO)
        const lat = numeric.find(x => x !== lon && inRange(x.nums, s, n))
        if (lon && lat) { return { type: "xy", x: lon.c.name, y: lat.c.name, by: "range", lonlat: true } }
    }
    return null
}

/**
 * Guesses how to build a geometry for a file without one. Returns null if nothing fits (the file is imported without geometry).
 * The first few hundred rows of values are enough.
 */
export const GuessGeometry = (columns: GuessColumn[]): GeometryGuess | null => {
    const strings = columns.filter(c => ["VARCHAR", "JSON"].includes(c.duckType))
    // BLOB columns are checked for WKB only (the caller passes the values as hex, from DuckDB hex())
    const blob = guessStringGeometry(columns.filter(c => c.duckType === "BLOB"))
    const notBlob = columns.filter(c => c.duckType !== "BLOB")
    const grid = (): GeometryGuess | null => {
        for (const g of Grids()) {
            const c = notBlob.find(c => g.looksLike(c.name, c.values))
            if (c) { return { type: "grid", source: c.name, grid: g.id } }
        }
        return null
    }
    // Code keys (municipality code, postal code), in registration order. Checked after grids and before the lon/lat range guess
    const code = (): GeometryGuess | null => {
        for (const k of CodeKeys()) {
            const c = notBlob.find(c => k.looksLike(c.name, c.values))
            if (c) { return { type: "code_join", source: c.name, code: k.id } }
        }
        return null
    }
    // Addresses. A geocoder's looksLike parses the values, which is costly: it runs only if the earlier guesses failed, and stops at the first match
    const address = (): GeometryGuess | null => {
        for (const c of strings) {
            const geocoder = c.duckType === "VARCHAR" ? AddressGeocoderOf(c.name, c.values) : null
            if (geocoder) { return { type: "geocode", sources: [c.name], geocoder: geocoder.id } }
        }
        return null
    }
    return guessStringGeometry(strings)
        ?? (blob?.type === "wkb" ? blob : null)
        ?? guessXy(columns, false)
        ?? grid()
        ?? address()
        ?? code()
        ?? guessXy(columns, true)
}
