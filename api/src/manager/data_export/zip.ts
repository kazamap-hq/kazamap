import { createReadStream, createWriteStream, readdirSync, statSync } from "node:fs"
import { once } from "node:events"
import path from "node:path"
import { createDeflateRaw } from "node:zlib"
import { Unzip, UnzipInflate, Zip, ZipPassThrough, strFromU8, strToU8 } from "fflate"
import type { DataExportLocale } from "kazamap-shared/types/data_export"
import { TextsFor } from "kazamap-shared/plugin/registry"

// Post-processing for data exports: packs files into a zip (Shapefile, MapInfo, FileGDB), rewrites styles.xml of an xlsx (date formats),
// and merges xlsx files split at the row limit into the sheets of one file.
// Large files (hundreds of MB of xlsx) must not be held in memory, so everything goes through fflate's streaming Unzip / Zip one file at a
// time (compression uses node's zlib: ZipZlibDeflate).

/**
 * One file in a zip (Deflate). Compression is done by node's zlib instead of fflate's ZipDeflate, by wrapping ZipPassThrough (the way
 * fflate's docs describe). The streaming Deflate of fflate 0.8.3 produces corrupt data for input with many zeros (such as FileGDB's .spx);
 * deflateSync is fine.
 */
class ZipZlibDeflate extends ZipPassThrough {
    private readonly deflate = createDeflateRaw({ level: 6 })
    /** Compression has finished (the last chunk was passed to the zip). */
    readonly finished: Promise<void>

    constructor(filename: string) {
        super(filename)
        this.compression = 8
        this.deflate.on("data", (chunk: Buffer) => this.ondata(null, chunk as Uint8Array<ArrayBuffer>, false))
        this.finished = new Promise((resolve, reject) => {
            this.deflate.on("end", () => {
                this.ondata(null, new Uint8Array(0), true)
                resolve()
            })
            this.deflate.on("error", reject)
        })
    }

    process(chunk: Uint8Array, final: boolean) {
        if (chunk.length) { this.deflate.write(chunk) }
        if (final) { this.deflate.end() }
    }

    /** Waits until zlib has room again (pauses the reader). */
    async drained() {
        if (this.deflate.writableNeedDrain) { await once(this.deflate, "drain") }
    }
}

/** Pipes fflate's Zip output into a write stream. drained waits for the write stream to have room. */
const zipWriter = (outFile: string) => {
    const out = createWriteStream(outFile)
    let finished: () => void
    let rejected: (e: Error) => void
    const done = new Promise<void>((resolve, reject) => { finished = resolve; rejected = reject })
    out.on("error", e => rejected(e))
    const zip = new Zip((err, chunk, final) => {
        if (err) { rejected(err); return }
        out.write(chunk)
        if (final) { out.end(() => finished()) }
    })
    const drained = async () => {
        if (out.writableNeedDrain) { await once(out, "drain") }
    }
    /** On failure, closes the write stream (the worker removes the file with the whole temp directory). */
    const abort = () => { out.destroy() }
    return { zip, done, drained, abort }
}

/** Packs files into a zip, in the given order (name is the name inside the zip). */
export const ZipFiles = async (entries: { name: string, path: string }[], outFile: string): Promise<void> => {
    const { zip, done, drained, abort } = zipWriter(outFile)
    try {
        for (const entry of entries) {
            const file = new ZipZlibDeflate(entry.name)
            zip.add(file)
            for await (const chunk of createReadStream(entry.path)) {
                file.push(chunk as Buffer)
                await file.drained()
                await drained()
            }
            file.push(new Uint8Array(0), true)
            await file.finished
        }
        zip.end()
        await done
    } catch (e) {
        abort()
        throw e
    }
}

/** Lists files in a directory, including subdirectories (such as FileGDB's .gdb), paired with their names in the zip (relative paths with / separators). */
export const ListZipEntries = (dir: string, prefix = ""): { name: string, path: string }[] =>
    readdirSync(dir).sort().flatMap(name => {
        const full = path.join(dir, name)
        return statSync(full).isDirectory() ? ListZipEntries(full, `${prefix}${name}/`) : [{ name: `${prefix}${name}`, path: full }]
    })

/**
 * Date formats of an xlsx (Excel formatCode). The core has the English ones (ISO order); other languages come from the language pack's
 * texts.xlsxDates (the Japanese pack uses yyyy/mm/dd).
 */
export const XLSX_DATE_TEXTS = {
    date: "yyyy-mm-dd",
    datetime: "yyyy-mm-dd\\ hh:mm:ss",
    datetime_ms: "yyyy-mm-dd\\ hh:mm:ss.000",
}

/** The excel extension always writes dd/mm/yy, so formats are rewritten after writing. Keys are the formatCodes the excel extension writes. */
const XLSX_SOURCE_FORMATS: Record<string, keyof typeof XLSX_DATE_TEXTS> = {
    "dd/mm/yy": "date",
    "dd/mm/yyyy\\ hh:mm:ss": "datetime",
    "dd/mm/yyyy\\ hh:mm:ss.000": "datetime_ms",
}

/** Formats allowed in the formatCode attribute. Pack values go straight into XML, so quotes, angle brackets, & and control characters are not accepted (the core format is used instead). */
const SAFE_FORMAT_RE = /^[^"<>&\u0000-\u001f]{1,64}$/

/** Replaces the formatCode values in styles.xml with the language's formats. Also returns how many were replaced (0 means the excel extension changed how it writes them). */
export const RewriteXlsxStylesXml = (xml: string, locale: DataExportLocale): { xml: string, replaced: number } => {
    const texts = TextsFor(XLSX_DATE_TEXTS, locale, t => t.xlsxDates)
    const formats = Object.fromEntries(Object.entries(XLSX_SOURCE_FORMATS)
        .map(([code, key]) => [code, SAFE_FORMAT_RE.test(texts[key]) ? texts[key] : XLSX_DATE_TEXTS[key]]))
    let replaced = 0
    const out = xml.replace(/formatCode="([^"]*)"/g, (whole, code: string) => {
        const next = Object.hasOwn(formats, code) ? formats[code] : undefined
        if (next === undefined) { return whole }
        replaced++
        return `formatCode="${next}"`
    })
    return { xml: out, replaced }
}

/** Name of a sheet when an export is split into several sheets. */
const sheetName = (n: number) => `Sheet${n}`

/** Adds the sheets from the second on to workbook.xml, workbook.xml.rels and [Content_Types].xml (the excel extension writes an xlsx with one sheet). */
const addSheetsXml = (name: string, xml: string, sheets: number): string => {
    if (name === "xl/workbook.xml") {
        return xml.replace(/<sheets>([\s\S]*?)<\/sheets>/, (_whole, inner: string) => {
            const rid = /r:id="([^"]+)"/.exec(inner)?.[1] ?? "rId3"
            const items = Array.from({ length: sheets }, (_v, i) =>
                `<sheet name="${sheetName(i + 1)}" state="visible" sheetId="${i + 1}" r:id="${i === 0 ? rid : `rIdKz${i + 1}`}"/>`)
            return `<sheets>${items.join("")}</sheets>`
        })
    }
    if (name === "xl/_rels/workbook.xml.rels") {
        const rels = Array.from({ length: sheets - 1 }, (_v, i) =>
            `<Relationship Id="rIdKz${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 2}.xml"/>`)
        return xml.replace("</Relationships>", `${rels.join("")}</Relationships>`)
    }
    if (name === "[Content_Types].xml") {
        const overrides = Array.from({ length: sheets - 1 }, (_v, i) =>
            `<Override PartName="/xl/worksheets/sheet${i + 2}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
        return xml.replace("</Types>", `${overrides.join("")}</Types>`)
    }
    return xml
}

const SHEETS_XML = ["xl/workbook.xml", "xl/_rels/workbook.xml.rels", "[Content_Types].xml"]

/**
 * Merges the xlsx files written by the excel extension (one or more; the second on are continuations split at the row limit) into one
 * file, and sets the date formats in xl/styles.xml to the language's formats.
 * The first file is the base; from the second on, only xl/worksheets/sheet1.xml is added as sheet2.xml, ... (strings are inlineStr, so
 * no sharedStrings is needed; formats follow the column types, which are the same in every file, so styles.xml is the same too).
 * Streams without holding files in memory. Returns the number of date formats replaced.
 */
export const WriteXlsxParts = async (parts: string[], outFile: string, locale: DataExportLocale): Promise<number> => {
    const { zip, done, drained, abort } = zipWriter(outFile)
    let replaced = 0
    let failure: Error | null = null
    // Files being written (pause the reader when zlib is full; wait for compression to finish at the end).
    const targets: ZipZlibDeflate[] = []
    try {
        for (const [index, part] of parts.entries()) {
            const unzip = new Unzip()
            unzip.register(UnzipInflate)
            unzip.onfile = entry => {
                // From the second file on, only the sheet is needed (skip everything else without reading it).
                if (index > 0 && entry.name !== "xl/worksheets/sheet1.xml") { return }
                const target = new ZipZlibDeflate(index > 0 ? `xl/worksheets/sheet${index + 1}.xml` : entry.name)
                zip.add(target)
                targets.push(target)
                const rewrite = index === 0 && (entry.name === "xl/styles.xml" || (parts.length > 1 && SHEETS_XML.includes(entry.name)))
                const chunks: Uint8Array[] = []
                entry.ondata = (err, data, final) => {
                    if (err) { failure ??= err; return }
                    if (!rewrite) {
                        target.push(data, final)
                        return
                    }
                    chunks.push(data)
                    if (!final) { return }
                    let xml = strFromU8(Buffer.concat(chunks))
                    if (entry.name === "xl/styles.xml") {
                        const rewritten = RewriteXlsxStylesXml(xml, locale)
                        replaced = rewritten.replaced
                        xml = rewritten.xml
                    } else {
                        xml = addSheetsXml(entry.name, xml, parts.length)
                    }
                    target.push(strToU8(xml), true)
                }
                entry.start()
            }
            for await (const chunk of createReadStream(part)) {
                unzip.push(chunk as Buffer)
                if (failure) { throw failure }
                for (const t of targets) { await t.drained() }
                await drained()
            }
            unzip.push(new Uint8Array(0), true)
            if (failure) { throw failure }
        }
        await Promise.all(targets.map(t => t.finished))
        zip.end()
        await done
    } catch (e) {
        abort()
        throw e
    }
    return replaced
}
