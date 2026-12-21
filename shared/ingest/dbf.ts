// Rebuilds the strings of a dBASE (.dbf) file from any character encoding into UTF-8. Shared by the API and the web UI (no Node APIs).
//
// The GDAL bundled with DuckDB spatial is built without iconv, so a CP932 .dbf cannot be read even with the ENCODING open option.
// This module converts the file to UTF-8 before it is passed to DuckDB, together with a .cpg ("UTF-8") that tells DuckDB to read it so.
// dBASE fields have a fixed length, so string (C) fields are widened to the maximum UTF-8 byte length (limit 254).
// Field names are limited to 10 bytes. A name that does not fit in UTF-8 (e.g. a Japanese name meaning "municipality code"; cut to
// 10 bytes it would collide with "municipality name") gets a temporary name (kz_f1 ...), and a rename table (renames) is returned.
// DbfRenameSql (SELECT * RENAME) restores the original names when reading.
// A candidate for a Rust replacement later (it currently loads the whole file into memory).

const encoder = new TextEncoder()

/**
 * Language driver id in the dBASE header (byte 29, LDID) to a TextDecoder label. The same mapping as GDAL (the LDID table of ogrshapelayer),
 * limited to what TextDecoder can read (DOS code pages such as 437 and 850 cannot be read, so they are not listed).
 * GDAL treats 0x57 as ISO-8859-1 (the same table as windows-1252 in TextDecoder). US WBD Shapefiles have no .cpg and use 0x57.
 */
const LDID_ENCODINGS: Record<number, string> = {
    0x03: "windows-1252", 0x04: "macintosh", 0x13: "shift_jis", 0x26: "ibm866",
    0x4d: "gbk", 0x4e: "euc-kr", 0x4f: "big5", 0x50: "windows-874",
    0x57: "windows-1252", 0x58: "windows-1252", 0x59: "windows-1252",
    0x65: "ibm866", 0x78: "big5", 0x79: "euc-kr", 0x7a: "gbk", 0x7b: "shift_jis", 0x7c: "windows-874",
    0x96: "x-mac-cyrillic",
    0xc8: "windows-1250", 0xc9: "windows-1251", 0xca: "windows-1254", 0xcb: "windows-1253", 0xcc: "windows-1257",
}

/**
 * Encoding (TextDecoder name) indicated by the LDID of the .dbf header. null for 0 (unspecified), an unknown value, or a short header.
 * Used when there is no .cpg (a .cpg wins when present, same order as GDAL).
 * Some files keep the default LDID of the software that wrote them (such as 0x57) while the contents are UTF-8 and the .cpg was forgotten.
 * So if the record part reads as UTF-8, UTF-8 is returned (a real Windows-1252 or Shift_JIS non-ASCII string almost never reads as UTF-8,
 * and for ASCII-only data both give the same result).
 */
export const DbfLdidEncoding = (dbf: Uint8Array): string | null => {
    if (dbf.length < 32) { return null }
    const encoding = LDID_ENCODINGS[dbf[29]]
    if (!encoding) { return null }
    const headerLen = new DataView(dbf.buffer, dbf.byteOffset, dbf.byteLength).getUint16(8, true)
    try {
        // stream: when only the head of the file is passed (preread), a character cut at the end is not counted as unreadable
        new TextDecoder("utf-8", { fatal: true }).decode(dbf.subarray(Math.min(headerLen, dbf.length)), { stream: true })
        return "utf-8"
    } catch {
        return encoding
    }
}

/** Maximum length of a dBASE string field */
const DBF_CHAR_MAX = 254
/** Maximum length of a field name (bytes) */
const DBF_NAME_MAX = 10

/** Temporary field name in the rebuilt .dbf to the original name */
export interface DbfFieldRename {
    /** Temporary name written in the .dbf (kz_f1 ...; at most 10 bytes) */
    dbf: string
    /** Original name (UTF-8) */
    name: string
}

export interface TranscodeDbfResult {
    data: Uint8Array
    /** Field names that do not fit in 10 bytes as UTF-8 (given temporary names). DbfRenameSql restores the original names when reading */
    renames: DbfFieldRename[]
    /** Number of values clipped because they exceed 254 bytes (never cut in the middle of a character) */
    truncated: number
    /**
     * Whether string values or field names contained non-ASCII bytes. If not, the rebuilt file has the same contents and no "converted" notice is shown
     * (e.g. National Land Numerical Information (Kokudo Suchi Joho) A09 has numeric columns only).
     */
    nonAscii: boolean
}

/** Clips UTF-8 bytes to at most max bytes without cutting a character */
const truncateUtf8Bytes = (bytes: Uint8Array, max: number): Uint8Array => {
    if (bytes.length <= max) { return bytes }
    let end = max
    // Never cut at a continuation byte (10xxxxxx)
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) { end-- }
    return bytes.subarray(0, end)
}

interface Field {
    name: Uint8Array
    type: number
    len: number
    dec: number
    offset: number
    newLen: number
}

/**
 * Rebuilds a .dbf from encoding (a TextDecoder label) into UTF-8.
 * Fields other than strings (C) (numbers, dates, logicals) are ASCII and are copied as they are. Field names are converted too
 * (those over 10 bytes get temporary names and go to renames).
 */
export const TranscodeDbf = (src: Uint8Array, encoding: string): TranscodeDbfResult => {
    const decoder = new TextDecoder(encoding)
    const view = new DataView(src.buffer, src.byteOffset, src.byteLength)
    const nRecords = view.getUint32(4, true)
    const headerLen = view.getUint16(8, true)
    const recordLen = view.getUint16(10, true)
    if (headerLen > src.length || headerLen + recordLen * nRecords > src.length) {
        throw new Error("dbf is truncated")
    }

    const fields: Field[] = []
    let offset = 1 // The first byte of each record is the deletion flag
    for (let p = 32; p + 32 <= headerLen && src[p] !== 0x0d; p += 32) {
        const raw = src.subarray(p, p + 11)
        const end = raw.indexOf(0)
        const len = src[p + 16]
        fields.push({ name: raw.subarray(0, end < 0 ? 11 : end), type: src[p + 11], len, dec: src[p + 17], offset, newLen: len })
        offset += len
    }
    const C = "C".charCodeAt(0)
    const hasNonAscii = (bytes: Uint8Array) => bytes.some(b => b >= 0x80)
    let nonAscii = fields.some(f => hasNonAscii(f.name))

    // Convert values to UTF-8 (string fields only). All of them are held first to decide the widened length
    let truncated = 0
    const values: Uint8Array[][] = new Array(nRecords)
    for (let r = 0; r < nRecords; r++) {
        const base = headerLen + recordLen * r
        values[r] = fields.map(f => {
            const bytes = src.subarray(base + f.offset, base + f.offset + f.len)
            if (f.type !== C) { return bytes }
            nonAscii ||= hasNonAscii(bytes)
            const utf8 = encoder.encode(decoder.decode(bytes).replace(/[ \0]+$/, ""))
            if (utf8.length > DBF_CHAR_MAX) { truncated++ }
            const fitted = truncateUtf8Bytes(utf8, DBF_CHAR_MAX)
            f.newLen = Math.max(f.newLen, fitted.length)
            return fitted
        })
    }
    const { names, renames } = transcodeFieldNames(fields.map(f => decoder.decode(f.name)))

    const newHeaderLen = 32 + 32 * fields.length + 1
    const newRecordLen = 1 + fields.reduce((s, f) => s + f.newLen, 0)
    const out = new Uint8Array(newHeaderLen + newRecordLen * nRecords + 1)
    const ov = new DataView(out.buffer)
    out.set(src.subarray(0, 32), 0)
    ov.setUint16(8, newHeaderLen, true)
    ov.setUint16(10, newRecordLen, true)
    out[29] = 0 // Clear the language driver id (the .cpg decides)
    fields.forEach((f, i) => {
        const p = 32 + 32 * i
        out.set(names[i], p)
        out[p + 11] = f.type
        out[p + 16] = f.newLen
        out[p + 17] = f.dec
    })
    out[newHeaderLen - 1] = 0x0d
    for (let r = 0; r < nRecords; r++) {
        let p = newHeaderLen + newRecordLen * r
        out[p++] = src[headerLen + recordLen * r] // Deletion flag
        values[r].forEach((bytes, i) => {
            out.fill(0x20, p, p + fields[i].newLen)
            out.set(bytes, p)
            p += fields[i].newLen
        })
    }
    out[out.length - 1] = 0x1a
    return { data: out, renames, truncated, nonAscii }
}

/**
 * Converts field names to UTF-8. A name that does not fit in 10 bytes gets a temporary name (kz_f<number>, never colliding with other names),
 * and the rename table is returned. Cutting would make "municipality code" and "municipality name" the same truncated name,
 * and DuckDB cannot read the file (duplicate column name).
 */
const transcodeFieldNames = (decoded: string[]): { names: Uint8Array[], renames: DbfFieldRename[] } => {
    const utf8 = decoded.map(n => encoder.encode(n))
    const used = new Set(decoded.filter((_n, i) => utf8[i].length <= DBF_NAME_MAX))
    const renames: DbfFieldRename[] = []
    const names = utf8.map((bytes, i) => {
        if (bytes.length <= DBF_NAME_MAX) { return bytes }
        let alt = `kz_f${i + 1}`
        for (let k = 1; used.has(alt); k++) { alt = `kz_f${i + 1}_${k}` }
        used.add(alt)
        renames.push({ dbf: alt, name: decoded[i] })
        return encoder.encode(alt)
    })
    return { names, renames }
}

/**
 * Wraps a read (an ST_Read to put in a FROM clause) and restores the original field names (DuckDB SELECT * RENAME; column order does not change).
 * Returns read as is when there are no renames.
 */
export const DbfRenameSql = (read: string, renames: DbfFieldRename[]): string => {
    if (renames.length === 0) { return read }
    const ident = (s: string) => `"${s.replaceAll("\"", "\"\"")}"`
    return `(SELECT * RENAME (${renames.map(r => `${ident(r.dbf)} AS ${ident(r.name)}`).join(", ")}) FROM ${read})`
}
