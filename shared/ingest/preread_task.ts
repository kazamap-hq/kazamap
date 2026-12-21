// Per-file reading of the preread (the body of the web UI Worker): reads the file header and the first part without DuckDB (pure functions of preread.ts).
// Things that need counts (rows of a CSV, features of GeoJSON, Placemarks of KML) are counted while the whole file is decompressed
// (the decompressed data is not kept; with count: false nothing is counted and only the head is read).
//
// Shared by the web UI Worker (import/preread.worker.ts, reads with File.slice) and the API child process (manager/ingest/series_preread.ts, reads files),
// so it must not depend on Node APIs, the DOM, the region pack registry, or fflate (decompression is passed in by the caller; zip.ts reads the region pack registry, so it is not used).
//
// SECURITY (untrusted zip read on the server):
// - Paths inside the zip are never used as write destinations (only the entry position and length are read; nothing is written to files).
// - The decompressed amount is counted against budget, and PrereadBudgetError is thrown when it is exceeded (the server passes UnzipLimit). Reads of only the head stop decompressing there.
// - deflateChunk is the compressed bytes handed to one decompression step (the server makes it small to keep the peak of one step low for highly compressed data).
// - If fewer bytes can be read than the entry list says (past the end of the file), PrereadTruncatedError is thrown (a forged size used to make the read never stop).

import {
    DbfHeaderBytes, DbfRecordValues, DbfTextBytes, GeoJsonFeatureCounter, KmlPlacemarkCounter, LineCounter, ReadDbfHeader, ReadGeoJsonHead,
    ReadKmlHead, ReadShpHeader, SHP_HEADER_BYTES, ScoreEncodings, ShpSamplePoints,
    type DbfHeader, type EncodingScore, type GeoJsonHead, type KmlHead, type ShpHeader,
} from "./preread"
import { DbfLdidEncoding } from "./dbf"

/**
 * An entry in a zip (position and length of the compressed data, and the method). The start of the data (after the local header) is read and passed by the caller
 * (ZipEntryDataStart of zip.ts; zip.ts reads the region pack registry, so it is not used here).
 */
export interface PrereadEntry {
    start: number
    compressedSize: number
    size: number
    /** 0 = stored, 8 = deflate */
    method: number
}

/** What to read (if entry is null, the whole file: a single file that is not a zip) */
export type PrereadTask =
    | {
        kind: "shp"
        shp: PrereadEntry
        shx: PrereadEntry | null
        dbf: PrereadEntry | null
        prj: PrereadEntry | null
        cpg: PrereadEntry | null
        /** Number of rows read from the head (representative points, values) */
        records: number
        /** Encoding candidates to score (the region pack registry is not read here, so the caller passes them) */
        encodings: string[]
    }
    | { kind: "text", entry: PrereadEntry | null, encodings: string[] }
    | { kind: "geojson", entry: PrereadEntry | null, features: number }
    /** kmz: the entry (or file) is a KMZ (zip) and the KML inside is read */
    | { kind: "kml", entry: PrereadEntry | null, kmz: boolean, points: number }

export interface PrereadShpResult {
    kind: "shp"
    header: ShpHeader | null
    /** First 100 bytes of the .shp (a header-only Shapefile is opened with DuckDB to read the SRID of the .prj and the column types) */
    shpHeaderBytes: Uint8Array | null
    /** Count known from the size of the .shx (the count when there is no .dbf) */
    shxRecords: number | null
    points: { x: number, y: number }[]
    /** Bytes of the .dbf header (to build a header-only .dbf) and the header that was read */
    dbfHeaderBytes: Uint8Array | null
    dbf: DbfHeader | null
    /** Values of the first rows (bytes per field; read after the encoding is decided) */
    values: Uint8Array[][]
    /** Encoding scored with field names and string values */
    scores: EncodingScore[]
    /** Encoding indicated by the LDID of the .dbf (DbfLdidEncoding; utf-8 if the head reads as UTF-8) */
    ldidEncoding: string | null
    prjText: string | null
    cpgText: string | null
}

export interface PrereadTextResult {
    kind: "text"
    /** The head (up to the last newline) */
    head: Uint8Array
    scores: EncodingScore[]
    /** Number of rows (an estimate from counting newlines, including the header row). null if not counted */
    lines: number | null
}

export interface PrereadGeoJsonResult {
    kind: "geojson"
    head: GeoJsonHead | null
    /** Number of features. null if not counted */
    features: number | null
}

export interface PrereadKmlResult {
    kind: "kml"
    head: KmlHead
    /** Number of Placemarks. null if not counted */
    placemarks: number | null
}

export type PrereadTaskResult = PrereadShpResult | PrereadTextResult | PrereadGeoJsonResult | PrereadKmlResult

/** The file to read (the whole zip, if it is one; length bytes from position; a read past the end may return fewer) */
export interface PrereadSource {
    readAt: (position: number, length: number) => Promise<Uint8Array>
    size: number
}

/** Decompresses deflate (wraps fflate Inflate; passes the decompressed data to onChunk; final marks the end) */
export type PrereadInflate = (onChunk: (chunk: Uint8Array) => void) => { push: (data: Uint8Array, final: boolean) => void }

/** Reads the KML entry inside from the bytes of a KMZ (zip) (how the caller reads zips; a KML over maxBytes is not read) */
export type PrereadUnzipKml = (kmz: Uint8Array, filter: (name: string, size: number) => boolean) => Record<string, Uint8Array>

/** The decompressed amount exceeded the limit (zip bomb protection on the server; budget) */
export class PrereadBudgetError extends Error {}

/** The entry (file) is shorter than the list says (a broken zip, or one with a forged size; that input fails) */
export class PrereadTruncatedError extends Error {}

export interface PrereadRunOptions {
    inflate: PrereadInflate
    unzipKml: PrereadUnzipKml
    /** Count (decompress the whole). With false only the head is read and counts are null. Default true (the screen preread) */
    count?: boolean
    /** Remaining decompressed bytes (the caller passes the same one for all files). PrereadBudgetError when exceeded. Not counted if absent */
    budget?: { remaining: number }
    /** Compressed bytes handed to one decompression step (default DEFLATE_CHUNK) */
    deflateChunk?: number
}

/** Bytes read at a time (uncompressed data) */
const STREAM_CHUNK = 4 * 1024 * 1024
/**
 * Compressed bytes read at a time. fflate Inflate decompresses everything it is given, so highly compressed data can become tens of MB in one step.
 * Many Workers run side by side, so the peak is kept low.
 */
const DEFLATE_CHUNK = 1024 * 1024
/** Lower bound of the first read when only the head is needed (do not decompress several MB for the 32 bytes of a .dbf header) */
const HEAD_FIRST_MIN = 16 * 1024
/** Number of head bytes used to score encodings (same as ENCODING_DETECT_BYTES of shared; encoding.ts reads the region pack registry, so only the value is copied) */
const ENCODING_BYTES = 256 * 1024
/** Bytes returned as the head of a CSV or TSV (for the header and a guess from the first rows) */
const TEXT_HEAD_BYTES = 1024 * 1024
/** Bytes read as the head of a GeoJSON or KML */
const GEOJSON_HEAD_BYTES = 8 * 1024 * 1024
const KML_HEAD_BYTES = 2 * 1024 * 1024
/** Upper limit of the head of a .shp that is read (stop here even if large polygon records follow) */
const SHP_HEAD_MAX = 32 * 1024 * 1024
/** Head of the .shp that is read when there is no .shx */
const SHP_HEAD_NO_SHX = 4 * 1024 * 1024
/** Upper limit of .dbf values that are read */
const DBF_HEAD_MAX = 4 * 1024 * 1024
/** First bytes read of a .dbf (the header and what scoring needs) */
const DBF_HEAD_FIRST = 64 * 1024 + ENCODING_BYTES

const concat = (chunks: Uint8Array[], max = Infinity) => {
    const total = Math.min(max, chunks.reduce((s, c) => s + c.length, 0))
    const out = new Uint8Array(total)
    let p = 0
    for (const c of chunks) {
        if (p >= total) { break }
        const part = c.subarray(0, total - p)
        out.set(part, p)
        p += part.length
    }
    return out
}

/** Up to the last newline (drops a line cut off in the middle; if everything fits, as is) */
const toLastNewline = (bytes: Uint8Array, whole: boolean) => {
    if (whole) { return bytes }
    const nl = bytes.lastIndexOf(0x0a)
    return nl > 0 ? bytes.subarray(0, nl + 1) : bytes
}

const latin1 = (b: Uint8Array) => new TextDecoder("latin1").decode(b)

/** Tool to read one file (zip): where to read from, decompression, and how the amount is counted */
const readerOf = (source: PrereadSource, options: PrereadRunOptions) => {
    const spend = (n: number) => {
        if (!options.budget) { return }
        options.budget.remaining -= n
        if (options.budget.remaining < 0) { throw new PrereadBudgetError("archive_too_large") }
    }
    /**
     * Decompresses an entry (null means the whole file) from its start and passes it to onChunk. If onChunk returns false, reading stops there
     * (the compressed amount read stops there too). first is the bytes of the first read (when only the head is needed; later reads use the usual size).
     */
    const streamEntry = async (entry: PrereadEntry | null, onChunk: (chunk: Uint8Array) => boolean | void, first?: number) => {
        const start = entry?.start ?? 0
        const length = entry ? entry.compressedSize : source.size
        let stopped = false
        const inflate = entry?.method === 8 ? options.inflate(chunk => {
            if (stopped) { return }
            spend(chunk.length)
            if (onChunk(chunk) === false) { stopped = true }
        }) : null
        const step = inflate ? options.deflateChunk ?? DEFLATE_CHUNK : STREAM_CHUNK
        for (let p = 0; p < length && !stopped;) {
            const n = Math.min(p === 0 && first ? Math.min(first, step) : step, length - p)
            const data = await source.readAt(start + p, n)
            // The entry list size is past the end of the file (a forged size): reading would continue on empty bytes and never stop, so that input fails
            if (data.length < n) { throw new PrereadTruncatedError("zip entry runs past the end of the file") }
            p += n
            if (inflate) {
                inflate.push(data, p >= length)
            } else {
                spend(data.length)
                if (onChunk(data) === false) { stopped = true }
            }
        }
    }
    /** First max bytes (the whole entry if it is shorter) */
    const headOf = async (entry: PrereadEntry | null, max: number) => {
        const chunks: Uint8Array[] = []
        let total = 0
        await streamEntry(entry, chunk => {
            chunks.push(chunk)
            total += chunk.length
            return total < max
        }, Math.max(HEAD_FIRST_MIN, max))
        return concat(chunks, max)
    }
    /** Takes the first max bytes while feeding everything to counter (both in one decompression). Without counting, only the head */
    const headAndCount = async (entry: PrereadEntry | null, max: number, counter: { push: (c: Uint8Array) => void }) => {
        if (options.count === false) { return headOf(entry, max) }
        const chunks: Uint8Array[] = []
        let total = 0
        await streamEntry(entry, chunk => {
            if (total < max) { chunks.push(chunk); total += chunk.length }
            counter.push(chunk)
        })
        return concat(chunks, max)
    }
    return { streamEntry, headOf, headAndCount }
}

const readShp = async (r: ReturnType<typeof readerOf>, task: Extract<PrereadTask, { kind: "shp" }>): Promise<PrereadTaskResult> => {
    // With a .shx, read the .shp only up to the end of the wanted row (position + length of row n in the .shx)
    let shpBytes = SHP_HEAD_NO_SHX
    if (task.shx) {
        const shx = await r.headOf(task.shx, SHP_HEADER_BYTES + 8 * task.records)
        const n = Math.floor((shx.length - SHP_HEADER_BYTES) / 8)
        if (n > 0) {
            const v = new DataView(shx.buffer, shx.byteOffset, shx.byteLength)
            const last = SHP_HEADER_BYTES + 8 * (n - 1)
            shpBytes = Math.min(SHP_HEAD_MAX, (v.getInt32(last, false) + v.getInt32(last + 4, false)) * 2 + 8)
        } else {
            shpBytes = SHP_HEADER_BYTES
        }
    }
    const shp = await r.headOf(task.shp, Math.max(SHP_HEADER_BYTES, shpBytes))
    const header = ReadShpHeader(shp)
    let dbfHeaderBytes: Uint8Array | null = null
    let dbf: ReturnType<typeof ReadDbfHeader> = null
    let values: Uint8Array[][] = []
    let ldidEncoding: string | null = null
    if (task.dbf) {
        // Usually the header (field definitions) and what scoring needs fit in one read. If not (many or long fields), read again
        let bytes = await r.headOf(task.dbf, DBF_HEAD_FIRST)
        const headerLen = DbfHeaderBytes(bytes)
        if (headerLen !== null) {
            const recordLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(10, true)
            const want = headerLen + Math.min(DBF_HEAD_MAX, Math.max(ENCODING_BYTES, recordLen * task.records))
            if (bytes.length < want && bytes.length === DBF_HEAD_FIRST) { bytes = await r.headOf(task.dbf, want) }
            dbf = ReadDbfHeader(bytes)
            if (dbf) {
                dbfHeaderBytes = bytes.slice(0, dbf.headerBytes)
                values = DbfRecordValues(bytes, dbf, task.records)
                // LDID: whether the head reads as UTF-8 tells a forgotten UTF-8 marker (the decision uses only the head)
                ldidEncoding = DbfLdidEncoding(bytes.subarray(0, dbf.headerBytes + ENCODING_BYTES))
            }
        }
    }
    const textOf = async (entry: PrereadEntry | null) => entry ? latin1(await r.headOf(entry, 4096)) : null
    return {
        kind: "shp",
        header,
        shpHeaderBytes: shp.length >= SHP_HEADER_BYTES ? shp.slice(0, SHP_HEADER_BYTES) : null,
        shxRecords: task.shx ? Math.max(0, Math.floor((task.shx.size - SHP_HEADER_BYTES) / 8)) : null,
        points: ShpSamplePoints(shp, task.records),
        dbfHeaderBytes,
        dbf,
        values,
        scores: dbf ? ScoreEncodings(DbfTextBytes(dbf, values).subarray(0, ENCODING_BYTES), task.encodings) : [],
        ldidEncoding,
        prjText: await textOf(task.prj),
        cpgText: await textOf(task.cpg),
    }
}

/** Performs one read (the web UI Worker and the API child process) */
export const RunPrereadTask = async (source: PrereadSource, task: PrereadTask, options: PrereadRunOptions): Promise<PrereadTaskResult> => {
    const r = readerOf(source, options)
    const count = options.count !== false
    switch (task.kind) {
        case "shp":
            return readShp(r, task)
        case "text": {
            const counter = new LineCounter()
            const head = await r.headAndCount(task.entry, TEXT_HEAD_BYTES, counter)
            const size = task.entry ? task.entry.size : source.size
            const scores = ScoreEncodings(head.subarray(0, ENCODING_BYTES), task.encodings)
            return { kind: "text", head: toLastNewline(head, head.length >= size), scores, lines: count ? counter.count : null }
        }
        case "geojson": {
            const counter = new GeoJsonFeatureCounter()
            const head = await r.headAndCount(task.entry, GEOJSON_HEAD_BYTES, counter)
            return { kind: "geojson", head: ReadGeoJsonHead(new TextDecoder().decode(head, { stream: true }), task.features), features: count ? counter.count : null }
        }
        case "kml": {
            const counter = new KmlPlacemarkCounter()
            let head: Uint8Array
            if (task.kmz) {
                // A KMZ is small, so it is decompressed whole and the KML inside is read (doc.kml or the first one, close to how the server chooses).
                // With a budget, the total of the KML sizes in the list (fflate never decompresses more than the list value) also counts as decompressed amount, and reading stops if exceeded
                const chunks: Uint8Array[] = []
                await r.streamEntry(task.entry, chunk => { chunks.push(chunk) })
                const budget = options.budget
                let planned = 0
                const kmls = options.unzipKml(concat(chunks), (name, size) => {
                    if (!/\.kml$/i.test(name) || name.startsWith("__MACOSX/")) { return false }
                    planned += size
                    if (budget && planned > budget.remaining) { throw new PrereadBudgetError("archive_too_large") }
                    return true
                })
                if (budget) { budget.remaining -= planned }
                const name = Object.keys(kmls).find(n => n.toLowerCase() === "doc.kml") ?? Object.keys(kmls)[0]
                const kml = name ? kmls[name] : new Uint8Array(0)
                if (count) { counter.push(kml) }
                head = kml.subarray(0, KML_HEAD_BYTES)
            } else {
                head = await r.headAndCount(task.entry, KML_HEAD_BYTES, counter)
            }
            return { kind: "kml", head: ReadKmlHead(new TextDecoder().decode(head, { stream: true }), task.points), placemarks: count ? counter.count : null }
        }
    }
}
