// SRID candidates and scoring: guesses the coordinate system of source coordinates.
// Must not depend on Node APIs (shared by the web UI preview and the API golden tests).
//
// Flow:
//   1. Sample points in the source coordinates are transformed to EPSG:4326 for each candidate (SridCandidates) (SridStatsSql; DuckDB ST_Transform.
//      proj4js and the like are not added).
//   2. Candidates are scored, for example by the share of transformed points that fall in the region (ScoreSridCandidates).
//   3. The user switches between the top candidates on the map and chooses: automatic scoring only narrows the candidates, and the final decision is made by looking at the map.
//
// The tables per country or region (datums, zones of the Japan Plane Rectangular Coordinate System (Heimen Chokkaku Zahyokei), UTM zones, divisions such as prefectures, and file name hints) are the SridProvider
// of a region pack (for Japan, plugins/all_jp/jp_crs/shared/srid.ts). The core has only WGS84 lon/lat (4326) and Web Mercator (3857).
// The extent of a region is the bbox in the pack manifest (with several, being in any one counts as "in the region"). Without a pack it is the whole world.
// Containment against administrative boundaries is judged with reference data (see the municipality address section below).

import { CoreDefsWithTexts, Localized, RegionBBoxes, RegionWordsOf, SridProviderRegions, SridProviders } from "../plugin/registry"
import { FitBoundsOf, type LonLatBoxes, NarrowerBoxes, ParseLonLatBoxes, PointInBoxes, ShiftLonSql } from "../helpers/lonlat_box"
import type { LocalizedText, SridEntry, SridKind } from "../plugin/types"

export type { SridKind } from "../plugin/types"
/** Datum (the core has wgs84; others are the id of SridProvider.datums of a pack) */
export type SridDatum = string

export interface SridCandidate {
    srid: number
    /** Read with the source x / y swapped (swaps the xy columns: a lat/lon mix-up, or surveying where X = north) */
    swap: boolean
    kind: SridKind
    datum: SridDatum
    /** Zone of the Japan Plane Rectangular Coordinate System, or UTM zone */
    zone: number | null
}

/** Makes a candidate a table key (the same SRID with swap is another candidate) */
export const SridCandidateKey = (c: Pick<SridCandidate, "srid" | "swap">) => `${c.srid}${c.swap ? ":swap" : ""}`

/** Core SRIDs (WGS84 lon/lat and Web Mercator. Display names are English only; translations are texts[locale].defs.srids of the language pack) */
const CORE_SRIDS: SridEntry[] = [
    { srid: 4326, kind: "geographic", datum: "wgs84", zone: null, label: { en_US: "WGS84 lon/lat" } },
    { srid: 3857, kind: "webmercator", datum: "wgs84", zone: null, label: { en_US: "Web Mercator" } },
]

/** SRIDs that can be described (core plus packs) */
const sridTable = (): SridEntry[] => [...CoreDefsWithTexts(CORE_SRIDS, "srids", e => String(e.srid)), ...SridProviders().flatMap(p => p.srids)]

const entryOf = (srid: number) => sridTable().find(e => e.srid === srid) ?? null

/** SRID to the description of the candidate (null if it is in neither the core table nor the packs) */
export const DescribeSrid = (srid: number): Omit<SridCandidate, "swap"> | null => {
    const e = entryOf(srid)
    return e ? { srid, kind: e.kind, datum: e.datum, zone: e.zone } : null
}

/** Display name of an SRID (such as "JGD2011 Plane Rectangular CS zone IX"). null if it is not in the tables (the caller uses EPSG:xxxx) */
export const SridLabelOf = (srid: number, locale: string): string | null => {
    const e = entryOf(srid)
    return e ? Localized(e.label, locale) : null
}

/** Display name of a datum (such as "JGD2011"). The id itself if unknown */
export const DatumLabelOf = (datum: SridDatum, locale: string): string =>
    datum === "wgs84" ? "WGS84" : Localized(SridProviders().flatMap(p => p.datums).find(d => d.id === datum)?.label, locale) || datum

/** Groups of datums (the dropdown above the SRID candidates). The first of datums is the default */
export interface SridDatumFamily {
    id: string
    label: LocalizedText
    datums: SridDatum[]
    hint?: LocalizedText
}

/** Core WGS84 group (translations are texts[locale].defs.datumFamilies of the language pack) */
const WGS84_FAMILY: SridDatumFamily = {
    id: "wgs84",
    label: { en_US: "WGS84" },
    datums: ["wgs84"],
    hint: { en_US: "Latitude/longitude of GPS and web maps." },
}

const CORE_DATUM_FAMILIES = [WGS84_FAMILY]

/** Datum groups: WGS84, then the groups of packs, then datums of packs that belong to no group (one by one) */
export const SridDatumFamilies = (): SridDatumFamily[] => {
    const providers = SridProviders()
    const groups = providers.flatMap(p => p.datumGroups ?? [])
    const grouped = new Set(groups.flatMap(g => g.datums))
    return [
        ...CoreDefsWithTexts(CORE_DATUM_FAMILIES, "datumFamilies"),
        ...groups.map(g => ({ id: g.id, label: g.label, datums: g.datums, hint: g.hint })),
        ...providers.flatMap(p => p.datums).filter(d => !grouped.has(d.id)).map(d => ({ id: d.id, label: d.label, datums: [d.id], hint: d.hint })),
    ]
}

/** Short name of a datum (for switching inside a group; the display name if absent) and its hint */
export const DatumShortLabelOf = (datum: SridDatum, locale: string): string => {
    const d = SridProviders().flatMap(p => p.datums).find(x => x.id === datum)
    return d?.shortLabel ? Localized(d.shortLabel, locale) : DatumLabelOf(datum, locale)
}
export const DatumHintOf = (datum: SridDatum, locale: string): string | null => {
    const d = SridProviders().flatMap(p => p.datums).find(x => x.id === datum)
    return d?.hint ? Localized(d.hint, locale) : null
}

/** Choices of the SRID field (core 4326, then the order of the pack tables, then 3857; the same number keeps the earlier one = the pack of higher rank) */
export const SridOptions = (): number[] => [...new Set([4326, ...SridProviders().flatMap(p => p.srids.map(e => e.srid)), 3857])]

const candidateOf = (srid: number, swap: boolean): SridCandidate | null => {
    const d = DescribeSrid(srid)
    return d ? { ...d, swap } : null
}

/**
 * Candidates to transform and score. Only the representative datum (WGS84 / the representative of a pack) is transformed; other datums are added later by DatumVariants.
 * swap expresses a lat/lon column mix-up for geographic CRSs, and the surveying convention (X = north) for the Japan Plane Rectangular Coordinate System (Heimen Chokkaku Zahyokei).
 */
export const SridCandidates = (): SridCandidate[] => {
    const all = [
        candidateOf(4326, false)!,
        candidateOf(4326, true)!,
        candidateOf(3857, false)!,
        ...SridProviders().flatMap(p => p.candidates.flatMap(c => candidateOf(c.srid, c.swap) ?? [])),
    ]
    // If several packs list the same SRID and swap, the earlier one wins (the pack of higher rank)
    return all.filter((c, i) => all.findIndex(x => x.srid === c.srid && x.swap === c.swap) === i)
}

/**
 * Candidates of other datums that fall at the same position (datumVariants of a pack; same swap as the representative).
 * If at (the extent of the transformed points) is given, only packs whose region has its east end or west end (latitude: the middle) are used
 * (Japanese datums are not listed for US points). The extent of points crossing the antimeridian has its center on the other side, so the ends are checked.
 */
export const DatumVariants = (c: SridCandidate, at?: LonLatBoxes | null): SridCandidate[] => {
    const f = FitBoundsOf(at)
    const ends = f ? [f[0], f[2] > 180 ? f[2] - 360 : f[2]] : []
    const variants = SridProviderRegions()
        .filter(r => !f || !r.bbox || ends.some(lon => PointInBoxes(lon, (f[1] + f[3]) / 2, r.bbox!)))
        .flatMap(r => r.provider.datumVariants[c.srid] ?? [])
    return [...new Set(variants)].filter(s => s !== c.srid).flatMap(s => candidateOf(s, c.swap) ?? [])
}

// ------------------------------------------------------------------ Hints

/** Names of the divisions below a region (prefectures, states) */
export const SubdivisionNames = (): string[] => [...new Set(SridProviders().flatMap(p => p.subdivisions?.names ?? []))]

/** Escapes characters of regular expressions */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const subdivisionHead = () => {
    const names = SubdivisionNames()
    return names.length ? new RegExp(`^\\s*(${names.map(escapeRe).join("|")})`) : null
}

/**
 * Address value to division name (null if it cannot be read). If the pack subdivisions.of can read it (US addresses, where the division is at the end), that is used;
 * otherwise a match with the name of a leading division. The value is folded with NFKC first.
 */
const subdivisionReader = (): ((v: string) => string | null) | null => {
    const head = subdivisionHead()
    const readers = SridProviders().flatMap(p => p.subdivisions?.of ? [p.subdivisions.of] : [])
    if (!head && readers.length === 0) { return null }
    return v => {
        const s = v.normalize("NFKC")
        for (const of of readers) {
            const name = of(s)
            if (name) { return name }
        }
        return head?.exec(s)?.[1] ?? null
    }
}

/** Counts the divisions (prefectures, states, ...) of address values */
export const CountSubdivisions = (values: Iterable<string | null | undefined>): Map<string, number> => {
    const counts = new Map<string, number>()
    const read = subdivisionReader()
    if (!read) { return counts }
    for (const v of values) {
        const name = typeof v === "string" ? read(v) : null
        if (name) { counts.set(name, (counts.get(name) ?? 0) + 1) }
    }
    return counts
}

/** Whether the column looks like addresses (a division such as a prefecture or state can be read from at least half of the non-empty values) */
export const LooksLikeAddress = (values: (string | null | undefined)[]): boolean => {
    const filled = values.filter(v => typeof v === "string" && v.trim() !== "")
    const read = subdivisionReader()
    if (filled.length === 0 || !read) { return false }
    let n = 0
    for (const v of filled) { if (read(v!)) { n++ } }
    return n * 2 >= filled.length
}

/**
 * Kind of reference data used to look up the area a point falls in when scoring an SRID (SridProvider.locateReference of a pack; for Japan, jp.municipality).
 * null without a pack (POST /imports/locate is not used).
 */
export const LocateReference = (): string | null => SridProviders().find(p => p.locateReference)?.locateReference ?? null

/** Name of the division level (such as "prefecture"; shown in the scoring reasons on the screen). null without a pack */
export const SubdivisionLabel = (locale: string): string | null => {
    const s = SridProviders().find(p => p.subdivisions)?.subdivisions
    return s ? Localized(s.label, locale) : null
}

/** Hints for the coordinate system that can be read from text (file name, .prj, metadata) */
export interface SridHints {
    /** An EPSG number written as is (AUTHORITY of a .prj, EPSG:6677 in a file name, SRID= of EWKT), or one a pack decided from a name (the name in an ESRI .prj) */
    srids: number[]
    /** Zone of the Japan Plane Rectangular Coordinate System ("zone 9", "No. IX", "Zone_9") */
    zones: number[]
    datum: SridDatum | null
    /** Division (prefecture and the like) that appears in a file name or the like */
    subdivisions: string[]
}

export const EMPTY_SRID_HINTS: SridHints = { srids: [], zones: [], datum: null, subdivisions: [] }

const _uniq = <T>(a: T[]) => [...new Set(a)]

/**
 * Reads coordinate system hints from text (file name, contents of a .prj).
 * Full-width digits and Roman numerals (IX in one character) are folded to half-width with NFKC first. EPSG numbers and WGS84 are the core; zones and the datums of a country or region are packs.
 */
export const SridHintsFromText = (text: string | null | undefined): SridHints => {
    if (!text) { return EMPTY_SRID_HINTS }
    const s = text.normalize("NFKC")
    const srids = new Set<number>()
    for (const m of s.matchAll(/(?:EPSG|AUTHORITY\["EPSG",\s*")[:_\s]*(\d{4,5})/gi)) { srids.add(Number(m[1])) }
    const fromPacks = SridProviders().flatMap(p => p.hints ? [p.hints(s)] : [])
    // SRID decided by a pack from a name (the name in an ESRI .prj)
    for (const srid of fromPacks.flatMap(h => h.srids ?? [])) { srids.add(srid) }
    const datum = fromPacks.map(h => h.datum).find(d => d !== null) ?? (/WGS[\s_-]*84/i.test(s) ? "wgs84" : null)
    return { srids: [...srids], zones: _uniq(fromPacks.flatMap(h => h.zones)), datum, subdivisions: subdivisionsIn(s) }
}

/**
 * Division names that appear in the text (in order of appearance). Longer names are tried first (so West Virginia does not become Virginia),
 * and Latin names match only at word boundaries (so Kansas inside Arkansas is not picked up). Latin letters ignore case (california in a file name).
 */
const subdivisionsIn = (s: string): string[] => {
    const names = SubdivisionNames()
    if (!names.length) { return [] }
    // Spaces inside a name also match _ and - in a file name (west_virginia)
    const keyOf = (n: string) => n.toLowerCase().replace(/[\s_-]+/g, " ")
    const byKey = new Map(names.map(n => [keyOf(n), n]))
    const alternation = [...names].sort((a, b) => b.length - a.length).map(n => escapeRe(n).replace(/\s+/g, "[\\s_-]+")).join("|")
    return _uniq([...s.matchAll(new RegExp(`(?<![A-Za-z])(?:${alternation})(?![A-Za-z])`, "gi"))].flatMap(m => byKey.get(keyOf(m[0])) ?? []))
}

/** Adds hints together */
export const MergeSridHints = (...hints: SridHints[]): SridHints => ({
    srids: _uniq(hints.flatMap(h => h.srids)),
    zones: _uniq(hints.flatMap(h => h.zones)),
    datum: hints.map(h => h.datum).find(d => d !== null) ?? null,
    subdivisions: _uniq(hints.flatMap(h => h.subdivisions)),
})

// ------------------------------------------------------------------ Transformation (DuckDB)

/** Number of points used for scoring (candidates x this number go through ST_Transform) */
export const SRID_SAMPLE_POINTS = 500

/** The whole world (when there is no pack) */
const WORLD_BBOX: LonLatBoxes = [[-180, -90, 180, 90]]

/** Extent of the region (the bbox of the pack manifest; the whole world if none) */
const regionBBoxes = () => {
    const boxes = RegionBBoxes()
    return boxes.length ? boxes : [WORLD_BBOX]
}

/**
 * Extent in which points read with a candidate count as "in the region". If the SRID of the table has a usage extent (SridEntry.bbox), that is used (a state plane zone);
 * otherwise only the extent of the pack that owns the table (with several regions, points that fall into the US extent when US state plane values are read as
 * the Japan Plane Rectangular Coordinate System (Heimen Chokkaku Zahyokei) are not counted). Core SRIDs (4326, 3857) use any active region.
 */
const candidateBBoxes = (srid: number): LonLatBoxes[] => {
    for (const r of SridProviderRegions()) {
        const entry = r.provider.srids.find(e => e.srid === srid)
        if (entry) { return [(entry.bbox && ParseLonLatBoxes(entry.bbox)) ?? r.bbox ?? WORLD_BBOX] }
    }
    return regionBBoxes()
}

/**
 * SQL that aggregates one candidate (DuckDB spatial). points is a relation with DOUBLE columns x / y (an identifier or SQL expression; the caller builds it).
 * One row: n (number of points), finite (points that could be transformed), in_region (points in the region extent), min / max of lon/lat, and min / max with the longitude shifted
 * (the narrower arc).
 */
export const SridStatsSql = (points: string, c: Pick<SridCandidate, "srid" | "swap">): string => {
    const [x, y] = c.swap ? ["y", "x"] : ["x", "y"]
    const g = c.srid === 4326
        ? `ST_Point(${x}, ${y})`
        : `ST_Transform(ST_Point(${x}, ${y}), 'EPSG:${Math.trunc(c.srid)}', 'EPSG:4326', always_xy := true)`
    // An extent crossing the antimeridian is split into two boxes (US)
    const inRegion = candidateBBoxes(c.srid).flat()
        .map(([w, s, e, n]) => `(lon BETWEEN ${Number(w)} AND ${Number(e)} AND lat BETWEEN ${Number(s)} AND ${Number(n)})`).join(" OR ")
    return `
        WITH t AS (SELECT ST_X(g) AS lon, ST_Y(g) AS lat FROM (SELECT TRY(${g}) AS g FROM ${points}) WHERE g IS NOT NULL),
             f AS (SELECT * FROM t WHERE isfinite(lon) AND isfinite(lat) AND abs(lon) <= 180 AND abs(lat) <= 90)
        SELECT (SELECT count(*) FROM ${points}) AS n,
               count(*) AS finite,
               count(*) FILTER (WHERE ${inRegion}) AS in_region,
               min(lon) AS min_lon, min(lat) AS min_lat, max(lon) AS max_lon, max(lat) AS max_lat,
               min(${ShiftLonSql("lon")}) AS min_slon, max(${ShiftLonSql("lon")}) AS max_slon
        FROM f`
}

/** One row of SridStatsSql */
export interface SridStats {
    n: number
    finite: number
    inRegion: number
    /** Extent of the transformed points (the narrower arc of longitude; two boxes if it crosses the antimeridian) */
    bbox: LonLatBoxes | null
}

/** Row of the result of SridStatsSql (it may contain DuckDB bigint / null) to SridStats */
export const ToSridStats = (row: Record<string, unknown> | undefined): SridStats => {
    const num = (v: unknown) => v === null || v === undefined ? NaN : Number(v)
    const plain = [num(row?.min_lon), num(row?.min_lat), num(row?.max_lon), num(row?.max_lat)]
    const shifted = [num(row?.min_slon), num(row?.min_lat), num(row?.max_slon), num(row?.max_lat)]
    return {
        n: num(row?.n) || 0,
        finite: num(row?.finite) || 0,
        inRegion: num(row?.in_region) || 0,
        bbox: plain.every(Number.isFinite) ? NarrowerBoxes(plain, shifted) : null,
    }
}

// ------------------------------------------------------------------ Scoring

/** Reasons for the score (the screen shows why a candidate was chosen) */
export type SridReason =
    | { kind: "in_region", ratio: number }
    | { kind: "subdivision", ratio: number }
    /** The source values fit in the range of degrees (for a projected CRS they would cluster near the origin, which is unnatural) */
    | { kind: "degree_values" }
    | { kind: "hint_srid" }
    | { kind: "hint_zone" }
    | { kind: "hint_datum" }
    /** The opposite direction to the column names (latitude, longitude) */
    | { kind: "name_order" }
    /** The transformed points fall in the municipality boundary of the address (reference data) */
    | { kind: "municipality", ratio: number }
    /** The municipality of the address was checked, but no point falls in it */
    | { kind: "municipality_miss" }
    /** The division (prefecture and the like) of the address (or file name) is not among the divisions of this zone */
    | { kind: "subdivision_miss" }
    /** Falls near / far from other files of the same import whose coordinate system is known */
    | { kind: "near_others" }
    | { kind: "far_others" }

/**
 * How likely a candidate fits (the marker on the screen): ok (no marker), doubt (a triangle: looks unlikely), bad (a cross: it can be said not to fit).
 * It is decided by a few checks (SridFitOf) and is separate from the score used for ordering.
 */
export type SridFit = "ok" | "doubt" | "bad"

export interface ScoredSridCandidate extends SridCandidate {
    /** 0 and up (it may exceed 1; a value only for ordering) */
    score: number
    fit: SridFit
    /** Share of points in the region extent after transformation */
    inRegion: number
    /** Extent after transformation (lon/lat) */
    bbox: SridStats["bbox"]
    reasons: SridReason[]
    /** Candidates of other datums (DatumVariants; the position equals the representative, so the score is the same and they are placed right after it) */
    variantOf: string | null
}

export interface SridScoringContext {
    /** All source values (x, y) fit in the range of degrees (|x|, |y| <= 180) */
    degreeValues: boolean
    /** Number of divisions (prefectures, states, ...) of the addresses (CountSubdivisions) */
    subdivisions: Map<string, number>
    hints: SridHints
    /** x / y were decided by column names (longitude, latitude). A swapped lon/lat candidate gets a penalty */
    namedLonLat: boolean
    /**
     * Per candidate (SridCandidateKey; representatives only), the share of transformed points that fell in the municipality of the address. Only for candidates that were checked.
     * 1 multiplies the score by 1.5 and 0 by 0.5 (ambiguous, which decides whether to check on the map, is unchanged: the final decision is made on the map).
     */
    municipality?: Map<string, number>
    /**
     * Extents (lon/lat) of other files of the same import whose coordinate system is known.
     * If the extent of points read with a candidate is near any of them (NEARBY_MARGIN_DEG; the far side of the antimeridian is checked too) the score is doubled, and if far from all, halved.
     */
    nearby?: LonLatBoxes[]
    /**
     * The axis order is fixed by the file (the shape of the file, WKT, and the like; not xy columns): candidates with X / Y swapped cannot be chosen, so they are not counted in ambiguity
     * or in comparing the reasons (ordering and scores stay as they are).
     */
    fixedAxes?: boolean
}

export interface SridRanking {
    ranked: ScoredSridCandidate[]
    /**
     * Whether the user should be made to check and choose on the map. True when any of: the top is the Japan Plane Rectangular Coordinate System (Heimen Chokkaku Zahyokei) or UTM (the zone and axis order
     * are not decided by the extent of points), the top two are close, or points fall outside the region. False when the EPSG is known as is (the hint SRID is first) and the axis order is fixed.
     * Even for those, false if the reasons that narrow down the zone or position (SRID_DECIDING_REASONS) apply to the first candidate only.
     */
    ambiguous: boolean
    /** The first Japan Plane Rectangular Coordinate System (Heimen Chokkaku Zahyokei) or UTM candidate was decided from the reasons (not ambiguous: the import can proceed without the map check, but a "guessed" marker is shown) */
    estimated: boolean
}

const KIND_ORDER: SridKind[] = ["geographic", "plane", "utm", "webmercator"]

/** Order of datums (wgs84, then the order of packs) and the score factor (without a hint, newer datums rank slightly higher) */
const datumOrder = () => ["wgs84", ...SridProviders().flatMap(p => p.datums.map(d => d.id))]
const datumFactor = (datum: SridDatum) => datum === "wgs84" ? 1
    : SridProviders().flatMap(p => p.datums).find(d => d.id === datum)?.factor ?? 1

/** Score for lon/lat outside the region (placed above a candidate that reads degree values as a projected CRS = 0.1) */
const OUTSIDE_GEOGRAPHIC_SCORE = 0.2

/** When the source values are degrees and at least this share fall in the region as lon/lat, non-lon/lat candidates are dropped */
const DEGREE_GEOGRAPHIC_FIT = 0.5

/** If the score is at least this share of the first, the top two are "close" */
const AMBIGUOUS_RATIO = 0.8

/**
 * Reasons that allow deciding the first Japan Plane Rectangular Coordinate System (Heimen Chokkaku Zahyokei) or UTM candidate by guess: near other files, the division of the address (file name), the zone in the file name.
 * It is decided when any of them applies to the first candidate only (candidates differing only by datum are excluded). The municipality of the address (municipality) is not counted
 * (it does not change whether to check on the map).
 */
const SRID_DECIDING_REASONS: SridReason["kind"][] = ["near_others", "subdivision", "hint_zone"]

/** Margin counted as "near" the extent of other files (degrees; about 50 km) */
const NEARBY_MARGIN_DEG = 0.5

/** Whether an extent (lon/lat) is near the extent of any other file (box by box; east-west also looks at the far side shifted by 360 degrees: 179.9 and -179.9 are near) */
const nearAny = (boxes: LonLatBoxes, others: LonLatBoxes[]) => others.flat().some(([w, s, e, n]) => boxes.some(b => [0, 360, -360].some(d =>
    b[0] <= e + d + NEARBY_MARGIN_DEG && b[2] >= w + d - NEARBY_MARGIN_DEG && b[1] <= n + NEARBY_MARGIN_DEG && b[3] >= s - NEARBY_MARGIN_DEG)))

/** A cross if the share in the region extent is below this */
const FIT_BAD_REGION = 0.5
/** A triangle if the share in the region extent is below this */
const FIT_DOUBT_REGION = 0.9

/**
 * Decides the marker (SridFit). Cross: less than half of the points in the region extent, degree values read as a projected CRS, no point in the municipality of the address, or two or more grounds for a triangle.
 * Triangle (any one): points outside the extent, the division of the address does not match the zone, far from other files, the opposite direction to the column names.
 */
export const SridFitOf = (c: Pick<ScoredSridCandidate, "inRegion" | "reasons">): SridFit => {
    const has = (k: SridReason["kind"]) => c.reasons.some(r => r.kind === k)
    if (c.inRegion < FIT_BAD_REGION || has("degree_values") || has("municipality_miss")) { return "bad" }
    // Grounds for a triangle (separate clues). Two or more make a cross (for example, it does not match the prefecture of the address and is also far from other files)
    const doubts = [c.inRegion < FIT_DOUBT_REGION, has("subdivision_miss"), has("far_others"), has("name_order")].filter(Boolean).length
    return doubts >= 2 ? "bad" : doubts === 1 ? "doubt" : "ok"
}

/**
 * Scores from the per-candidate aggregates (SridStatsSql) and sorts. Candidates with score 0 (no point in the region extent) are dropped.
 * Candidates of other datums (DatumVariants) are added at the same position to the top representatives (up to VARIANT_TOP).
 */
export const ScoreSridCandidates = (stats: Map<string, SridStats>, ctx: SridScoringContext): SridRanking => {
    const zoneSubdivisions = (zone: number) => SridProviders().flatMap(p => p.subdivisions?.zones[zone] ?? [])
    const subTotal = [...ctx.subdivisions.values()].reduce((s, n) => s + n, 0)
    const scored: ScoredSridCandidate[] = []
    for (const c of SridCandidates()) {
        const st = stats.get(SridCandidateKey(c))
        if (!st || st.n === 0) { continue }
        const inRegion = st.inRegion / st.n
        // If the source values are degrees, lon/lat (4326) stays a candidate even outside the region (read as a projected CRS they would only cluster near the origin)
        const keepGeographic = ctx.degreeValues && c.srid === 4326 && !c.swap && st.finite > 0
        if (inRegion === 0 && !keepGeographic) { continue }
        const reasons: SridReason[] = [{ kind: "in_region", ratio: inRegion }]
        let score = keepGeographic ? Math.max(inRegion, OUTSIDE_GEOGRAPHIC_SCORE) : inRegion
        if (ctx.degreeValues && c.kind !== "geographic") {
            score *= 0.1
            reasons.push({ kind: "degree_values" })
        }
        if (c.kind === "plane" && c.zone && subTotal > 0) {
            const ratio = zoneSubdivisions(c.zone).reduce((s, p) => s + (ctx.subdivisions.get(p) ?? 0), 0) / subTotal
            score *= 0.5 + 0.5 * ratio
            reasons.push(ratio > 0 ? { kind: "subdivision", ratio } : { kind: "subdivision_miss" })
        }
        if (c.kind === "plane" && c.zone && ctx.hints.subdivisions.length && subTotal === 0) {
            // Without an address column, divisions in file names and the like are used in the same way
            const hit = ctx.hints.subdivisions.some(p => zoneSubdivisions(c.zone!).includes(p))
            score *= hit ? 1 : 0.5
            reasons.push(hit ? { kind: "subdivision", ratio: 1 } : { kind: "subdivision_miss" })
        }
        if (c.kind === "plane" && c.zone && ctx.hints.zones.includes(c.zone)) {
            score *= 2
            reasons.push({ kind: "hint_zone" })
        }
        if (c.kind === "utm") { score *= 0.9 }
        if (c.kind === "geographic" && c.swap && ctx.namedLonLat) {
            score *= 0.5
            reasons.push({ kind: "name_order" })
        }
        const municipality = ctx.municipality?.get(SridCandidateKey(c))
        if (municipality !== undefined) {
            score *= 0.5 + municipality
            reasons.push(municipality > 0 ? { kind: "municipality", ratio: municipality } : { kind: "municipality_miss" })
        }
        if (ctx.nearby?.length && st.bbox) {
            const near = nearAny(st.bbox, ctx.nearby)
            score *= near ? 2 : 0.5
            reasons.push({ kind: near ? "near_others" : "far_others" })
        }
        scored.push({ ...c, score, fit: "ok", inRegion, bbox: st.bbox, reasons, variantOf: null })
    }

    // If the source values are degrees and reading them as lon/lat puts most points in the region, non-lon/lat candidates (plane rectangular, UTM, Web Mercator) are dropped.
    // Degree values (+-180, +-90) read as meters cluster just near the origin (a few hundred m), and if the origin is inside the region they count as "in the extent",
    // so even with the score cut to 0.1x they would sit in the list and confuse.
    const geographicFits = ctx.degreeValues && scored.some(c => c.kind === "geographic" && c.inRegion >= DEGREE_GEOGRAPHIC_FIT)
    const kept = geographicFits ? scored.filter(c => c.kind === "geographic") : scored

    // Candidates of other datums (same position; a bit higher if it is the hinted datum)
    const VARIANT_TOP = 6
    const sorted = sortCandidates(kept)
    const withVariants: ScoredSridCandidate[] = []
    sorted.forEach((c, i) => {
        withVariants.push(c)
        if (i >= VARIANT_TOP) { return }
        for (const v of DatumVariants(c, c.bbox)) {
            withVariants.push({ ...c, ...v, score: c.score * datumFactor(v.datum), reasons: [...c.reasons], variantOf: SridCandidateKey(c) })
        }
    })
    // Hints: the datum or SRID itself (applied to both the representative and the other datums)
    for (const c of withVariants) {
        if (ctx.hints.datum && datumMatches(c, ctx.hints.datum)) {
            c.score *= 1.2
            c.reasons.push({ kind: "hint_datum" })
        }
        if (ctx.hints.srids.includes(c.srid)) {
            c.score *= 3
            c.reasons.push({ kind: "hint_srid" })
        }
    }
    for (const c of withVariants) { c.fit = SridFitOf(c) }
    const ranked = sortCandidates(withVariants)
    // Candidates examined for ambiguity (if the axis order is fixed, swapped candidates are excluded)
    const comparable = ctx.fixedAxes ? ranked.filter(c => !c.swap) : ranked
    const [top] = comparable
    // Candidates that differ only by datum (same position) do not count as "close"
    const group = (c: ScoredSridCandidate) => c.variantOf ?? SridCandidateKey(c)
    const second = top ? comparable.find(c => group(c) !== group(top)) : undefined
    // Even when the EPSG is known, it is undecided if a swapped-axis candidate of the same SRID is in the list (direction of the xy columns)
    const exact = !!top && ctx.hints.srids.includes(top.srid)
        && !(second && second.srid === top.srid && second.score >= top.score * AMBIGUOUS_RATIO)
    // The Japan Plane Rectangular Coordinate System (Heimen Chokkaku Zahyokei) and UTM (zone and axis order are not decided by the extent of points) are decided only when the reasons apply to the first one only
    const decided = !!top && SRID_DECIDING_REASONS.some(k => top.reasons.some(r => r.kind === k)
        && !comparable.some(c => group(c) !== group(top) && c.reasons.some(r => r.kind === k)))
    const ambiguous = !exact && (!top || (top.kind !== "geographic" && !decided) || top.inRegion === 0
        || (!!second && second.score >= top.score * AMBIGUOUS_RATIO))
    return { ranked, ambiguous, estimated: !exact && !ambiguous && !!top && top.kind !== "geographic" }
}

/** Whether a datum hint fits the candidate (a WGS84 hint also fits lon/lat of datums the pack lists as wgs84Equivalent: no practical difference) */
const datumMatches = (c: SridCandidate, datum: SridDatum) =>
    c.datum === datum || (datum === "wgs84" && c.kind === "geographic"
        && SridProviders().some(p => p.datums.some(d => d.id === c.datum && d.wgs84Equivalent)))

/** Highest score first. Ties: no swap first, then kind (lon/lat, plane rectangular, UTM, Web Mercator), then datum (newest first), then SRID */
const sortCandidates = (list: ScoredSridCandidate[]) => {
    const datums = datumOrder()
    return [...list].sort((a, b) =>
        b.score - a.score
        || Number(a.swap) - Number(b.swap)
        || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
        || datums.indexOf(a.datum) - datums.indexOf(b.datum)
        || a.srid - b.srid)
}

/** Whether the source values fit in the range of degrees (every point |x|, |y| <= 180; lat/lon mix-ups are included) */
export const IsDegreeValues = (points: Iterable<{ x: number, y: number }>): boolean => {
    let any = false
    for (const p of points) {
        if (!(Math.abs(p.x) <= 180 && Math.abs(p.y) <= 180)) { return false }
        any = true
    }
    return any
}

// ------------------------------------------------------------------ Municipality of an address
// Used together with the reference data (municipality boundaries). Japan-specific (municipalities and wards of designated cities); a candidate to move to the jp pack.

/**
 * How addresses are compared: NFKC, whitespace removed, and the characters of words.addressVariants of the language pack folded together (variants in how place names are written;
 * for ja_jp the small and normal forms of ga, ke and the like). The core used to hard-code this.
 */
const addressKey = (s: string, variants: Map<string, string>) => {
    const t = s.normalize("NFKC").replace(/\s+/g, "")
    return variants.size ? [...t].map(c => variants.get(c) ?? c).join("") : t
}

/**
 * Whether the address value contains the municipality (name in the reference data) that the point fell in. For a designated city the ward name is checked too (a ward of Sapporo).
 * The address need not start with the prefecture (a ward of Tokyo followed by a district name).
 */
export const AddressInMunicipality = (address: string, m: { municipality_name: string | null, ward_name: string | null }): boolean => {
    if (!m.municipality_name) { return false }
    const variants = RegionWordsOf().addressVariants
    const a = addressKey(address, variants)
    return a.includes(addressKey(m.municipality_name, variants)) && (!m.ward_name || a.includes(addressKey(m.ward_name, variants)))
}
