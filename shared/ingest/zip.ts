// List of the contents of a zip (central directory), and how to pick the target of a format inside a zip.
// Shared by the API (source.ts: checks sizes before extracting) and the web UI (preview.ts: format detection and the KMZ target).
// Reading goes through readAt (given a position and a length, returns bytes), so with a Node file or a browser File.slice
// only the list at the end is read, not the whole file.

import _ from "ansuko"
import { RasterReaders, TableReaders } from "../plugin/registry"
import { FallbackEncoding } from "./encoding"
import { WORLD_FILE_EXTENSIONS, WORLD_FILE_IMAGE_EXTENSIONS } from "./raster"
import type { ImportRasterFormat, ImportTableFormat } from "../types/import"

/** There is no central directory, or it is broken (cut off, or not a zip) */
export class ZipDirectoryError extends Error {
    constructor(message = "zip is truncated or broken (no central directory)") {
        super(message)
    }
}

/** The number of entries in the list exceeds maxEntries of ReadZipDirectoryAt (stopped before reading the list) */
export class ZipTooManyEntriesError extends ZipDirectoryError {}

/**
 * Turns a name inside a zip into a relative path (separated by "/") that may be extracted. null for those that must not be:
 * empty, a directory, containing NUL, an absolute path, a drive letter, or containing ".." ("\" counts as a separator too).
 * SECURITY (zip path traversal): extraction paths must always go through this check.
 */
export const NormalizeZipEntry = (name: string): string | null => {
    const normalized = name.replace(/\\/g, "/")
    if (!normalized || normalized.endsWith("/") || normalized.includes("\0")) { return null }
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) { return null }
    const parts = normalized.split("/").filter(p => p !== "" && p !== ".")
    if (parts.length === 0 || parts.includes("..")) { return null }
    return parts.join("/")
}

/**
 * Paths in the zip that match a pattern (`*` of the entry of a region pack scenario). `*` matches any number of characters including "/":
 * a Shift_JIS name has 0x5C in its second byte (characters such as U+5341 and U+8868), which is read as "\" and made a separator (NormalizeZipEntry),
 * so limiting it to one level would miss some (in National Land Numerical Information (Kokudo Suchi Joho) A09, a Niigata municipality name containing such a character; confirmed with real data).
 * Case is distinguished (same as pointing at a single entry).
 */
export const MatchZipEntryPattern = (pattern: string, paths: string[]): string[] => {
    const normalized = NormalizeZipEntry(pattern)
    if (!normalized) { return [] }
    const re = new RegExp(`^${normalized.split("*").map(part => _.escapeRegExp(part)).join(".*")}$`, "s")
    return paths.filter(p => re.test(p))
}

export interface ZipEntry {
    /** Name inside the zip (read with DecodeZipName; shown on the screen and the source of path) */
    name: string
    /** Name interpreted the same way as file.name of fflate (latin1 without the UTF-8 flag). Used only to match entries when extracting with fflate */
    rawName: string
    /** Relative path used for extraction (null for entries that are not extracted) */
    path: string | null
    /** Size after extraction (the value of the central directory; it can be forged, so only a guide) */
    size: number
    /** Compressed size, compression method (0 = stored, 8 = deflate), position of the local header, and encryption (for taking out a single entry with ReadZipEntryAt) */
    compressedSize: number
    method: number
    localOffset: number
    encrypted: boolean
    /** CRC-32, general purpose flags, modification time (DOS format) and the name bytes (as in the central directory; used when ZipSubsetLayout rewrites the zip) */
    crc32: number
    flags: number
    dosTime: number
    dosDate: number
    nameBytes: Uint8Array
}

/** Given a position and a length, returns the bytes of that range (shorter if it goes past the end of the file) */
export type ZipReadAt = (position: number, length: number) => Promise<Uint8Array>

const EOCD_SIG = 0x06054b50
const ZIP64_LOCATOR_SIG = 0x07064b50
const ZIP64_EOCD_SIG = 0x06064b50
const CDH_SIG = 0x02014b50
const U32_MAX = 0xffffffff

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength)
const utf8 = new TextDecoder()
const decodeStrict = (b: Uint8Array, encoding: string): string | null => {
    try {
        return new TextDecoder(encoding, { fatal: true }).decode(b)
    } catch {
        return null
    }
}
/** One byte = one character (same as fflate name interpretation; the TextDecoder "latin1" is windows-1252, which shifts 0x80..0x9F) */
const latin1 = (b: Uint8Array) => {
    let s = ""
    for (const c of b) { s += String.fromCharCode(c) }
    return s
}

/**
 * Reads a name inside a zip. With the UTF-8 flag (0x800) it is UTF-8. Without it: ASCII only means as is; readable as UTF-8 means UTF-8
 * (macOS "Compress" writes UTF-8 without setting the flag); readable with the default of the region packs (FallbackEncoding; Shift_JIS for Japan: old zips of
 * G-Spatial Information Center farmland polygons and the Japan Meteorological Agency) means that; otherwise latin1 (one byte = one character).
 * Done before the separator normalization (NormalizeZipEntry), so that 0x5C in the second byte of a Shift_JIS character (U+5341, U+8868, ...) is not read as "\" and turned into a separator.
 */
export const DecodeZipName = (bytes: Uint8Array, utf8Flag: boolean): string => {
    if (utf8Flag) { return utf8.decode(bytes) }
    if (bytes.every(c => c < 0x80)) { return latin1(bytes) }
    return decodeStrict(bytes, "utf-8") ?? decodeStrict(bytes, FallbackEncoding()) ?? latin1(bytes)
}

/**
 * Reads the central directory of a zip (the list at the end), to learn the contents and the extracted sizes before extracting.
 * ZipDirectoryError if there is no End of Central Directory at the end (cut off, or not a zip). ZIP64 is supported.
 * With maxEntries, if the entry count in the EOCD exceeds it, ZipTooManyEntriesError is thrown before the list is read
 * (an entry is at least 46 bytes, so a large zip full of empty entries would swell the heap with entry objects).
 */
export const ReadZipDirectoryAt = async (readAt: ZipReadAt, size: number, options: { maxEntries?: number } = {}): Promise<ZipEntry[]> => {
    // The EOCD is 22 bytes plus a comment (up to 65535). Search from the end
    const tailStart = Math.max(0, size - (22 + 0xffff))
    const tail = await readAt(tailStart, size - tailStart)
    const t = view(tail)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
        if (t.getUint32(i, true) === EOCD_SIG) { eocd = i; break }
    }
    if (eocd < 0) { throw new ZipDirectoryError() }
    let count = t.getUint16(eocd + 10, true)
    let cdSize = t.getUint32(eocd + 12, true)
    let cdOffset = t.getUint32(eocd + 16, true)
    if (count === 0xffff || cdSize === U32_MAX || cdOffset === U32_MAX) {
        // ZIP64: read the ZIP64 EOCD from the locator just before the EOCD
        const locator = eocd - 20
        if (locator < 0 || t.getUint32(locator, true) !== ZIP64_LOCATOR_SIG) { throw new ZipDirectoryError() }
        const z64 = await readAt(Number(t.getBigUint64(locator + 8, true)), 56)
        const z = view(z64)
        if (z64.length < 56 || z.getUint32(0, true) !== ZIP64_EOCD_SIG) { throw new ZipDirectoryError() }
        count = Number(z.getBigUint64(32, true))
        cdSize = Number(z.getBigUint64(40, true))
        cdOffset = Number(z.getBigUint64(48, true))
    }
    if (cdOffset + cdSize > size) { throw new ZipDirectoryError() }
    if (options.maxEntries !== undefined && count > options.maxEntries) { throw new ZipTooManyEntriesError(`more than ${options.maxEntries} entries`) }
    const cd = await readAt(cdOffset, cdSize)
    const c = view(cd)
    const entries: ZipEntry[] = []
    let p = 0
    for (let n = 0; n < count; n++) {
        if (p + 46 > cd.length || c.getUint32(p, true) !== CDH_SIG) { throw new ZipDirectoryError() }
        const flags = c.getUint16(p + 8, true)
        const method = c.getUint16(p + 10, true)
        const dosTime = c.getUint16(p + 12, true)
        const dosDate = c.getUint16(p + 14, true)
        const crc32 = c.getUint32(p + 16, true)
        let compressed = c.getUint32(p + 20, true)
        let uncompressed = c.getUint32(p + 24, true)
        const nameLen = c.getUint16(p + 28, true)
        const extraLen = c.getUint16(p + 30, true)
        const commentLen = c.getUint16(p + 32, true)
        let localOffset = c.getUint32(p + 42, true)
        const nameBuf = cd.subarray(p + 46, p + 46 + nameLen)
        const utf8Flag = (flags & 0x800) !== 0
        const name = DecodeZipName(nameBuf, utf8Flag)
        const rawName = utf8Flag ? name : latin1(nameBuf)
        if (uncompressed === U32_MAX || compressed === U32_MAX || localOffset === U32_MAX) {
            // ZIP64 extra (id 0x0001): only the fields that were 0xFFFFFFFF are present, in the order extracted size, compressed size, local header position
            const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen)
            const x = view(extra)
            for (let e = 0; e + 4 <= extra.length;) {
                const id = x.getUint16(e, true)
                const len = x.getUint16(e + 2, true)
                if (id === 0x0001) {
                    let q = e + 4
                    const next = () => { const v = q + 8 <= e + 4 + len ? Number(x.getBigUint64(q, true)) : null; q += 8; return v }
                    if (uncompressed === U32_MAX) { uncompressed = next() ?? uncompressed }
                    if (compressed === U32_MAX) { compressed = next() ?? compressed }
                    if (localOffset === U32_MAX) { localOffset = next() ?? localOffset }
                }
                e += 4 + len
            }
        }
        entries.push({
            name, rawName, path: NormalizeZipEntry(name), size: uncompressed, compressedSize: compressed, method, localOffset, encrypted: (flags & 1) === 1,
            crc32, flags, dosTime, dosDate, nameBytes: nameBuf.slice(),
        })
        p += 46 + nameLen + extraLen + commentLen
    }
    return entries
}

const LOCAL_HEADER_SIG = 0x04034b50

/**
 * Start of the compressed data of an entry (after the local header). Stored and deflate only (other methods and encryption are ZipDirectoryError).
 * Also used when reading by extracting from the start in order (the preread Worker).
 */
export const ZipEntryDataStart = async (readAt: ZipReadAt, entry: ZipEntry): Promise<number> => {
    if (entry.encrypted || ![0, 8].includes(entry.method)) { throw new ZipDirectoryError(`unsupported zip entry: ${entry.name}`) }
    const header = await readAt(entry.localOffset, 30)
    const h = view(header)
    if (header.length < 30 || h.getUint32(0, true) !== LOCAL_HEADER_SIG) { throw new ZipDirectoryError() }
    return entry.localOffset + 30 + h.getUint16(26, true) + h.getUint16(28, true)
}

/**
 * Takes out just one entry of a zip (in the browser preview, reads with File.slice without putting the whole zip in memory).
 * Stored and deflate only. inflate is passed by the caller (shared does not depend on fflate). An entry that exceeds maxBytes after extraction is rejected.
 */
export const ReadZipEntryAt = async (
    readAt: ZipReadAt, entry: ZipEntry, inflate: (data: Uint8Array, size: number) => Uint8Array, maxBytes = Infinity,
): Promise<Uint8Array> => {
    if (entry.size > maxBytes) { throw new ZipDirectoryError(`too large: ${entry.name}`) }
    const start = await ZipEntryDataStart(readAt, entry)
    const data = await readAt(start, entry.compressedSize)
    if (data.length < entry.compressedSize) { throw new ZipDirectoryError() }
    const out = entry.method === 0 ? data : inflate(data, entry.size)
    if (out.length > maxBytes) { throw new ZipDirectoryError(`too large: ${entry.name}`) }
    return out
}

/**
 * Takes out only the head of one entry of a zip (preview of a CSV inside a zip, without extracting the whole large CSV).
 * Reads up to maxBytes of the compressed side and extracts what could be read with inflateHead (the result may be longer than maxBytes).
 * whole is true when the whole entry was read.
 */
export const ReadZipEntryHeadAt = async (
    readAt: ZipReadAt, entry: ZipEntry, inflateHead: (data: Uint8Array) => Uint8Array, maxBytes: number,
): Promise<{ bytes: Uint8Array, whole: boolean }> => {
    const start = await ZipEntryDataStart(readAt, entry)
    const length = Math.min(entry.compressedSize, maxBytes)
    const data = await readAt(start, length)
    if (data.length < length) { throw new ZipDirectoryError() }
    return { bytes: entry.method === 0 ? data : inflateHead(data), whole: length === entry.compressedSize }
}

/** A part of the rebuilt zip: rewritten bytes, or a range of the original zip (start to end; compressed data copied as it is) */
export type ZipSubsetPart = Uint8Array | { start: number, end: number }

const ZIP64_EXTRA_ID = 0x0001

/**
 * Layout of a zip holding only the selected entries of a zip (so that only the entries needed to import the files selected in the file list are sent).
 * Compressed data is neither extracted nor recompressed, and is returned as ranges of the original zip (in the browser, a Blob joined from File.slice; nothing is put in memory).
 * Local headers and the central directory are rewritten from the values of the central directory (CRC, sizes, name, flags, time): no data descriptor (flag bit 3),
 * and the extra holds only ZIP64. Sizes and positions over 4 GB and counts over 65535 are written as ZIP64. Names stay as they are (source.entry and entries of the Plan do not change).
 * Only unencrypted stored and deflate entries (others are ZipDirectoryError; the caller sends the whole zip).
 */
export const ZipSubsetLayout = async (readAt: ZipReadAt, entries: ZipEntry[]): Promise<{ parts: ZipSubsetPart[], size: number }> => {
    const parts: ZipSubsetPart[] = []
    const central: Uint8Array[] = []
    let offset = 0
    // Local headers are read side by side (do not wait one by one for a zip with many inputs)
    const starts = await Promise.all(entries.map(e => ZipEntryDataStart(readAt, e)))
    for (const [i, entry] of entries.entries()) {
        const dataStart = starts[i]
        const zip64Sizes = entry.size >= U32_MAX || entry.compressedSize >= U32_MAX
        const zip64Offset = offset >= U32_MAX
        const zip64 = zip64Sizes || zip64Offset
        const version = zip64 ? 45 : 20
        // Drop bit 3 (data descriptor), keeping only UTF-8 (bit 11) and the deflate compression level (bits 1 and 2)
        const flags = entry.flags & 0x0806
        // Local header: for ZIP64 the sizes are in the extra (both extracted and compressed)
        const localExtra = zip64Sizes ? 20 : 0
        const local = new Uint8Array(30 + entry.nameBytes.length + localExtra)
        const l = view(local)
        l.setUint32(0, LOCAL_HEADER_SIG, true)
        l.setUint16(4, version, true)
        l.setUint16(6, flags, true)
        l.setUint16(8, entry.method, true)
        l.setUint16(10, entry.dosTime, true)
        l.setUint16(12, entry.dosDate, true)
        l.setUint32(14, entry.crc32, true)
        l.setUint32(18, zip64Sizes ? U32_MAX : entry.compressedSize, true)
        l.setUint32(22, zip64Sizes ? U32_MAX : entry.size, true)
        l.setUint16(26, entry.nameBytes.length, true)
        l.setUint16(28, localExtra, true)
        local.set(entry.nameBytes, 30)
        if (zip64Sizes) {
            const x = 30 + entry.nameBytes.length
            l.setUint16(x, ZIP64_EXTRA_ID, true)
            l.setUint16(x + 2, 16, true)
            l.setBigUint64(x + 4, BigInt(entry.size), true)
            l.setBigUint64(x + 12, BigInt(entry.compressedSize), true)
        }
        parts.push(local, { start: dataStart, end: dataStart + entry.compressedSize })
        // central directory: the ZIP64 extra holds only the overflowed fields, in the order extracted size, compressed size, position
        const overflow = [
            entry.size >= U32_MAX ? entry.size : null,
            entry.compressedSize >= U32_MAX ? entry.compressedSize : null,
            zip64Offset ? offset : null,
        ].filter((v): v is number => v !== null)
        const centralExtra = overflow.length ? 4 + overflow.length * 8 : 0
        const cdh = new Uint8Array(46 + entry.nameBytes.length + centralExtra)
        const c = view(cdh)
        c.setUint32(0, CDH_SIG, true)
        c.setUint16(4, version, true)
        c.setUint16(6, version, true)
        c.setUint16(8, flags, true)
        c.setUint16(10, entry.method, true)
        c.setUint16(12, entry.dosTime, true)
        c.setUint16(14, entry.dosDate, true)
        c.setUint32(16, entry.crc32, true)
        c.setUint32(20, Math.min(entry.compressedSize, U32_MAX), true)
        c.setUint32(24, Math.min(entry.size, U32_MAX), true)
        c.setUint16(28, entry.nameBytes.length, true)
        c.setUint16(30, centralExtra, true)
        c.setUint32(42, Math.min(offset, U32_MAX), true)
        cdh.set(entry.nameBytes, 46)
        if (overflow.length) {
            const x = 46 + entry.nameBytes.length
            c.setUint16(x, ZIP64_EXTRA_ID, true)
            c.setUint16(x + 2, overflow.length * 8, true)
            overflow.forEach((v, i) => c.setBigUint64(x + 4 + i * 8, BigInt(v), true))
        }
        central.push(cdh)
        offset += local.length + entry.compressedSize
    }
    const cdOffset = offset
    const cdSize = _.sumBy(central, b => b.length)
    parts.push(...central)
    offset += cdSize
    const zip64 = entries.length >= 0xffff || cdOffset >= U32_MAX || cdSize >= U32_MAX
    if (zip64) {
        // ZIP64 EOCD (56 bytes) and locator (20 bytes)
        const z = new Uint8Array(56 + 20)
        const v = view(z)
        v.setUint32(0, ZIP64_EOCD_SIG, true)
        v.setBigUint64(4, 44n, true)
        v.setUint16(12, 45, true)
        v.setUint16(14, 45, true)
        v.setBigUint64(24, BigInt(entries.length), true)
        v.setBigUint64(32, BigInt(entries.length), true)
        v.setBigUint64(40, BigInt(cdSize), true)
        v.setBigUint64(48, BigInt(cdOffset), true)
        v.setUint32(56, ZIP64_LOCATOR_SIG, true)
        v.setBigUint64(64, BigInt(offset), true)
        v.setUint32(72, 1, true)
        parts.push(z)
        offset += z.length
    }
    const eocd = new Uint8Array(22)
    const e = view(eocd)
    e.setUint32(0, EOCD_SIG, true)
    e.setUint16(8, zip64 ? 0xffff : entries.length, true)
    e.setUint16(10, zip64 ? 0xffff : entries.length, true)
    e.setUint32(12, zip64 ? U32_MAX : cdSize, true)
    e.setUint32(16, zip64 ? U32_MAX : cdOffset, true)
    parts.push(eocd)
    offset += eocd.length
    return { parts, size: offset }
}

// ------------------------------------------------------------------ Targets of formats inside a zip

const dirOf = (p: string) => p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""

/** Whether it is a KMZ inside a zip (the KML boundaries of e-Stat are .kmz inside a zip) */
export const IsKmzPath = (p: string) => p.toLowerCase().endsWith(".kmz")

/**
 * KML inside a KMZ (paths that may be extracted). If there is no KML but there is a .kmz, that .kmz (a KMZ made into a zip: the chosen .kmz is extracted one level only,
 * and the KML inside is chosen the way it is when nothing is specified).
 */
export const KmzEntries = (paths: string[]) => {
    const kmls = paths.filter(p => !IsMacJunk(p) && p.toLowerCase().endsWith(".kml"))
    return kmls.length > 0 ? kmls : paths.filter(p => !IsMacJunk(p) && IsKmzPath(p))
}

/**
 * Target KML of a KMZ (or a .kmz inside a zip): the specified one, or the only one, or if there are several the top-level doc.kml (the Google Earth convention).
 * null if it cannot be decided (nothing specified, or several without a doc.kml).
 */
export const PickKmzEntry = (paths: string[], entry?: string | null): string | null => {
    const kmls = KmzEntries(paths)
    if (entry) { return kmls.find(p => p === NormalizeZipEntry(entry)) ?? null }
    if (kmls.length === 1) { return kmls[0] }
    return kmls.find(p => p.toLowerCase() === "doc.kml") ?? null
}

/**
 * The .gdb inside a FileGDB zip: the directory that holds the table files (*.gdbtable) ("" if at the top level of the zip).
 * The name does not have to end with .gdb, so that both "a zip of the x.gdb folder" and "a zip of the contents of x.gdb" can be read.
 */
export const GdbEntries = (paths: string[]) =>
    [...new Set(paths.filter(p => p.toLowerCase().endsWith(".gdbtable")).map(dirOf))].sort()

/** Target .gdb of FileGDB: the specified one, or the only one. null if it cannot be decided */
export const PickGdbEntry = (paths: string[], entry?: string | null): string | null => {
    const gdbs = GdbEntries(paths)
    if (entry) {
        const normalized = NormalizeZipEntry(entry)
        return gdbs.find(g => g === normalized) ?? null
    }
    return gdbs.length === 1 ? gdbs[0] : null
}

/** Whether the file is inside that .gdb (at the top level if dir is "") */
export const IsInGdb = (gdb: string, p: string) => gdb === "" ? !p.includes("/") : p.startsWith(gdb + "/") && !p.slice(gdb.length + 1).includes("/")

/** Names of .json files not taken as GeoJSON (data descriptions and package definitions, distributed along with CSV or GeoJSON) */
const NON_DATA_JSON_NAMES = ["metadata.json", "meta.json", "manifest.json", "datapackage.json", "package.json", "catalog.json"]
/**
 * Extensions of other data (tables, shapes) whose presence in a zip means a .json is not taken as GeoJSON (the .json is a description of them, such as a CSV of designated emergency shelters).
 * .xml and .txt are often attached to GeoJSON as descriptions (metadata of National Land Numerical Information (Kokudo Suchi Joho)), so they are not listed.
 */
const OTHER_DATA_EXTENSIONS = [".csv", ".tsv", ".xlsx", ".xls", ".shp", ".gdbtable", ".kml", ".gpkg", ".parquet"]
/** Companion files macOS puts in a zip (under __MACOSX/ and names starting with "._"; excluded from the list and the preread) */
export const IsMacJunk = (p: string) => p.startsWith("__MACOSX/") || (p.split("/").at(-1) ?? "").startsWith("._")

/**
 * GeoJSON inside a GeoJSON zip, such as farmland polygons (a .json per municipality) and the related datasets of PLATEAU.
 * - If there is a .geojson, only the .geojson (a .json is taken as a description).
 * - If there is no .geojson, the .json. But if other data (OTHER_DATA_EXTENSIONS) is in the zip, none (the .json is its description),
 *   and description names (NON_DATA_JSON_NAMES) are excluded.
 * Whether a .json is GeoJSON cannot be known without looking inside, but it is decided only from the zip list (if it is not GeoJSON, reading fails).
 */
export const GeoJsonEntries = (paths: string[]) => {
    const files = paths.filter(p => !IsMacJunk(p))
    const geojson = files.filter(p => /\.geojson$/i.test(p))
    if (geojson.length > 0) { return geojson }
    const lower = files.map(p => p.toLowerCase())
    if (lower.some(p => OTHER_DATA_EXTENSIONS.some(ext => p.endsWith(ext)))) { return [] }
    return files.filter(p => /\.json$/i.test(p) && !NON_DATA_JSON_NAMES.includes((p.split("/").at(-1) ?? "").toLowerCase()))
}

/** Target of a GeoJSON zip: the specified one, or the only one. null if it cannot be decided (nothing specified, or several) */
export const PickGeoJsonEntry = (paths: string[], entry?: string | null): string | null => {
    const jsons = GeoJsonEntries(paths)
    if (entry) { return jsons.find(p => p === NormalizeZipEntry(entry)) ?? null }
    return jsons.length === 1 ? jsons[0] : null
}

/** Table text inside a zip (.csv, .tsv, .txt; the statistics of e-Stat are a .txt inside a zip) */
export const TextEntries = (paths: string[]) => paths.filter(p => !IsMacJunk(p) && /\.(csv|tsv|txt)$/i.test(p))

/**
 * Guesses the format from the contents of a zip: shapefile if there is a .shp, otherwise filegdb if there is a .gdbtable, geojson if there is GeoJSON (GeoJsonEntries),
 * kmz if there is KML or a .kmz, csv if there is table text (TextEntries; tsv if only .tsv). A .txt is often attached as a description, so it is looked at last.
 * null if unknown. A zip of a CSV with a description .json used to be judged as geojson (fixed).
 */
export const SniffZipFormat = (paths: string[]): ImportTableFormat | null => {
    // Table readers of region packs (FG-GML-....xml / .zip of Basic Map Information (Kiban Chizu Joho))
    const reader = TableReaders().find(r => r.detectArchive(paths))
    if (reader) { return reader.id as ImportTableFormat }
    const lower = paths.map(p => p.toLowerCase())
    if (lower.some(p => p.endsWith(".shp"))) { return "shapefile" }
    if (lower.some(p => p.endsWith(".gdbtable"))) { return "filegdb" }
    if (GeoJsonEntries(paths).length > 0) { return "geojson" }
    if (KmzEntries(paths).length > 0) { return "kmz" }
    const texts = TextEntries(paths)
    // If there is only a .txt and other data (xlsx, GPKG, ...) is present, the .txt is taken as its description and nothing is decided
    const onlyTxt = texts.every(p => /\.txt$/i.test(p))
    if (onlyTxt && lower.some(p => OTHER_DATA_EXTENSIONS.some(ext => p.endsWith(ext)))) { return null }
    if (texts.length > 0) { return texts.every(p => /\.tsv$/i.test(p)) ? "tsv" : "csv" }
    return null
}

// ------------------------------------------------------------------ Entries an input needs

/** Path without the extension (used for case-insensitive comparison) */
const stemLowerOf = (p: string) => p.replace(/\.[^./]*$/, "").toLowerCase()
const extLowerOf = (p: string) => /\.([^./]*)$/.exec(p)?.[1]?.toLowerCase() ?? ""

/** Extensions of the parts of a Shapefile (what GDAL reads; indexes such as .qix and .sbn are used by GDAL too, so they are included) */
const SHAPEFILE_PART_EXTENSIONS = ["shp", "shx", "dbf", "prj", "cpg", "qix", "sbn", "sbx", "qpj"]

/**
 * Parts of a Shapefile with the same name as the .shp (.shp itself, .shx, .dbf, .prj, .cpg, .qix, .sbn and the like; case-insensitive.
 * `x.shp.xml` is named `x.shp`, so it is not included). Returned in the order of paths.
 * Only the extensions of SHAPEFILE_PART_EXTENSIONS: in National Land Numerical Information (Kokudo Suchi Joho) N03 a .geojson and an .xml with the same name (each over 500 MB) sit side by side,
 * and picking by name alone used to extract them as parts of the Shapefile.
 */
export const ShapefileParts = (paths: string[], shp: string): string[] => {
    const stem = stemLowerOf(shp)
    return paths.filter(p => stemLowerOf(p) === stem && SHAPEFILE_PART_EXTENSIONS.includes(extLowerOf(p)))
}

/** World file with the same name as an image (.wld, .tfw and the like; case-insensitive; null if none) */
export const WorldFileOf = (paths: string[], image: string): string | null => {
    const stem = stemLowerOf(image)
    return paths.find(p => stemLowerOf(p) === stem && WORLD_FILE_EXTENSIONS.includes(extLowerOf(p))) ?? null
}

/** .prj with the same name as an image (a hint for the coordinate system; null if none) */
export const ImagePrjOf = (paths: string[], image: string): string | null => {
    const stem = stemLowerOf(image)
    return paths.find(p => stemLowerOf(p) === stem && extLowerOf(p) === "prj") ?? null
}

/**
 * Entries needed to read one input (a .shp, a .gdb directory or a CSV inside a zip; for a region pack reader, the kind).
 * The sender (the zip of selected entries), the preread and the API extraction use the same rules. paths are the paths in the zip that may be extracted (ZipEntry.path).
 */
export const InputEntries = (format: ImportTableFormat | ImportRasterFormat, paths: string[], input: string): string[] => {
    if (format === "shapefile") { return ShapefileParts(paths, input) }
    if (format === "filegdb") { return paths.filter(p => IsInGdb(input, p)) }
    if (format === "image_world_file" || format === "geotiff") {
        return [input, WorldFileOf(paths, input), ImagePrjOf(paths, input)].filter((p): p is string => !!p)
    }
    const reader = [...TableReaders(), ...RasterReaders()].find(r => r.id === format)
    // Region pack readers (Basic Map Information (Kiban Chizu Joho)): the input is a kind. Either one that the name tells, or a bundled zip whose contents decide the kind (taken whole)
    if (reader) { return paths.filter(p => reader.classOfName(p) === input || (reader.kind === "table" && !!reader.isBundle?.(p))) }
    return paths.includes(input) ? [input] : []
}

/**
 * How the files in a zip are divided (a row of the file list):
 * data = an input that can be imported, raster = a raster (imported separately), unsupported = a format that can be read alone but not inside a zip (gpkg, xlsx, ...),
 * not_gis = not data (readme.txt, metadata xml, ...).
 */
export type ZipInputKind = "data" | "raster" | "unsupported" | "not_gis"

export interface ZipInput {
    /** Input (path of a .shp, a .gdb directory, a CSV and the like; for a region pack reader, the kind) */
    input: string
    kind: ZipInputKind
    /** Format of data and raster (null for others) */
    format: ImportTableFormat | ImportRasterFormat | null
    /** Entries needed to read it (InputEntries; for anything other than data and raster, only itself) */
    entries: string[]
}

/** Extensions of formats that cannot be read inside a zip (readable as a single file; the user is told to drop them outside the zip) */
const UNSUPPORTED_IN_ZIP_EXTENSIONS = ["gpkg", "xlsx", "xls", "parquet", "geoparquet", "fgb", "gpx", "gml", "dxf", "topojson"]

/**
 * Splits the contents of a zip per input (the rows of the file list, and the targets of the preread). Files that belong to no input make one row each (not_gis and the like).
 * macOS companion files (__MACOSX/, ._) are not output. A .txt is a candidate for table text here (data, csv), and if the preread finds it is not a table it becomes not_gis.
 */
export const ClassifyZipInputs = (paths: string[]): ZipInput[] => {
    const files = paths.filter(p => !IsMacJunk(p))
    const used = new Set<string>()
    const out: ZipInput[] = []
    const add = (input: string, kind: ZipInputKind, format: ImportTableFormat | ImportRasterFormat | null, entries: string[]) => {
        entries.forEach(e => used.add(e))
        out.push({ input, kind, format, entries })
    }
    // Region pack readers (Basic Map Information (Kiban Chizu Joho)): one input per kind
    const tableReader = TableReaders().find(r => r.detectArchive(files))
    if (tableReader) {
        const classes = _.uniq(files.flatMap(p => tableReader.classOfName(p) ?? []))
        classes.forEach(c => add(c, "data", tableReader.id as ImportTableFormat, InputEntries(tableReader.id as ImportTableFormat, files, c)))
        files.filter(p => !used.has(p) && tableReader.isBundle?.(p)).forEach(p => add(p, "data", tableReader.id as ImportTableFormat, [p]))
    }
    const rasterReader = RasterReaders().find(r => r.detectArchive(files))
    if (rasterReader) {
        const classes = _.uniq(files.filter(p => !used.has(p)).flatMap(p => rasterReader.classOfName(p) ?? []))
        classes.forEach(c => add(c, "raster", rasterReader.id as ImportRasterFormat, InputEntries(rasterReader.id as ImportRasterFormat, files, c).filter(p => !used.has(p))))
    }
    for (const shp of files.filter(p => !used.has(p) && extLowerOf(p) === "shp")) { add(shp, "data", "shapefile", ShapefileParts(files, shp)) }
    for (const gdb of GdbEntries(files.filter(p => !used.has(p)))) { add(gdb, "data", "filegdb", InputEntries("filegdb", files, gdb)) }
    for (const image of files.filter(p => !used.has(p) && WORLD_FILE_IMAGE_EXTENSIONS.includes(extLowerOf(p)))) {
        const tiff = ["tif", "tiff"].includes(extLowerOf(image))
        if (!tiff && !WorldFileOf(files, image)) { continue }
        add(image, "raster", tiff ? "geotiff" : "image_world_file", InputEntries(tiff ? "geotiff" : "image_world_file", files, image))
    }
    const rest = files.filter(p => !used.has(p))
    // If other data (.shp and the like) is there, a .json is taken as a description (GeoJsonEntries). Looked at over everything before parts are removed
    const geojson = new Set(GeoJsonEntries(files).filter(p => !used.has(p)))
    for (const p of rest) {
        if (used.has(p)) { continue }
        const ext = extLowerOf(p)
        if (geojson.has(p)) { add(p, "data", "geojson", [p]) }
        else if (["kml", "kmz"].includes(ext)) { add(p, "data", "kmz", [p]) }
        else if (["csv", "tsv", "txt"].includes(ext)) { add(p, "data", ext === "tsv" ? "tsv" : "csv", [p]) }
        else if (UNSUPPORTED_IN_ZIP_EXTENSIONS.includes(ext)) { add(p, "unsupported", null, [p]) }
        else { add(p, "not_gis", null, [p]) }
    }
    // Align with the order in the zip (path order)
    const order = new Map(paths.map((p, i) => [p, i]))
    const at = (i: ZipInput) => Math.min(...i.entries.map(e => order.get(e) ?? Infinity))
    return _.sortBy(out, at)
}
