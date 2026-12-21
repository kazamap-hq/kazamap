/**
 * Parses a map search box input as a latitude/longitude pair. Shared by the API (GET /geocode/search) and the web UI's
 * "does this read as coordinates" pre-check. Returns null if it does not parse (the input is then looked up as an address).
 *
 * Accepted forms (full-width/half-width and case are normalized with NFKC):
 * - Decimal degrees: `35.68, 139.76`, `35.68 139.76`, `35.68/139.76`, `139.76,35.68` (longitude first if the first value exceeds 90)
 * - With hemisphere letters: `35.68N 139.76E`, `N35.68 E139.76`, `E139.76 N35.68` (the letters decide lat/lng; S and W are negative)
 * - Degrees/minutes/seconds: `35d41'12"N 139d46'E` and `N35 41 12 E139 45 0`, with a degree sign, prime marks or plain ' and " (minutes and seconds below 60)
 * Returns null when out of range (latitude +-90, longitude +-180), when there are not exactly two numbers, or when unreadable characters remain.
 *
 * Language-specific notations (for ja_jp: Japanese hemisphere words, DMS marks and the Japanese comma) are read by the pack's parseCoordinate.
 * Packs are tried in order; if none reads it, the core parser runs.
 */
import { LanguageDefsWithPackOf } from "../plugin/registry"

export interface LonLat { lng: number, lat: number }

type Hemi = "N" | "S" | "E" | "W"
type Unit = "°" | "'" | "\"" | ""
type Token =
    | { t: "n", v: number, unit: Unit }
    | { t: "h", v: Hemi }
    | { t: "sep" }
interface Group { hemi: Hemi | null, parts: { v: number, unit: Unit }[] }

/** Input -> canonical symbols (degree sign, ' minutes, " seconds; hemisphere letters N S E W) */
const normalize = (raw: string): string => raw.normalize("NFKC").trim()
    .replace(/°|º|˚/g, "°")
    .replace(/′′|''|″|”|“/g, "\"")
    .replace(/′|’|‘|`|´/g, "'")
    .replace(/[_]/g, " ")

// Whitespace is only consumed before each token (consuming it on both sides multiplies the match attempts on long runs of spaces: ReDoS risk)
const TOKEN_RE = /\s*(?:([NSEW])|(-?\d+(?:\.\d+)?)(?:\s*(°|'|"))?|([,/;]))/iy

const tokenize = (s: string): Token[] | null => {
    const out: Token[] = []
    TOKEN_RE.lastIndex = 0
    while (TOKEN_RE.lastIndex < s.length) {
        const m = TOKEN_RE.exec(s)
        if (!m || m[0] === "") { return null }
        if (m[1]) { out.push({ t: "h", v: m[1].toUpperCase() as Hemi }) } else if (m[2] !== undefined) { out.push({ t: "n", v: Number(m[2]), unit: (m[3] ?? "") as Unit }) } else { out.push({ t: "sep" }) }
    }
    return out
}

/** Tokens -> the two coordinate groups (null unless there are exactly two) */
const group = (tokens: Token[]): Group[] | null => {
    const marked = tokens.some(t => t.t === "h" || (t.t === "n" && t.unit !== ""))
    const groups: Group[] = []
    if (!marked) {
        // Unmarked decimal degrees: exactly two numbers (separators are optional)
        const nums = tokens.filter((t): t is Extract<Token, { t: "n" }> => t.t === "n")
        if (nums.length !== 2 || tokens.some(t => t.t === "h")) { return null }
        return nums.map(n => ({ hemi: null, parts: [{ v: n.v, unit: "" as Unit }] }))
    }
    let cur: Group | null = null
    for (const t of tokens) {
        if (t.t === "sep") { cur = null; continue }
        if (t.t === "h") {
            if (cur && cur.parts.length > 0 && !cur.hemi) { cur.hemi = t.v; cur = null; continue }
            cur = { hemi: t.v, parts: [] }
            groups.push(cur)
            continue
        }
        // A number with a degree mark starts a new group if the previous group already has a number
        if (!cur || (t.unit === "°" && cur.parts.length > 0) || cur.parts.length >= 3) {
            cur = { hemi: null, parts: [] }
            groups.push(cur)
        }
        cur.parts.push({ v: t.v, unit: t.unit })
    }
    return groups.length === 2 && groups.every(g => g.parts.length > 0) ? groups : null
}

/** A degrees/minutes/seconds group -> signed degrees. Only degrees may be negative; minutes and seconds must be below 60. With a hemisphere, S and W are negative */
const degrees = (g: Group): number | null => {
    let slot = 0
    const v: number[] = [0, 0, 0]
    const seen = new Set<number>()
    for (const p of g.parts) {
        const at = p.unit === "°" ? 0 : p.unit === "'" ? 1 : p.unit === "\"" ? 2 : slot
        if (at > 2 || seen.has(at) || (at > 0 && (p.v < 0 || p.v >= 60))) { return null }
        // Only the last unit may be fractional (no minutes after fractional degrees)
        if (!Number.isInteger(p.v) && at < 2 && g.parts.length > at + 1) { return null }
        seen.add(at)
        v[at] = p.v
        slot = at + 1
    }
    if (!seen.has(0)) { return null }
    const sign = v[0] < 0 ? -1 : 1
    const deg = sign * (Math.abs(v[0]) + v[1] / 60 + v[2] / 3600)
    if (g.hemi) {
        if (v[0] < 0) { return null }
        return g.hemi === "S" || g.hemi === "W" ? -deg : deg
    }
    return deg
}

/** Rounds to 1e-9 degrees (drops the error from the DMS division) */
const round9 = (n: number) => Math.round(n * 1e9) / 1e9

/** Result of a pack's parser (accepted only if finite and within latitude +-90 and longitude +-180) */
const packCoordinate = (raw: string): LonLat | null => {
    for (const { def: parse } of LanguageDefsWithPackOf(p => p.parseCoordinate ? [p.parseCoordinate] : [])) {
        const r = parse(raw)
        if (r && Number.isFinite(r.lat) && Number.isFinite(r.lng) && Math.abs(r.lat) <= 90 && Math.abs(r.lng) <= 180) { return { lng: round9(r.lng), lat: round9(r.lat) } }
    }
    return null
}

/** { lng, lat } if the input is a coordinate pair, otherwise null */
export const ParseCoordinateQuery = (raw: string): LonLat | null => {
    if (typeof raw !== "string" || raw.length > 128) { return null }
    const fromPack = packCoordinate(raw)
    if (fromPack) { return fromPack }
    const text = normalize(raw)
    // Postal codes and lot numbers (100-0001, 1-2-3) are not coordinates. A negative number may only follow a separator or whitespace
    if (/\d-\d/.test(text)) { return null }
    const tokens = tokenize(text)
    if (!tokens) { return null }
    const groups = group(tokens)
    if (!groups) { return null }
    const values = groups.map(degrees)
    if (values.some(v => v === null || !Number.isFinite(v))) { return null }
    const axisOf = (g: Group): "lat" | "lng" | null => g.hemi === "N" || g.hemi === "S" ? "lat" : g.hemi === "E" || g.hemi === "W" ? "lng" : null
    const [a, b] = groups.map(axisOf)
    let latIndex: number
    if (a && b) {
        if (a === b) { return null }
        latIndex = a === "lat" ? 0 : 1
    } else if (a || b) {
        latIndex = (a ?? b) === "lat" ? (a ? 0 : 1) : (a ? 1 : 0)
    } else {
        // No hemisphere: latitude first. If the first value exceeds +-90 and the second is within +-90, longitude first
        latIndex = Math.abs(values[0]!) > 90 && Math.abs(values[1]!) <= 90 ? 1 : 0
    }
    const lat = round9(values[latIndex]!)
    const lng = round9(values[1 - latIndex]!)
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) { return null }
    return { lng, lat }
}
