import { WriteStream, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"
import { Transform } from "node:stream"
import { finished, pipeline } from "node:stream/promises"
import { createInflateRaw } from "node:zlib"
import { Unzip, UnzipInflate } from "fflate"
import { DetectEncoding, ENCODING_DETECT_BYTES, IsUtf8, NormalizeEncoding } from "kazamap-shared/ingest/encoding"
import { type DbfFieldRename, DbfLdidEncoding, TranscodeDbf } from "kazamap-shared/ingest/dbf"
import { TableReaderOf } from "kazamap-shared/plugin/registry"
import type { ReaderDef, TableReaderDef } from "kazamap-shared/plugin/types"
import { ImportTableFormat, ImportTablePlan, InputReadPlan } from "kazamap-shared/types/import"
import {
    GdbEntries, GeoJsonEntries, IsInGdb, IsKmzPath, KmzEntries, MatchZipEntryPattern, NormalizeZipEntry, PickGdbEntry, PickGeoJsonEntry, PickKmzEntry, ReadZipDirectoryAt, ShapefileParts, TextEntries, ZipDirectoryError,
    type ZipEntry,
} from "kazamap-shared/ingest/zip"
import { IngestError } from "./error"

// Import preprocessing: turns a file into a form DuckDB / GDAL can read before it is given to DuckDB.
// - CSV / TSV: if not UTF-8, a UTF-8 converted file is made (DuckDB's encodings extension is not bundled; the same TextDecoder table as the browser is used)
// - Shapefile (zip): unpacked, the .dbf is rebuilt as UTF-8 and a .cpg (UTF-8) is added (the bundled GDAL has no iconv).
//   Field names that do not fit in 10 bytes get temporary names, and the mapping is put next to the .shp (SHAPEFILE_RENAMES_EXT). read.ts wraps ST_Read to restore the original names
// - A zip of CSV / TSV (Japan Post KEN_ALL etc.): only the target file is unpacked, then handled like a CSV
// - KMZ: only one KML inside is unpacked. FileGDB (zip): only the inside of the target .gdb is unpacked
// - Region pack format readers (Basic Map Information (Kiban Chizu Joho)): only the files of the chosen class are unpacked (a zip inside a zip, up to one level),
//   and the GDAL schema (.gfs) the reader makes is written next to them. read.ts UNIONs the per-mesh files.
//   Zip handling (splitting classes by name, opening bundled zips) is in the core; how to tell classes and the schema come from the reader definition (ReaderDef)
// An import can have several files (a zip per prefecture in a scenario). Each one is prepared in its own directory.
// Every file made is inside the import's temp directory (workDir). DuckDB cannot read outside this directory (allowed_directories).

export interface PreparedSource {
    /** The path given to DuckDB */
    path: string
    /** When several files are read from one import source (per-mesh GMLs of Basic Map Information (Kiban Chizu Joho); path is the first of them) */
    paths?: string[]
    /** The original encoding (only when converted; a normalized name) */
    transcodedFrom: string | null
    /** Number of values truncated when the .dbf was rebuilt */
    truncatedValues: number
}

/** One file to preprocess (entry is the target inside a zip: the Plan's source.entry for an upload, a fixed name for a scenario) */
export interface SourceFile {
    path: string
    entry?: string
    /** The ABR position reference (_pos) file (read.ts joins it with the body) */
    part?: "pos"
    /** One of source.layers (a GDAL layer, or a class of a region pack reader). If absent, source.layer */
    layer?: string
    /** The name put in kz_source (a value of source.entries / source.layers) */
    label?: string
    /**
     * entry is a `*` pattern (only an entry in a scenario definition; the Plan's source.entry stays a name that points at one thing). Every matching .shp is unpacked and becomes
     * several files of one import source (PreparedSource.paths) (the per-municipality Shapefiles of National Land Numerical Information (Kokudo Suchi Joho) A09)
     */
    entryPattern?: boolean
}

/**
 * Turns the input of a Plan's source (upload, URL) into a list of files to import. With source.entries / source.layers it is one per input
 * (the same file is preprocessed per input; PrepareSource's index separates the unpack destinations)
 */
export const SourceInputs = (plan: ImportTablePlan, filePath: string): SourceFile[] => {
    const source = plan.source.type === "upload" || plan.source.type === "url" ? plan.source : null
    if (source?.entries) { return source.entries.map(entry => ({ path: filePath, entry, label: entry })) }
    if (source?.layers) { return source.layers.map(layer => ({ path: filePath, entry: source.entry, layer, label: layer })) }
    return [{ path: filePath, entry: source?.entry }]
}

/**
 * Inputs of an upload (SourceInputs). When there are several uploaded files (a zip cut out with only the entries chosen from a zip, plus the zips added later),
 * for each input (source.entries, source.entry; a path inside the zip) it picks the zip that has it. All of them are cut from the same original zip, so the paths do not collide
 * (if the same path is in two, the earlier one). The component files of a Shapefile are sent in the same zip as the .shp (the web UI cuts them with InputEntries in shared/ingest/zip.ts).
 * A Plan whose inputs are not decided by entries (source.layers, source.layer, no entry) uses only one file
 */
export const UploadSourceInputs = async (plan: ImportTablePlan, filePaths: string[]): Promise<SourceFile[]> => {
    if (filePaths.length <= 1) { return SourceInputs(plan, filePaths[0]) }
    const source = plan.source.type === "upload" ? plan.source : null
    if (!source || source.layers || source.layer || !(source.entries || source.entry)) {
        throw new IngestError("unsupported_source", "several uploads need source.entries or source.entry")
    }
    const listings = await Promise.all(filePaths.map(async p => new Set((await ReadZipDirectory(p)).flatMap(e => e.path ?? []))))
    const fileOf = (entry: string) => {
        const normalized = NormalizeZipEntry(entry)
        const i = normalized === null ? -1 : listings.findIndex(l => l.has(normalized))
        if (i < 0) { throw new IngestError("read_failed", `entry not found: ${entry}`) }
        return filePaths[i]
    }
    return SourceInputs(plan, filePaths[0]).map(f => ({ ...f, path: f.entry ? fileOf(f.entry) : f.path }))
}

/**
 * Parent -> child: at intake, checks whether a zip among several uploaded files has the Plan's input (UploadSourceInputs).
 * The zip's central directory is read all the way to the file size at once, so it is not read in the api's own memory
 */
export interface ChildUploadInputsInput {
    type: "upload_inputs"
    plan: ImportTablePlan
    paths: string[]
    /** The import's temp directory (the base for removing paths from error messages; ToReadError) */
    workDir: string
}

/** Child -> parent */
export interface ChildUploadInputsResult {
    inputs: number
}

/** Normalizes the Plan's encoding (unsupported_encoding if it cannot be handled) */
const planEncoding = (plan: ImportTablePlan): string | null => {
    if (!plan.encoding) { return null }
    const encoding = NormalizeEncoding(plan.encoding)
    if (!encoding) {
        throw new IngestError("unsupported_encoding", plan.encoding)
    }
    return encoding
}

/** Detects a text file's encoding from the head (if it cannot be read as UTF-8, the region pack default; the same as the screen's preview) */
const detectTextEncoding = async (file: string): Promise<string> => {
    const handle = await open(file, "r")
    try {
        const buffer = Buffer.alloc(ENCODING_DETECT_BYTES)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        return DetectEncoding(buffer.subarray(0, bytesRead))
    } finally {
        await handle.close()
    }
}

/** Converts a text file from encoding to UTF-8 and writes it (as a stream; the whole is not held in memory) */
const transcodeTextFile = async (src: string, dest: string, encoding: string, signal: AbortSignal) => {
    const decoder = new TextDecoder(encoding)
    await pipeline(
        createReadStream(src),
        new Transform({
            transform(chunk: Buffer, _enc, done) {
                done(null, decoder.decode(chunk, { stream: true }))
            },
            flush(done) {
                done(null, decoder.decode())
            },
        }),
        createWriteStream(dest),
        { signal },
    )
}

// ------------------------------------------------------------------ zip

export { NormalizeZipEntry, type ZipEntry }

/** Limit of the total after unpacking (a multiple of the file's actual size; against zip bombs) */
export const UNZIP_RATIO_MAX = 20

/**
 * Unpack limit of a zip: the file's actual size x UNZIP_RATIO_MAX (never above the configured limit maxSourceBytes x UNZIP_RATIO_MAX).
 * Based on the configured limit, a small file via tus (default 20 GB) could be unpacked to 400 GB.
 * But if the unpacked size fits in the configured limit (maxSourceBytes), the compression ratio does not matter (the DEM10B of Basic Map Information
 * (Kiban Chizu Joho) shrinks 365x by repeating the same values; unpacking a file of an uploadable size is normal)
 */
export const UnzipLimit = (file: string, maxSourceBytes: number) =>
    Math.max(Math.min(statSync(file).size, maxSourceBytes) * UNZIP_RATIO_MAX, maxSourceBytes)

/**
 * Reads the central directory (the list at the end) of a zip (shared/ingest/zip.ts; the same reading as the web UI's format detection).
 * If the End of Central Directory at the end is missing (cut off midway, or not a zip), read_failed. ZIP64 is supported
 */
export const ReadZipDirectory = async (zipPath: string): Promise<ZipEntry[]> => {
    const fh = await open(zipPath, "r")
    try {
        const readAt = async (position: number, length: number) => {
            const buf = Buffer.alloc(length)
            const { bytesRead } = await fh.read(buf, 0, length, position)
            return buf.subarray(0, bytesRead)
        }
        return await ReadZipDirectoryAt(readAt, (await fh.stat()).size)
    } catch (e) {
        throw e instanceof ZipDirectoryError ? new IngestError("read_failed", e.message) : e
    } finally {
        await fh.close()
    }
}

/**
 * SECURITY (zip slip, zip bomb): paths inside a zip are not trusted. These are not unpacked (silently skipped):
 * - absolute paths, drive letters, anything with ".." and anything with NUL ("\" is also treated as a separator)
 * - anything whose normalized result goes outside destDir (finally checked with path.resolve)
 * - directory entries (a file's parent is made with mkdir)
 * If the unpacked total exceeds maxBytes it is cut off (archive_too_large). The size in the central directory can be forged, so besides the
 * advance check with ReadZipDirectory, the bytes actually written are also counted.
 * Returns paths relative to destDir (separated by "/").
 * When changing: never write to a path that is not checked against destDir, and keep counting the bytes actually written
 */
export const ExtractZip = async (
    zipPath: string,
    destDir: string,
    maxBytes: number,
    signal: AbortSignal,
    /**
     * The entries to unpack (from the ReadZipDirectory list; all when omitted). Matched by fflate's name (rawName), and written to the list's path
     * (the name read by DecodeZipName; with fflate's name a Shift_JIS name would be latin1 and not match the list's path)
     */
    only?: ZipEntry[],
): Promise<string[]> => {
    mkdirSync(destDir, { recursive: true })
    const root = path.resolve(destDir)
    const extracted: string[] = []
    const pending: Promise<void>[] = []
    const outs: WriteStream[] = []
    let total = 0
    let failure: Error | null = null as Error | null

    const safeRelative = (name: string): string | null => {
        const rel = NormalizeZipEntry(name)
        if (!rel) { return null }
        // As a precaution, also check with the real path that it does not go outside destDir
        const resolved = path.resolve(root, ...rel.split("/"))
        return resolved.startsWith(root + path.sep) ? rel : null
    }

    const wanted = only ? new Map(only.map(e => [e.rawName, e.path])) : null
    const unzip = new Unzip(file => {
        const rel = wanted ? safeRelative(wanted.get(file.name) ?? "") : safeRelative(file.name)
        if (!rel) { return }
        const dest = path.resolve(root, rel)
        mkdirSync(path.dirname(dest), { recursive: true })
        const out = createWriteStream(dest)
        outs.push(out)
        // A failure of a stream destroyed midway (limit exceeded etc.) is also received here (so an un-awaited reject does not kill the process)
        pending.push(finished(out).catch(e => { failure ??= e }))
        extracted.push(rel)
        file.ondata = (err, data, final) => {
            if (failure) { return }
            if (err) { failure = err; out.destroy(err); return }
            total += data.length
            if (total > maxBytes) {
                failure = new IngestError("archive_too_large")
                out.destroy()
                return
            }
            out.write(data)
            if (final) { out.end() }
        }
        file.start()
    })
    unzip.register(UnzipInflate)

    for await (const chunk of createReadStream(zipPath, { signal }) as AsyncIterable<Buffer>) {
        unzip.push(chunk)
        if (failure) { break }
    }
    if (!failure) {
        unzip.push(new Uint8Array(0), true)
        // For a zip cut off midway, entries that never reach the end remain
        if (outs.some(o => !o.writableEnded)) {
            failure = new IngestError("read_failed", "zip is truncated or broken")
        }
    }
    // When cut off, the half-written files are also closed (do not wait for streams that never finish)
    if (failure) { outs.forEach(o => o.destroy()) }
    await Promise.all(pending)
    if (failure) { throw failure }
    return extracted
}

const ZIP_LOCAL_HEADER_SIG = 0x04034b50

/**
 * Unpacks only the entries chosen from the list (ReadZipDirectory), reading from their positions.
 * ExtractZip streams the zip from the start to the end, so calling it for one target at a time (per input of source.entries, per class of source.layers) re-read
 * the whole zip as many times as there are inputs. Here only the entry's local header and the range of its contents are read.
 * The protections are the same as ExtractZip: paths that go outside the destination are skipped (entry.path is already NormalizeZipEntry'd; also checked with path.resolve),
 * and maxBytes is checked against the bytes actually written (the size in the list can be forged). If there is an encrypted entry or one that is neither stored nor deflate,
 * it is left to ExtractZip as before.
 * Returns paths relative to destDir (separated by "/"; in the order of entries)
 */
const extractZipEntries = async (zipPath: string, destDir: string, entries: ZipEntry[], maxBytes: number, signal: AbortSignal): Promise<string[]> => {
    if (entries.some(e => e.encrypted || ![0, 8].includes(e.method))) {
        return ExtractZip(zipPath, destDir, maxBytes, signal, entries)
    }
    mkdirSync(destDir, { recursive: true })
    const root = path.resolve(destDir)
    const broken = () => new IngestError("read_failed", "zip is truncated or broken")
    const extracted: string[] = []
    let total = 0
    const fh = await open(zipPath, "r")
    try {
        for (const entry of entries) {
            if (!entry.path) { continue }
            const dest = path.resolve(root, ...entry.path.split("/"))
            if (!dest.startsWith(root + path.sep)) { continue }
            const header = Buffer.alloc(30)
            const { bytesRead } = await fh.read(header, 0, 30, entry.localOffset)
            if (bytesRead < 30 || header.readUInt32LE(0) !== ZIP_LOCAL_HEADER_SIG) { throw broken() }
            // The contents are after the local header's name and extra (their lengths can differ from those in the central directory)
            const start = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
            mkdirSync(path.dirname(dest), { recursive: true })
            let read = 0
            const input = new Transform({ transform(chunk: Buffer, _enc, done) { read += chunk.length; done(null, chunk) } })
            const limit = new Transform({
                transform(chunk: Buffer, _enc, done) {
                    total += chunk.length
                    done(total > maxBytes ? new IngestError("archive_too_large") : null, chunk)
                },
            })
            try {
                if (entry.compressedSize > 0) {
                    await pipeline([
                        createReadStream(zipPath, { start, end: start + entry.compressedSize - 1 }), input,
                        ...(entry.method === 8 ? [createInflateRaw()] : []), limit, createWriteStream(dest),
                    ], { signal })
                } else {
                    writeFileSync(dest, "")
                }
            } catch (e) {
                if (e instanceof IngestError || (e as Error)?.name === "AbortError") { throw e }
                // An inflate failure (broken or cut-off contents)
                if (String((e as NodeJS.ErrnoException)?.code ?? "").startsWith("Z_")) { throw broken() }
                throw e
            }
            // A zip cut off midway (the list is there but the contents are short)
            if (read !== entry.compressedSize) { throw broken() }
            extracted.push(entry.path)
        }
    } finally {
        await fh.close()
    }
    return extracted
}

/** The failure when the target inside a zip cannot be decided (not specified, or several) */
const entryError = (entry: string | undefined, candidates: string[], label = (c: string) => c) =>
    new IngestError(entry || candidates.length === 0 ? "entry_not_found" : "ambiguous_entry", candidates.map(label).join(", ") || undefined)

/** Before unpacking, whether the unpacked total (the central directory's values) fits in the limit */
const checkExpectedSize = (entries: ZipEntry[], maxBytes: number) => {
    const expected = entries.reduce((sum, e) => sum + e.size, 0)
    if (expected > maxBytes) {
        throw new IngestError("archive_too_large", `${expected} bytes > ${maxBytes} bytes`)
    }
}

/** The file with the same path minus the extension (.dbf / .cpg / .prj for the .shp of a Shapefile; case-insensitive) */
const sibling = (files: string[], shp: string, ext: string): string | null => {
    const stem = shp.slice(0, -path.extname(shp).length).toLowerCase()
    return files.find(f => f.toLowerCase() === stem + ext) ?? null
}

/** Mapping of temporary field names of a rebuilt .dbf (JSON of DbfFieldRename[]). Placed under the same name as the .shp */
const SHAPEFILE_RENAMES_EXT = ".kz_names.json"

/** The mapping of an unpacked .shp (written by transcodeShapefile). Empty if none */
export const ShapefileRenames = (shp: string): DbfFieldRename[] => {
    const file = shp.slice(0, -path.extname(shp).length) + SHAPEFILE_RENAMES_EXT
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as DbfFieldRename[] : []
}

/**
 * Makes the .dbf of an unpacked Shapefile UTF-8.
 * Encoding order: the Plan's encoding -> .cpg -> the .dbf's LDID -> detection from the contents (if it cannot be read as UTF-8, the region pack default; the same as the screen's preview.
 * The screen puts the detected value in the Plan, so this only matters when importing through the API alone; the LDID comes after .cpg, as in GDAL).
 * The .cpg is always rewritten as "UTF-8" so that it is read as UTF-8
 */
const transcodeShapefile = (plan: ImportTablePlan, dir: string, files: string[], shp: string): { transcodedFrom: string | null, truncatedValues: number } => {
    const cpg = sibling(files, shp, ".cpg")
    const dbf = sibling(files, shp, ".dbf")
    const declared = planEncoding(plan)
        ?? (cpg ? NormalizeEncoding(readFileSync(path.join(dir, cpg), "latin1")) : null)
        ?? (dbf ? (bytes => DbfLdidEncoding(bytes) ?? DetectEncoding(bytes.subarray(Math.min(bytes.length, 32))))(readFileSync(path.join(dir, dbf))) : null)
        ?? "utf-8"
    let truncated = 0
    let transcoded = false
    if (dbf && !IsUtf8(declared)) {
        const result = TranscodeDbf(readFileSync(path.join(dir, dbf)), declared)
        writeFileSync(path.join(dir, dbf), result.data)
        if (result.renames.length > 0) {
            writeFileSync(path.join(dir, shp.slice(0, -path.extname(shp).length) + SHAPEFILE_RENAMES_EXT), JSON.stringify(result.renames))
        }
        truncated = result.truncated
        // If it is only ASCII the contents do not change, so it does not count as converted (except UTF-16, which does not give the same bytes as ASCII)
        transcoded = result.nonAscii || declared.startsWith("utf-16")
    }
    // Even if there is no .cpg or it is written with another name, make it read as UTF-8
    if (cpg) { writeFileSync(path.join(dir, cpg), "UTF-8") }
    writeFileSync(path.join(dir, shp.slice(0, -path.extname(shp).length) + ".cpg"), "UTF-8")
    return { transcodedFrom: transcoded ? declared : null, truncatedValues: truncated }
}

/**
 * Unpacks a Shapefile zip, decides the target .shp and makes the .dbf UTF-8 (transcodeShapefile).
 * With pattern (a `*` in a scenario's entry), every matching .shp is taken out in one unpack (the per-municipality files are not unpacked one by one again)
 */
const prepareShapefile = async (
    plan: ImportTablePlan, sourcePath: string, entry: string | undefined, dir: string, maxBytes: number, signal: AbortSignal, pattern = false,
): Promise<PreparedSource> => {
    if (path.extname(sourcePath).toLowerCase() !== ".zip") {
        // A .shp alone cannot be read because there is no .dbf / .shx
        throw new IngestError("unsupported_source", "shapefile must be uploaded as a zip")
    }
    // Read the list before unpacking, and unpack only the target .shp and its component files (the same name with another extension)
    const listed = (await ReadZipDirectory(sourcePath)).filter(e => e.path !== null)
    const shps = listed.map(e => e.path!).filter(f => f.toLowerCase().endsWith(".shp"))
    const one = entry ? shps.find(f => f === NormalizeZipEntry(entry)) : shps.length === 1 ? shps[0] : undefined
    const targets = pattern && entry ? MatchZipEntryPattern(entry, shps) : one ? [one] : []
    if (targets.length === 0) { throw entryError(entry, shps) }
    const wanted = new Set(targets.flatMap(shp => ShapefileParts(listed.map(e => e.path!), shp)))
    const parts = listed.filter(e => wanted.has(e.path!))
    checkExpectedSize(parts, maxBytes)
    const files = await extractZipEntries(sourcePath, dir, parts, maxBytes, signal)
    const results = targets.map(shp => transcodeShapefile(plan, dir, files, shp))
    const paths = targets.map(shp => path.join(dir, shp))
    return {
        path: paths[0],
        ...(pattern ? { paths } : {}),
        transcodedFrom: results.find(r => r.transcodedFrom)?.transcodedFrom ?? null,
        truncatedValues: results.reduce((sum, r) => sum + r.truncatedValues, 0),
    }
}

/** Unpacks only one target file from a zip of table text (CSV / TSV) (without entry, the only .csv / .tsv / .txt) */
const extractTextFromZip = async (sourcePath: string, entry: string | undefined, dir: string, maxBytes: number, signal: AbortSignal): Promise<string> => {
    const listed = (await ReadZipDirectory(sourcePath)).filter(e => e.path !== null)
    const textPaths = TextEntries(listed.map(e => e.path!))
    const texts = listed.filter(e => textPaths.includes(e.path!))
    const target = entry ? listed.find(e => e.path === NormalizeZipEntry(entry)) : texts.length === 1 ? texts[0] : null
    if (!target) { throw entryError(entry, texts.map(e => e.path!)) }
    checkExpectedSize([target], maxBytes)
    const [file] = await extractZipEntries(sourcePath, dir, [target], maxBytes, signal)
    if (!file) { throw new IngestError("entry_not_found", target.path ?? undefined) }
    return path.join(dir, file)
}

/**
 * KMZ: unpacks only one KML inside the zip (the entry given, else the only one, else the top-level doc.kml).
 * For a zip that has a .kmz and no KML (a KMZ put in a zip), that .kmz is unpacked as the entry, only one level.
 * Images inside (icons, GroundOverlay) are not unpacked (not used to import features)
 */
const prepareKmz = async (sourcePath: string, entry: string | undefined, dir: string, maxBytes: number, signal: AbortSignal, nested = false): Promise<string> => {
    const listed = (await ReadZipDirectory(sourcePath)).filter(e => e.path !== null)
    // Inside a .kmz only KML is looked at (a .kmz inside a .kmz is not opened)
    const paths = listed.map(e => e.path!).filter(p => !nested || !IsKmzPath(p))
    const kml = PickKmzEntry(paths, entry)
    const target = kml === null ? null : listed.find(e => e.path === kml)
    if (!target) { throw entryError(entry, KmzEntries(paths)) }
    checkExpectedSize([target], maxBytes)
    const [file] = await extractZipEntries(sourcePath, dir, [target], maxBytes, signal)
    if (!file) { throw new IngestError("entry_not_found", kml ?? undefined) }
    if (IsKmzPath(file) && !nested) {
        // A .kmz inside a zip (e-Stat boundary KML): unpacked one level only, and the KML inside is chosen the same way as with no entry
        const inner = path.join(dir, file)
        return prepareKmz(inner, undefined, path.join(dir, "kmz"), maxBytes - statSync(inner).size, signal, true)
    }
    return path.join(dir, file)
}

/**
 * GeoJSON zip (for example Fude Polygon is dozens of .json files, one per municipality): unpacks only one GeoJSON inside (the entry given, else the only one).
 * Importing several together is not done here (it is done as several inputs with source.entries)
 */
const prepareGeoJsonZip = async (sourcePath: string, entry: string | undefined, dir: string, maxBytes: number, signal: AbortSignal): Promise<string> => {
    const listed = (await ReadZipDirectory(sourcePath)).filter(e => e.path !== null)
    const paths = listed.map(e => e.path!)
    const json = PickGeoJsonEntry(paths, entry)
    const target = json === null ? null : listed.find(e => e.path === json)
    if (!target) { throw entryError(entry, GeoJsonEntries(paths)) }
    checkExpectedSize([target], maxBytes)
    const [file] = await extractZipEntries(sourcePath, dir, [target], maxBytes, signal)
    if (!file) { throw new IngestError("entry_not_found", json ?? undefined) }
    return path.join(dir, file)
}

/** Where FileGDB is unpacked (the .gdb directory name is fixed and does not use the name in the zip, because read.ts uses it in a glob for the list of layers) */
export const FILEGDB_DIR = "source.gdb"

/**
 * FileGDB (zip): unpacks only the files inside the target .gdb (a directory with *.gdbtable; the entry given, else the only one)
 * and puts them in dir/source.gdb (a zip with the contents at the top level also works). Returns that directory (GDAL's OpenFileGDB opens a directory)
 */
const prepareFileGdb = async (sourcePath: string, entry: string | undefined, dir: string, maxBytes: number, signal: AbortSignal): Promise<string> => {
    const listed = (await ReadZipDirectory(sourcePath)).filter(e => e.path !== null)
    const paths = listed.map(e => e.path!)
    const gdb = PickGdbEntry(paths, entry)
    if (gdb === null) { throw entryError(entry, GdbEntries(paths), g => g || "/") }
    const parts = listed.filter(e => IsInGdb(gdb, e.path!))
    checkExpectedSize(parts, maxBytes)
    const extractDir = path.join(dir, "gdb")
    await extractZipEntries(sourcePath, extractDir, parts, maxBytes, signal)
    const dest = path.join(dir, FILEGDB_DIR)
    renameSync(gdb === "" ? extractDir : path.join(extractDir, ...gdb.split("/")), dest)
    return dest
}

/** The first 4 bytes */
const headOf = async (file: string): Promise<Buffer> => {
    const fh = await open(file, "r")
    try {
        const buf = Buffer.alloc(4)
        await fh.read(buf, 0, 4, 0)
        return buf
    } finally {
        await fh.close()
    }
}

/** Whether it is a zip (starts with PK\x03\x04, or PK\x05\x06 for an empty zip). An uploaded file (tus) has no extension, so it is judged by the contents */
export const IsZipFile = async (file: string) => {
    const buf = await headOf(file)
    return buf[0] === 0x50 && buf[1] === 0x4b && [0x03, 0x05].includes(buf[2])
}

/** Whether it is a zip with nothing in it (starts with the end record PK\x05\x06 = no entries; e-Stat returns this with 200 for a code that does not exist) */
export const IsEmptyZipFile = async (file: string) => {
    const buf = await headOf(file)
    return buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x05 && buf[3] === 0x06
}

/**
 * The catalog of a reader-format zip: the outer entries, the paths inside bundled zips (the reader's isBundle; the item zips of Basic Map Information (Kiban Chizu Joho))
 * (name in the outer zip -> paths), and where the unpacked bundled zips are (name in the outer zip -> path on disk)
 */
interface ClassListing {
    listed: ZipEntry[]
    bundles: Map<string, string[]>
    bundleFiles: Map<string, string>
}

/** Marker that the bundled zips are fully unpacked (inside bundleDir; if present they are not unpacked again) */
const BUNDLES_READY_FILE = ".ready"

/** Whether it is a file the reader targets (by extension) */
const isReaderFile = (reader: ReaderDef, name: string) => reader.extensions.some(ext => name.toLowerCase().endsWith(ext.toLowerCase()))

/**
 * Unpacks the bundled zips into bundleDir (a zip inside is stored compressed and its end-of-file list cannot be read first, so it is put on disk once).
 * If it was fully unpacked before, it is reused (the server preview calls it every time the class changes). Returns name in the outer zip -> path on disk
 */
const extractBundles = async (sourcePath: string, entries: ZipEntry[], bundleDir: string, maxBytes: number, signal: AbortSignal): Promise<Map<string, string>> => {
    if (!existsSync(path.join(bundleDir, BUNDLES_READY_FILE))) {
        rmSync(bundleDir, { recursive: true, force: true })
        checkExpectedSize(entries, maxBytes)
        await extractZipEntries(sourcePath, bundleDir, entries, maxBytes, signal)
        writeFileSync(path.join(bundleDir, BUNDLES_READY_FILE), "")
    }
    return new Map(entries.flatMap(e => {
        const file = path.join(bundleDir, ...e.path!.split("/"))
        return existsSync(file) ? [[e.name, file] as const] : []
    }))
}

/**
 * The catalog of a reader-format zip. A bundled zip (FG-GML-533975-11-20251001.zip and -ALL- inside "download all"; settled) does not tell the classes
 * inside from its name, so it is unpacked into bundleDir and then the inner list is read (nothing is unpacked if there is no bundled zip or the reader has no bundled zips).
 * What was unpacked is also used by extraction (extractClassFrom), so the outer zip is not read again
 */
const readClassListing = async (reader: ReaderDef, sourcePath: string, maxBytes: number, signal: AbortSignal, bundleDir: string): Promise<ClassListing> => {
    const listed = (await ReadZipDirectory(sourcePath)).filter(e => e.path !== null)
    const isBundle = reader.kind === "table" ? reader.isBundle : undefined
    const bundleEntries = isBundle ? listed.filter(e => isBundle(e.path!)) : []
    if (bundleEntries.length === 0) { return { listed, bundles: new Map(), bundleFiles: new Map() } }
    const bundleFiles = await extractBundles(sourcePath, bundleEntries, bundleDir, maxBytes, signal)
    const bundles = new Map<string, string[]>()
    for (const [name, file] of bundleFiles) {
        bundles.set(name, (await ReadZipDirectory(file)).flatMap(e => e.path ?? []))
    }
    return { listed, bundles, bundleFiles }
}

/** The list of classes in a catalog (from the outer names and the names inside bundled zips; sorted by name) */
const listingClasses = (reader: ReaderDef, { listed, bundles }: ClassListing) =>
    [...new Set([...listed.map(e => e.path!), ...[...bundles.values()].flat()].map(reader.classOfName).filter((c): c is string => c !== null))].sort()

/**
 * The number of files of a class in a catalog (from the outer names and the names inside bundled zips; the same name counts once = the same counting as extraction (extractClassFrom)).
 * A per-mesh zip (the name is the class) is counted as one without opening it, so if it holds two or more the count is lower than the real one
 */
const listingClassFiles = (reader: ReaderDef, { listed, bundles }: ClassListing, target: string) =>
    new Set([...listed.map(e => e.path!), ...[...bundles.values()].flat()]
        .filter(p => reader.classOfName(p) === target)
        .map(p => path.posix.basename(p).toLowerCase())).size

/**
 * The classes in a zip of a reader format (Basic Map Information (Kiban Chizu Joho)) and the number of files per class (from file names; bundled zips are unpacked into bundleDir
 * and the inner list is read. Passing the same bundleDir to PrepareReaderTable avoids unpacking again). For a single file that is not a zip, from its contents
 */
export const ReaderArchiveClasses = async (
    reader: TableReaderDef, sourcePath: string, maxBytes: number, signal: AbortSignal, bundleDir: string,
): Promise<{ name: string, files: number }[]> => {
    if (!await IsZipFile(sourcePath)) {
        return reader.scan(readFileSync(sourcePath, "utf-8")).classes.map(name => ({ name, files: 1 }))
    }
    const listing = await readClassListing(reader, sourcePath, maxBytes, signal, bundleDir)
    return listingClasses(reader, listing).map(name => ({ name, files: listingClassFiles(reader, listing, name) }))
}

/** Directory where the reader's files are placed again (the new names are only digits, so they never collide with unpacked names (FG-GML-...)) */
const MESH_DIR = "mesh"
/** Default place to unpack bundled zips (inside the extraction directory dir; the server preview reuses it across classes, so it is passed in from outside) */
const BUNDLES_DIR = "packs"

/**
 * From a zip of a reader format (Basic Map Information (Kiban Chizu Joho)), unpacks the files of a class (target; one of classes).
 * A zip inside a zip (downloads can be a zip per mesh or per item) is unpacked one level only, and only those that match the class.
 * From a bundled zip (-11-, -ALL-) only the files of the class are taken. Files with the same name (BldA that is in both -11- and -ALL- of the same mesh) count once.
 * The unpacked total is limited to maxBytes over everything. For a single file that is not a zip, it is copied to the work directory under a fixed name.
 * Returns the file paths (placed again under fixed names in name order). With first, only the first mesh (server preview)
 */
export const ExtractReaderClass = async (
    reader: ReaderDef, sourcePath: string, target: string, dir: string, maxBytes: number, signal: AbortSignal, first = false,
): Promise<string[]> => {
    if (!await IsZipFile(sourcePath)) { return extractClassFrom(reader, null, sourcePath, target, dir, maxBytes, signal, first) }
    const listing = await readClassListing(reader, sourcePath, maxBytes, signal, path.join(dir, BUNDLES_DIR))
    return extractClassFrom(reader, listing, sourcePath, target, dir, maxBytes, signal, first)
}

const extractClassFrom = async (
    reader: ReaderDef, listing: ClassListing | null, sourcePath: string, target: string, dir: string, maxBytes: number, signal: AbortSignal, first: boolean,
): Promise<string[]> => {
    mkdirSync(dir, { recursive: true })
    const extension = reader.extensions[0] ?? ""
    if (!listing) {
        // A .gfs and the like are put next to it under the same name, so it is copied to the work directory and not left in the original place
        const copied = path.join(dir, `source${extension}`)
        copyFileSync(sourcePath, copied)
        return [copied]
    }
    const { listed, bundles, bundleFiles } = listing
    const isBundle = reader.kind === "table" ? reader.isBundle : undefined
    const all = listed
        .filter(e => reader.classOfName(e.path!) === target || bundles.get(e.name)?.some(p => reader.classOfName(p) === target))
        .sort((a, b) => a.path!.localeCompare(b.path!))
    const parts = first ? all.slice(0, 1) : all
    // Bundled zips were unpacked when the catalog was made (bundleFiles), so they are not read again from the outer zip
    const fromOuter = parts.filter(e => !bundleFiles.has(e.name))
    checkExpectedSize(fromOuter, maxBytes)
    const extracted = await extractZipEntries(sourcePath, dir, fromOuter, maxBytes, signal)
    const fileSize = (f: string) => statSync(f).size
    let budget = maxBytes - [...bundleFiles.values()].reduce((sum, f) => sum + fileSize(f), 0)
        - extracted.reduce((sum, f) => sum + fileSize(path.join(dir, f)), 0)
    const files = extracted.filter(f => isReaderFile(reader, f)).map(f => path.join(dir, f))
    // Zips inside: the per-mesh zips unpacked from the outer zip (removed after reading), and the unpacked bundled zips (reused, so not removed)
    const inners = [
        ...extracted.filter(f => f.toLowerCase().endsWith(".zip")).map(f => ({ file: path.join(dir, f), remove: true })),
        ...parts.flatMap(e => bundleFiles.has(e.name) ? [{ file: bundleFiles.get(e.name)!, remove: false }] : []),
    ]
    for (const [i, inner] of inners.entries()) {
        // A bundled zip takes only the files of the class. A per-mesh zip (the name is the class) takes all the reader's files inside
        const bundle = !!isBundle?.(inner.file)
        const innerListed = (await ReadZipDirectory(inner.file))
            .filter(e => !!e.path && isReaderFile(reader, e.path) && (!bundle || reader.classOfName(e.path) === target))
        checkExpectedSize(innerListed, budget)
        const innerDir = path.join(dir, `nested_${i}`)
        const innerFiles = await extractZipEntries(inner.file, innerDir, innerListed, budget, signal)
        budget -= innerFiles.reduce((sum, f) => sum + fileSize(path.join(innerDir, f)), 0)
        if (inner.remove) { rmSync(inner.file) }
        files.push(...innerFiles.map(f => path.join(innerDir, f)))
    }
    // Files with the same name count once (the name holds the mesh and date / number, so the same name is the same thing)
    const seen = new Set<string>()
    const unique = files.sort().filter(file => {
        const base = path.basename(file).toLowerCase()
        if (seen.has(base)) { return false }
        seen.add(base)
        return true
    })
    // So that names inside the zip are not given to DuckDB / GDAL, files are placed again under fixed names in name order (mesh/00000.xml ...) (the same as KMZ and FileGDB)
    const meshDir = path.join(dir, MESH_DIR)
    mkdirSync(meshDir, { recursive: true })
    return unique.map((file, i) => {
        const dest = path.join(meshDir, `${String(i).padStart(5, "0")}${path.extname(file).toLowerCase()}`)
        renameSync(file, dest)
        return dest
    })
}

/**
 * Reader format (Basic Map Information (Kiban Chizu Joho)): unpacks the files of a class (layer; the only class if absent) and writes the reader's
 * schema (.gfs) next to each. Returns the file paths (in mesh order). With first, only the first mesh (server preview).
 * bundleDir: where bundled zips are (pass the same one as ReaderArchiveClasses to avoid unpacking again; inside dir if omitted)
 */
export const PrepareReaderTable = async (
    reader: TableReaderDef, layer: string | undefined, sourcePath: string, dir: string, maxBytes: number, signal: AbortSignal, first = false,
    bundleDir = path.join(dir, BUNDLES_DIR),
): Promise<string[]> => {
    let target = layer ?? null
    let listing: ClassListing | null = null
    if (await IsZipFile(sourcePath)) {
        listing = await readClassListing(reader, sourcePath, maxBytes, signal, bundleDir)
        const classes = listingClasses(reader, listing)
        target ??= classes.length === 1 ? classes[0] : null
        if (!target || !classes.includes(target)) { throw new IngestError("layer_not_found", classes.map(c => reader.classLabel(c, "")).join(", ") || undefined) }
    }
    const out: string[] = []
    for (const file of await extractClassFrom(reader, listing, sourcePath, target ?? "", dir, maxBytes, signal, first)) {
        const scan = reader.scan(readFileSync(file, "utf-8"))
        // If a class was given, only files that contain its features (files whose name and contents differ are not read)
        if (layer && !scan.classes.includes(layer)) { continue }
        if (scan.classes.length === 0) { continue }
        if (scan.sidecar) { writeFileSync(file.slice(0, -path.extname(file).length) + scan.sidecar.extension, scan.sidecar.content) }
        out.push(file)
    }
    if (out.length === 0) { throw new IngestError("layer_not_found", layer) }
    return out
}

/**
 * The target inside a zip for the server preview: the candidates, and the one decided by entry (else the only one).
 * If it cannot be decided, entry is null (the preview does not fail and lets the user choose from the candidates)
 */
export const ServerPreviewEntries = async (format: ImportTableFormat, sourcePath: string, entry: string | undefined): Promise<{ entries: string[], entry: string | null }> => {
    // A region pack reader (Basic Map Information (Kiban Chizu Joho)) does not choose a target inside the zip (the class is chosen as the layer)
    if (TableReaderOf(format)) { return { entries: [], entry: "" } }
    if (format !== "filegdb") { throw new IngestError("unsupported_format", format) }
    const paths = (await ReadZipDirectory(sourcePath)).flatMap(e => e.path ?? [])
    return { entries: GdbEntries(paths), entry: PickGdbEntry(paths, entry) }
}

/** Preprocessing for the server preview (the same unpacking as imports; made inside dir). Returns the path given to DuckDB */
export const PrepareServerPreviewSource = (format: ImportTableFormat, sourcePath: string, entry: string | undefined, dir: string, maxExtractBytes: number, signal: AbortSignal) => {
    if (format !== "filegdb") { throw new IngestError("unsupported_format", format) }
    return prepareFileGdb(sourcePath, entry, dir, UnzipLimit(sourcePath, maxExtractBytes), signal)
}

/**
 * Preprocessing for an import. Makes the file given to DuckDB from the source (an uploaded or fetched file).
 * index is the number when several files are imported (separates the unpack directories).
 * For the encoding, a per-input reading (source.input_reads) takes priority if there is one
 */
export const PrepareSource = async (
    tablePlan: ImportTablePlan,
    source: SourceFile,
    workDir: string,
    options: { maxExtractBytes: number, signal: AbortSignal, index?: number },
): Promise<PreparedSource> => {
    const plan = InputReadPlan(tablePlan, source.label)
    const dir = path.join(workDir, options.index ? `unzipped_${options.index}` : "unzipped")
    const maxBytes = UnzipLimit(source.path, options.maxExtractBytes)
    if (plan.format === "shapefile") {
        return prepareShapefile(plan, source.path, source.entry, dir, maxBytes, options.signal, source.entryPattern)
    }
    let sourcePath = source.path
    if (["csv", "tsv"].includes(plan.format) && path.extname(sourcePath).toLowerCase() === ".zip") {
        sourcePath = await extractTextFromZip(sourcePath, source.entry, dir, maxBytes, options.signal)
    }
    const text = ["csv", "tsv"].includes(plan.format)
    const declared = planEncoding(plan)
    if (declared && !IsUtf8(declared) && !text) {
        // GeoJSON, GPKG and the like assume UTF-8. xlsx / parquet have no encoding
        throw new IngestError("unsupported_encoding", `${plan.encoding} is not applicable to ${plan.format}`)
    }
    if (plan.format === "kmz") {
        sourcePath = await prepareKmz(sourcePath, source.entry, dir, maxBytes, options.signal)
    } else if (plan.format === "filegdb") {
        sourcePath = await prepareFileGdb(sourcePath, source.entry, dir, maxBytes, options.signal)
    } else if (plan.format === "geojson" && await IsZipFile(sourcePath)) {
        sourcePath = await prepareGeoJsonZip(sourcePath, source.entry, dir, maxBytes, options.signal)
    } else if (TableReaderOf(plan.format)) {
        const paths = await PrepareReaderTable(TableReaderOf(plan.format)!, source.layer ?? ("layer" in plan.source ? plan.source.layer : undefined), sourcePath, dir, maxBytes, options.signal)
        return { path: paths[0], paths, transcodedFrom: null, truncatedValues: 0 }
    }
    // For CSV / TSV with no encoding given, it is decided per file from the contents (the inputs being combined may have different encodings)
    const encoding = declared ?? (text ? await detectTextEncoding(sourcePath) : null)
    if (!encoding || IsUtf8(encoding)) {
        return { path: sourcePath, transcodedFrom: null, truncatedValues: 0 }
    }
    const dest = path.join(workDir, `source${options.index ? `_${options.index}` : ""}.utf8${path.extname(sourcePath)}`)
    await transcodeTextFile(sourcePath, dest, encoding, options.signal)
    return { path: dest, transcodedFrom: encoding, truncatedValues: 0 }
}
