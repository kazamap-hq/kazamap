// Preread of imports: what the file header and the first part of the file tell (shape, extent, columns, counts, scores of encoding candidates).
// Shared by the web UI Worker (import/preread.worker.ts) and the API golden tests, so it must not depend on Node APIs, the DOM, or the region pack registry
// (the caller passes the encoding candidates). Things that need DuckDB (the SRID of a .prj, scoring a datum with sample points) belong to the caller; this file has pure functions only.

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength)

export type PrereadShape = "point" | "line" | "polygon"

// ------------------------------------------------------------------ Shapefile (headers of .shp and .dbf)

/** Length of the .shp header (same for .shx) */
export const SHP_HEADER_BYTES = 100

/** Shape type of .shp to a shape (same grouping as the old probeEntry, which used GDAL type names. MultiPatch (31) is null) */
const SHP_SHAPES: Record<number, PrereadShape> = {
    1: "point", 11: "point", 21: "point", 8: "point", 18: "point", 28: "point",
    3: "line", 13: "line", 23: "line",
    5: "polygon", 15: "polygon", 25: "polygon",
}

export interface ShpHeader {
    /** Shape type (the number in the .shp spec; 0 is Null Shape) */
    shapeType: number
    shape: PrereadShape | null
    /** Overall extent (source coordinates; null for an empty file or broken values) */
    bbox: [number, number, number, number] | null
}

/** Reads the .shp (.shx) header (the first 100 bytes). null if too short or the file code is wrong */
export const ReadShpHeader = (bytes: Uint8Array): ShpHeader | null => {
    if (bytes.length < SHP_HEADER_BYTES) { return null }
    const v = view(bytes)
    if (v.getInt32(0, false) !== 9994) { return null }
    const shapeType = v.getInt32(32, true)
    const box = [36, 44, 52, 60].map(o => v.getFloat64(o, true))
    const valid = box.every(Number.isFinite) && box[0] <= box[2] && box[1] <= box[3]
    return { shapeType, shape: SHP_SHAPES[shapeType] ?? null, bbox: valid ? box as ShpHeader["bbox"] : null }
}

/**
 * Representative points of the first rows of a .shp (source coordinates). A point is its own coordinate; other shapes use the center of the record extent
 * (the real scoring uses the centroid; the center is enough to score a coordinate system and estimate an extent).
 * bytes is the head of the .shp (it may be cut off; rows are read as far as they go), up to max rows. Null Shape and rows with broken values are skipped.
 */
export const ShpSamplePoints = (bytes: Uint8Array, max: number): { x: number, y: number }[] => {
    const v = view(bytes)
    const out: { x: number, y: number }[] = []
    for (let p = SHP_HEADER_BYTES; p + 12 <= bytes.length && out.length < max;) {
        const length = v.getInt32(p + 4, false) * 2
        if (length < 4) { break }
        const c = p + 8
        const type = v.getInt32(c, true)
        let x = NaN
        let y = NaN
        if ([1, 11, 21].includes(type) && c + 20 <= bytes.length) {
            x = v.getFloat64(c + 4, true)
            y = v.getFloat64(c + 12, true)
        } else if (type !== 0 && c + 36 <= bytes.length) {
            x = (v.getFloat64(c + 4, true) + v.getFloat64(c + 20, true)) / 2
            y = (v.getFloat64(c + 12, true) + v.getFloat64(c + 28, true)) / 2
        }
        if (Number.isFinite(x) && Number.isFinite(y)) { out.push({ x, y }) }
        p = c + length
    }
    return out
}

export interface DbfField {
    /** Bytes of the field name (read after the encoding is decided: DbfFieldNames) */
    nameBytes: Uint8Array
    /** Type (C, N, F, D, L, ...) */
    type: string
    length: number
    decimals: number
    /** Position in the record (counting the leading 1-byte deletion flag) */
    offset: number
}

export interface DbfHeader {
    /** Record count */
    records: number
    headerBytes: number
    recordBytes: number
    /** language driver id (byte 29) */
    ldid: number
    fields: DbfField[]
}

/** Length of the .dbf header (up to the field definitions). It is known from the first 32 bytes (null if too short) */
export const DbfHeaderBytes = (bytes: Uint8Array): number | null => bytes.length < 32 ? null : view(bytes).getUint16(8, true)

/** Reads the .dbf header (bytes holds the whole header at its start; null if too short) */
export const ReadDbfHeader = (bytes: Uint8Array): DbfHeader | null => {
    const headerBytes = DbfHeaderBytes(bytes)
    if (headerBytes === null || headerBytes < 33 || bytes.length < headerBytes) { return null }
    const v = view(bytes)
    const fields: DbfField[] = []
    let offset = 1
    for (let p = 32; p + 32 <= headerBytes && bytes[p] !== 0x0d; p += 32) {
        const raw = bytes.subarray(p, p + 11)
        const end = raw.indexOf(0)
        const length = bytes[p + 16]
        fields.push({ nameBytes: raw.subarray(0, end < 0 ? 11 : end), type: String.fromCharCode(bytes[p + 11]), length, decimals: bytes[p + 17], offset })
        offset += length
    }
    return { records: v.getUint32(4, true), headerBytes, recordBytes: v.getUint16(10, true), ldid: bytes[29], fields }
}

/** Values of each field as bytes for the records readable at the start (bytes starts at the header; a record cut off at the end is excluded; trailing spaces and NUL are removed) */
export const DbfRecordValues = (bytes: Uint8Array, header: DbfHeader, max: number): Uint8Array[][] => {
    const n = Math.min(max, header.records, Math.max(0, Math.floor((bytes.length - header.headerBytes) / Math.max(1, header.recordBytes))))
    const out: Uint8Array[][] = []
    for (let r = 0; r < n; r++) {
        const base = header.headerBytes + header.recordBytes * r
        // Skip deleted records (*)
        if (bytes[base] === 0x2a) { continue }
        out.push(header.fields.map(f => {
            let b = bytes.subarray(base + f.offset, base + f.offset + f.length)
            let end = b.length
            while (end > 0 && (b[end - 1] === 0x20 || b[end - 1] === 0)) { end-- }
            b = b.subarray(0, end)
            return b
        }))
    }
    return out
}

/** Bytes used to score encodings: field names and the values of string (C) fields (values separated by newlines) */
export const DbfTextBytes = (header: DbfHeader, values: Uint8Array[][]): Uint8Array => {
    const parts = [...header.fields.map(f => f.nameBytes), ...values.flatMap(r => r.filter((_v, i) => header.fields[i].type === "C"))]
    return joinLines(parts)
}

/** Field names (read with the given encoding) */
export const DbfFieldNames = (header: DbfHeader, encoding: string): string[] => {
    const decoder = new TextDecoder(encoding)
    return header.fields.map(f => decoder.decode(f.nameBytes))
}

const joinLines = (parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length + 1, 0))
    let p = 0
    for (const part of parts) { out.set(part, p); p += part.length; out[p++] = 0x0a }
    return out
}

// ------------------------------------------------------------------ Scores of encoding candidates

export interface EncodingScore {
    encoding: string
    /** 0 to 1 (1 means no unreadable or suspicious characters) */
    score: number
    /** Number of non-ASCII characters */
    nonAscii: number
    /** Number of unreadable bytes (U+FFFD) */
    replaced: number
    /** Number of characters that are readable but rarely appear (C1 controls, private use area, half-width katakana) */
    suspicious: number
    /** Number of half-width katakana (counted lightly in suspicious. Real half-width katakana exist, so JudgeEncoding does not count them as "another candidate has an anomaly") */
    halfwidthKana: number
}

/**
 * Half-width katakana appear a lot when EUC-JP is read as Shift_JIS, so they count as slightly suspicious. Old Japanese data also has real half-width katakana,
 * and Shift_JIS made only of half-width katakana can also be read as kanji in EUC-JP. A heavy weight would declare EUC-JP outright,
 * so the weight is light and such files are left to the user to confirm on screen.
 */
const SUSPICIOUS_WEIGHT_HALFWIDTH_KANA = 0.15
/**
 * Runs of two or more Latin symbols or accented characters also count as half suspicious.
 * Reading a 2-byte encoding (EUC-JP, Shift_JIS) or UTF-8 as a 1-byte encoding (Windows-1252) gives no unreadable bytes, just such runs.
 * In real Western text, accented characters and symbols usually appear one at a time ("Cafe" with an accent, a quoted word in curly quotes).
 */
const SUSPICIOUS_WEIGHT_LATIN_RUN = 0.5
/** Latin-1 Supplement and Latin Extended (U+00A0..U+024F), and the symbols Windows-1252 assigns to 0x80..0x9F (circumflex, small tilde, dashes, single and double curly quotes, dagger, bullet, ellipsis, per mille, angle quotes, euro, trademark) */
const isLatinSymbol = (c: number) => (c >= 0xa0 && c <= 0x24f) || c === 0x2c6 || c === 0x2dc || (c >= 0x2013 && c <= 0x203a) || c === 0x20ac || c === 0x2122

/**
 * Reads with each candidate and scores it (the first step of the preread). bytes is the head of the file (it may be cut off in the middle of a character:
 * a character cut off at the end is not counted). Sorted by score, highest first (ties keep the order of candidates).
 */
export const ScoreEncodings = (bytes: Uint8Array, candidates: string[]): EncodingScore[] => {
    const scores = candidates.flatMap((encoding, order) => {
        let decoder: TextDecoder
        try {
            decoder = new TextDecoder(encoding)
        } catch {
            return []
        }
        const text = decoder.decode(bytes, { stream: true })
        let nonAscii = 0
        let replaced = 0
        let suspicious = 0
        let halfwidthKana = 0
        /** Number of consecutive Latin symbols (from the second one on, the earlier ones are counted too) */
        let latinRun = 0
        for (const ch of text) {
            const c = ch.codePointAt(0)!
            latinRun = isLatinSymbol(c) ? latinRun + 1 : 0
            if (latinRun === 2) { suspicious += SUSPICIOUS_WEIGHT_LATIN_RUN * 2 } else if (latinRun > 2) { suspicious += SUSPICIOUS_WEIGHT_LATIN_RUN }
            if (c < 0x80) { continue }
            nonAscii++
            if (c === 0xfffd) { replaced++ }
            else if (c <= 0x9f || (c >= 0xe000 && c <= 0xf8ff)) { suspicious++ }
            else if (c >= 0xff61 && c <= 0xff9f) { suspicious += SUSPICIOUS_WEIGHT_HALFWIDTH_KANA; halfwidthKana++ }
        }
        const score = nonAscii === 0 ? 1 : Math.max(0, 1 - (replaced + suspicious) / nonAscii)
        return [{ encoding: decoder.encoding, score, nonAscii, replaced, suspicious, halfwidthKana, order }]
    })
    return scores.sort((a, b) => b.score - a.score || a.order - b.order).map(({ order: _order, ...s }) => s)
}

/** If the 1st and 2nd scores differ by this much, the choice is made with confidence (if close, the user confirms on screen) */
export const ENCODING_CONFIDENT_MARGIN = 0.2
/** If the 1st score is lower than this, it is sent to the user for confirmation even when the gap is large */
export const ENCODING_CONFIDENT_MIN = 0.9
/** Width within which the sum of suspicious weights minus the half-width katakana part counts as 0 (floating-point error) */
const ANOMALY_EPSILON = 1e-9

export interface EncodingJudgement {
    /** Recommended encoding */
    encoding: string
    /** The recommendation may be used as is (if false, the user confirms on screen) */
    confident: boolean
    scores: EncodingScore[]
}

/**
 * Decides the recommendation from the scores. ASCII only, or readable as UTF-8 (no unreadable characters): UTF-8 (other 1-byte encodings can "read" it too, but
 * non-ASCII characters lining up correctly as UTF-8 almost never happens by chance). Otherwise the 1st candidate, with confidence if it is far enough from the 2nd.
 * Even if not far, it is confident when the 1st has no unreadable or suspicious characters and every other candidate has at least one (in short files the score gap is small).
 * Half-width katakana are not counted as anomalies here (cases such as Shift_JIS half-width katakana versus EUC-JP kanji, readable both ways but giving different characters, are left to the user).
 */
export const JudgeEncoding = (scores: EncodingScore[]): EncodingJudgement | null => {
    if (scores.length === 0) { return null }
    const utf8 = scores.find(s => s.encoding === "utf-8")
    if (scores.every(s => s.nonAscii === 0) || (utf8 && utf8.nonAscii > 0 && utf8.replaced === 0)) {
        return { encoding: "utf-8", confident: true, scores }
    }
    const [best, second] = scores.filter(s => s.encoding !== "utf-8" || s.replaced === 0)
    if (!best) { return { encoding: scores[0].encoding, confident: false, scores } }
    const anomalies = (s: EncodingScore) => s.replaced + s.suspicious - s.halfwidthKana * SUSPICIOUS_WEIGHT_HALFWIDTH_KANA > ANOMALY_EPSILON
    const confident = best.score >= ENCODING_CONFIDENT_MIN && (!second || best.score - second.score >= ENCODING_CONFIDENT_MARGIN
        || (!anomalies(best) && best.halfwidthKana === 0 && scores.every(s => s === best || anomalies(s))))
    return { encoding: best.encoding, confident, scores }
}

// ------------------------------------------------------------------ Table text (CSV, TSV)

/** Counts lines (fed while decompressing; a last line without a newline counts as a line; newlines inside quotes count too, so it is an estimate) */
export class LineCounter {
    private lines = 0
    private last = -1

    push(chunk: Uint8Array) {
        if (chunk.length === 0) { return }
        for (let i = chunk.indexOf(0x0a); i >= 0; i = chunk.indexOf(0x0a, i + 1)) { this.lines++ }
        this.last = chunk[chunk.length - 1]
    }

    get count() { return this.lines + (this.last !== -1 && this.last !== 0x0a ? 1 : 0) }
}

/** Delimiter candidates (a .txt is decided by its contents; close to what DuckDB read_csv guesses) */
const DELIMITERS = [",", "\t", ";", "|"]

/**
 * Guesses the delimiter of table text: the one for which every non-empty line of the first lines has the same number (at least 1) of delimiters; quoted parts are not counted.
 * null if undecided (not a table, such as readme.txt).
 */
export const SniffDelimiter = (text: string): string | null => {
    const lines = text.split(/\r?\n/).filter(l => l.trim() !== "").slice(0, 20)
    if (lines.length === 0) { return null }
    for (const d of DELIMITERS) {
        const counts = lines.map(l => ParseDelimited(l, d, 1)[0]?.length ?? 1)
        if (counts[0] > 1 && counts.every(c => c === counts[0])) { return d }
    }
    // With a single line, or an uneven number of columns (a title line above the header), the delimiter that appears most
    const best = DELIMITERS.map(d => ({ d, n: lines.filter(l => (ParseDelimited(l, d, 1)[0]?.length ?? 1) > 1).length })).sort((a, b) => b.n - a.n)[0]
    return best.n >= Math.ceil(lines.length / 2) ? best.d : null
}

/** Splits delimited text into rows and columns (RFC 4180 quoting; up to max rows; a last line without a newline is included) */
export const ParseDelimited = (text: string, delimiter: string, max: number): string[][] => {
    const rows: string[][] = []
    let row: string[] = []
    let cell = ""
    let quoted = false
    for (let i = 0; i < text.length && rows.length < max; i++) {
        const ch = text[i]
        if (quoted) {
            if (ch === "\"") {
                if (text[i + 1] === "\"") { cell += "\""; i++ } else { quoted = false }
            } else {
                cell += ch
            }
        } else if (ch === "\"" && cell === "") {
            quoted = true
        } else if (ch === delimiter) {
            row.push(cell)
            cell = ""
        } else if (ch === "\n" || ch === "\r") {
            if (ch === "\r" && text[i + 1] === "\n") { i++ }
            row.push(cell)
            rows.push(row)
            row = []
            cell = ""
        } else {
            cell += ch
        }
    }
    if (rows.length < max && (cell !== "" || row.length > 0)) { row.push(cell); rows.push(row) }
    return rows
}

// ------------------------------------------------------------------ GeoJSON

/**
 * Counts GeoJSON features (fed while decompressing): the number of objects in the "features" array of the top-level object.
 * Brackets inside strings are not counted. It looks at raw bytes (the second and later bytes of UTF-8 never collide with ASCII symbols).
 */
export class GeoJsonFeatureCounter {
    private depth = 0
    private inString = false
    private escaped = false
    /** The last string read in the top-level object (a key candidate; a long one is cut) */
    private key = ""
    private capturing = false
    private inFeatures = false
    count = 0

    push(chunk: Uint8Array) {
        for (let i = 0; i < chunk.length; i++) {
            const c = chunk[i]
            if (this.inString) {
                if (this.escaped) { this.escaped = false }
                else if (c === 0x5c) { this.escaped = true }
                else if (c === 0x22) { this.inString = false; this.capturing = false }
                else if (this.capturing && this.key.length < 16) { this.key += String.fromCharCode(c) }
                continue
            }
            if (c === 0x22) {
                this.inString = true
                this.capturing = this.depth === 1
                if (this.capturing) { this.key = "" }
            } else if (c === 0x7b || c === 0x5b) {
                if (c === 0x5b && this.depth === 1 && this.key === "features") { this.inFeatures = true }
                if (c === 0x7b && this.inFeatures && this.depth === 2) { this.count++ }
                this.depth++
            } else if (c === 0x7d || c === 0x5d) {
                this.depth--
                if (this.depth === 1 && this.inFeatures) { this.inFeatures = false }
            }
        }
    }
}

export interface GeoJsonHead {
    /** EPSG of the crs member (RFC 7946 allows only 4326; old GeoJSON has crs). null if there is no crs or it cannot be read (the caller assumes 4326 from the value range) */
    srid: number | null
    /** Property keys of the first feature (in order of appearance) with the value types (number, string, boolean, object; mixed means string) */
    columns: { name: string, type: "number" | "string" | "boolean" | "object" }[]
    /** Values of the first feature (as display strings) */
    rows: (string | null)[][]
    shape: PrereadShape | null
    /** Representative point of the first feature (the first coordinate) */
    points: { x: number, y: number }[]
}

const GEOJSON_SHAPES: Record<string, PrereadShape> = {
    Point: "point", MultiPoint: "point", LineString: "line", MultiLineString: "line", Polygon: "polygon", MultiPolygon: "polygon",
}

/** EPSG number ("urn:ogc:def:crs:EPSG::6668", "EPSG:6668"; CRS84 is 4326). null if unknown */
export const EpsgOfCrsName = (name: string): number | null => {
    if (/CRS84$/i.test(name)) { return 4326 }
    const m = /EPSG:{1,2}(?:[\d.]*:)?(\d+)$/i.exec(name.trim())
    return m ? Number(m[1]) : null
}

const firstCoordinate = (c: unknown): [number, number] | null => {
    if (!Array.isArray(c)) { return null }
    if (typeof c[0] === "number" && typeof c[1] === "number") { return [c[0], c[1]] }
    for (const x of c) { const p = firstCoordinate(x); if (p) { return p } }
    return null
}

/** Reads up to max features from the head of a GeoJSON (it may be cut off; a feature cut off at the end is excluded). null if no features array is found */
export const ReadGeoJsonHead = (text: string, max: number): GeoJsonHead | null => {
    const start = /"features"\s*:\s*\[/.exec(text)
    if (!start) { return null }
    // Top-level crs (usually before features; one written after is picked up if it is within what was read). Both the name form and the old-spec EPSG number form ("type": "EPSG", "properties": { "code": 6677 })
    const crsName = /"crs"\s*:\s*\{[^{}]*"properties"\s*:\s*\{[^{}]*"name"\s*:\s*"([^"]+)"/.exec(text)?.[1]
    const crsCode = /"crs"\s*:\s*\{[^{}]*"properties"\s*:\s*\{[^{}]*"code"\s*:\s*"?(\d+)"?/.exec(text)?.[1]
    const features: { properties?: Record<string, unknown> | null, geometry?: { type?: string, coordinates?: unknown, geometries?: unknown } | null }[] = []
    let depth = 0
    let inString = false
    let escaped = false
    let objStart = -1
    for (let i = start.index + start[0].length; i < text.length && features.length < max; i++) {
        const ch = text[i]
        if (inString) {
            if (escaped) { escaped = false } else if (ch === "\\") { escaped = true } else if (ch === "\"") { inString = false }
            continue
        }
        if (ch === "\"") { inString = true }
        else if (ch === "{" || ch === "[") { if (depth === 0 && ch === "{") { objStart = i } depth++ }
        else if (ch === "}" || ch === "]") {
            depth--
            if (depth < 0) { break }
            if (depth === 0 && ch === "}" && objStart >= 0) {
                try { features.push(JSON.parse(text.slice(objStart, i + 1))) } catch { /* skip a broken feature */ }
                objStart = -1
            }
        }
    }
    const types = new Map<string, GeoJsonHead["columns"][number]["type"]>()
    for (const f of features) {
        for (const [k, v] of Object.entries(f.properties ?? {})) {
            const t = typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : v !== null && typeof v === "object" ? "object" : "string"
            if (v === null || v === undefined) { if (!types.has(k)) { types.set(k, "string") } continue }
            const was = types.get(k)
            types.set(k, was === undefined || was === t ? t : "string")
        }
    }
    const columns = [...types].map(([name, type]) => ({ name, type }))
    const shapes = new Set(features.map(f => GEOJSON_SHAPES[f.geometry?.type ?? ""] ?? null).filter(s => s !== null))
    return {
        srid: (crsName ? EpsgOfCrsName(crsName) : null) ?? (crsCode ? Number(crsCode) : null),
        columns,
        rows: features.map(f => columns.map(c => {
            const v = f.properties?.[c.name]
            return v === null || v === undefined ? null : typeof v === "object" ? JSON.stringify(v) : String(v)
        })),
        shape: shapes.size === 1 ? [...shapes][0] : null,
        points: features.flatMap(f => { const p = firstCoordinate(f.geometry?.coordinates); return p ? [{ x: p[0], y: p[1] }] : [] }),
    }
}

// ------------------------------------------------------------------ KML

/** Counts KML features (<Placemark), fed while decompressing; names split across chunk boundaries are counted too. Tag names are ASCII, so bytes are compared as they are */
export class KmlPlacemarkCounter {
    private static readonly TAG = Array.from("<Placemark", ch => ch.charCodeAt(0))
    /** Tail of the previous chunk, waiting for the rest of the name */
    private tail = new Uint8Array(0)
    count = 0

    push(chunk: Uint8Array) {
        const tag = KmlPlacemarkCounter.TAG
        const s = this.tail.length ? concatBytes(this.tail, chunk) : chunk
        this.tail = new Uint8Array(0)
        for (let i = s.indexOf(0x3c); i >= 0; i = s.indexOf(0x3c, i + 1)) {
            if (i + tag.length >= s.length) {
                // In the middle of a name, or the next character is not there yet: look at it in the next chunk
                this.tail = s.slice(i)
                break
            }
            let k = 1
            while (k < tag.length && s[i + k] === tag[k]) { k++ }
            if (k === tag.length && [0x3e, 0x20, 0x09, 0x0d, 0x0a, 0x2f].includes(s[i + k])) { this.count++ }
        }
    }
}

const concatBytes = (a: Uint8Array, b: Uint8Array) => {
    const out = new Uint8Array(a.length + b.length)
    out.set(a)
    out.set(b, a.length)
    return out
}

export interface KmlHead {
    /** Name and description, and the ExtendedData columns (name of SimpleData and Data) */
    columns: string[]
    shape: PrereadShape | null
    points: { x: number, y: number }[]
}

/** Reads columns, shapes and coordinates from the head of a KML (it may be cut off; KML is always lon/lat, that is 4326) */
export const ReadKmlHead = (text: string, maxPoints: number): KmlHead => {
    const names = new Set<string>(["Name", "Description"])
    for (const m of text.matchAll(/<(?:SimpleData|Data)\s+name\s*=\s*"([^"]+)"/g)) { names.add(m[1]) }
    // LinearRing is the ring of a Polygon, so it is not counted (a mix of Polygon and LineString means mixed = null)
    const kinds = new Set<PrereadShape>()
    for (const m of text.matchAll(/<(Point|LineString|Polygon)[\s>]/g)) { kinds.add(m[1] === "Point" ? "point" : m[1] === "Polygon" ? "polygon" : "line") }
    const points: { x: number, y: number }[] = []
    for (const m of text.matchAll(/<coordinates>\s*([-\d.eE+]+)\s*,\s*([-\d.eE+]+)/g)) {
        if (points.length >= maxPoints) { break }
        const x = Number(m[1])
        const y = Number(m[2])
        if (Number.isFinite(x) && Number.isFinite(y)) { points.push({ x, y }) }
    }
    return { columns: [...names], shape: kinds.size === 1 ? [...kinds][0] : null, points }
}

// ------------------------------------------------------------------ Extent

/** Extent of points (null if there are no points) */
export const BBoxOfPoints = (points: { x: number, y: number }[]): [number, number, number, number] | null => {
    if (points.length === 0) { return null }
    let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity]
    for (const p of points) { w = Math.min(w, p.x); s = Math.min(s, p.y); e = Math.max(e, p.x); n = Math.max(n, p.y) }
    return [w, s, e, n]
}
