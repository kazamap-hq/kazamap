// Generates shared/plugin/global/codab_data.ts, the list of per-country files of HDX COD-AB (Common Operational Datasets for administrative boundaries).
// The output is committed to git (builds do not fetch it). Regenerate when a new release comes out.
//
//   cd api && npx tsx ../shared/plugin/global/tools/codab.mts [--cache <dir>]
//   --cache <dir>  where API responses are kept (default: kazamap-codab in the OS temp directory). Zips are not downloaded (only the listing and the head of the .dbf are read with Range).
//
// Needs network access (data.humdata.org and the S3 host its downloads redirect to). No npm dependencies (Node standard library only).
//
// Steps:
// 1. Collects cod-ab-* datasets with the HDX CKAN API (package_search) and keeps only those with the standard OCHA file (<iso3>_admin_boundaries.shp.zip)
//    (113 of 170 countries at the time of writing; the rest are older versions whose form differs per country, so they are not included: geoBoundaries covers them).
// 2. Reads the zip listing (the end of the file) with Range and counts the levels (<iso3>_admin<N>.shp). Reads the head of the .dbf with Range and checks the scenario's columns are all there.
// 3. Looks up the original source (source), producing organization (contributor), version and update date in the world-wide metadata (global_admin_boundaries_metadata_latest.csv).
//    Countries whose source or method mentions GADM may fall under GADM's terms (non-commercial), so their license class is usage_dependent.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { constants, inflateRawSync } from "node:zlib"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(HERE, "..", "codab_data.ts")
const API = "https://data.humdata.org/api/3/action"
const METADATA_DATASET = "cod-ab-global"
const METADATA_FILE_RE = /global_admin_boundaries_metadata_latest\.csv$/
const SHP_RE = /^https:\/\/data\.humdata\.org\/dataset\/[0-9a-f-]{36}\/resource\/([0-9a-f-]{36})\/download\/([a-z]{3})_admin_boundaries\.shp\.zip$/
/** Columns used by the scenario (N is the level; level 0 has no parent) */
const columnsOf = (level: number) => [
    `adm${level}_pcode`, `adm${level}_name`, `adm${level}_name1`, `adm${level}_name2`, `adm${level}_name3`,
    ...(level > 0 ? [`adm${level - 1}_pcode`, "adm0_pcode"] : []), "lang", "lang1", "lang2", "lang3", "valid_on", "version",
]

const args = process.argv.slice(2)
const cacheDir = args.includes("--cache") ? args[args.indexOf("--cache") + 1] : path.join(tmpdir(), "kazamap-codab")
mkdirSync(cacheDir, { recursive: true })

const getJson = async (url: string, cacheName: string): Promise<any> => {
    const file = path.join(cacheDir, cacheName)
    if (existsSync(file)) { return JSON.parse(readFileSync(file, "utf8")) }
    const res = await fetch(url)
    if (!res.ok) { throw new Error(`${res.status} ${url}`) }
    const text = await res.text()
    writeFileSync(file, text)
    return JSON.parse(text)
}

/** Redirect target of the HDX download URL (signed S3). Going through HDX for every Range request is slow, so it is resolved once per country. */
const resolve = (url: string): Promise<string> => retry(async () => {
    const res = await fetch(url, { redirect: "manual" })
    const location = res.headers.get("location")
    if (res.status < 300 || res.status >= 400 || !location) { throw new Error(`no redirect ${res.status} ${url}`) }
    return new URL(location, url).href
})

/** Retries up to 3 times with a pause when the connection drops (S3 sometimes drops it) */
const retry = async <T>(f: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) {
        try { return await f() } catch (e) {
            if (i >= 3) { throw e }
            await new Promise(r => setTimeout(r, 2000 * (i + 1)))
        }
    }
}

const rangeOf = (url: string, start: number, end: number): Promise<Buffer> => retry(async () => {
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } })
    if (res.status !== 206) { throw new Error(`range ${res.status} ${url}`) }
    return Buffer.from(await res.arrayBuffer())
})

interface ZipEntry { name: string, method: number, compressedSize: number, offset: number }

/** Zip listing (central directory). ZIP64 is not handled (COD-AB zips are small). */
const zipEntries = async (url: string, size: number): Promise<ZipEntry[]> => {
    const tailStart = Math.max(0, size - 65_557)
    const tail = await rangeOf(url, tailStart, size - 1)
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    if (eocd < 0) { throw new Error(`no EOCD: ${url}`) }
    const count = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    const cd = cdOffset >= tailStart ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize) : await rangeOf(url, cdOffset, cdOffset + cdSize - 1)
    const entries: ZipEntry[] = []
    for (let p = 0, i = 0; i < count; i++) {
        const nameLen = cd.readUInt16LE(p + 28)
        const extraLen = cd.readUInt16LE(p + 30)
        const commentLen = cd.readUInt16LE(p + 32)
        entries.push({ name: cd.subarray(p + 46, p + 46 + nameLen).toString("utf8"), method: cd.readUInt16LE(p + 10), compressedSize: cd.readUInt32LE(p + 20), offset: cd.readUInt32LE(p + 42) })
        p += 46 + nameLen + extraLen + commentLen
    }
    return entries
}

/** Column names of the .dbf (the first 8 KB is inflated and read) */
const dbfColumns = async (url: string, e: ZipEntry): Promise<string[]> => {
    const local = await rangeOf(url, e.offset, e.offset + 29)
    const dataStart = e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
    const raw = await rangeOf(url, dataStart, dataStart + Math.min(e.compressedSize, 8192) - 1)
    const head = e.method === 0 ? raw : inflateRawSync(raw, { finishFlush: constants.Z_SYNC_FLUSH })
    const headerLen = head.readUInt16LE(8)
    const cols: string[] = []
    for (let p = 32; p + 32 <= headerLen && head[p] !== 0x0d; p += 32) { cols.push(head.subarray(p, p + 11).toString("latin1").replace(/\0.*$/s, "")) }
    return cols
}

/** CSV (RFC 4180; handles newlines and "" inside quotes) */
const parseCsv = (text: string): Record<string, string>[] => {
    const rows: string[][] = []
    let row: string[] = [], cell = "", quoted = false
    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (quoted) {
            if (c === "\"" && text[i + 1] === "\"") { cell += "\""; i++ } else if (c === "\"") { quoted = false } else { cell += c }
        } else if (c === "\"") { quoted = true } else if (c === ",") { row.push(cell); cell = "" } else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") { i++ }
            row.push(cell); rows.push(row); row = []; cell = ""
        } else { cell += c }
    }
    if (cell !== "" || row.length > 0) { row.push(cell); rows.push(row) }
    const [header, ...body] = rows
    return body.filter(r => r.length === header.length).map(r => Object.fromEntries(header.map((h, i) => [h.replace(/^﻿/, ""), r[i]])))
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

const main = async () => {
    const meta = await getJson(`${API}/package_show?id=${METADATA_DATASET}`, "global.json")
    const metaUrl: string = meta.result.resources.map((r: any) => r.url).find((u: string) => METADATA_FILE_RE.test(u))
    const metaRows = parseCsv(await (await fetch(metaUrl)).text())
    const metaOf = new Map(metaRows.map(r => [r.country_iso3, r]))

    const packages: any[] = []
    for (let start = 0; ; start += 100) {
        const page = await getJson(`${API}/package_search?q=name:cod-ab-*&rows=100&start=${start}`, `search_${start}.json`)
        packages.push(...page.result.results)
        if (packages.length >= page.result.count || page.result.results.length === 0) { break }
    }

    const licenses: [string, string, string][] = []
    const licenseIndex = (name: string, cls: string, url: string) => {
        const i = licenses.findIndex(l => l[0] === name && l[1] === cls)
        return i >= 0 ? i : licenses.push([name, cls, url]) - 1
    }
    const skipped: string[] = []
    /** One country: the number of levels, and columns that do not match (stops if any) */
    const inspect = async (p: any) => {
        const shp = p.resources.map((r: any) => ({ r, m: SHP_RE.exec(r.url) })).find((x: any) => x.m)
        if (!shp || p.name !== `cod-ab-${shp.m[2]}`) { skipped.push(p.name); return null }
        const iso = shp.m[2] as string
        const iso3 = iso.toUpperCase()
        const m = metaOf.get(iso3)
        if (!m) { skipped.push(`${p.name} (not in the world-wide metadata)`); return null }
        const size = Number(shp.r.size)
        const s3 = await resolve(shp.r.url)
        const entries = await zipEntries(s3, size)
        const levels = entries.map(e => new RegExp(`^${iso}_admin(\\d)\\.shp$`).exec(e.name)?.[1]).filter(Boolean).map(Number).sort()
        const maxLevel = Math.max(...levels)
        if (levels.join() !== [...Array(maxLevel + 1).keys()].join()) { skipped.push(`${p.name} (levels missing: ${levels.join()})`); return null }
        for (const level of levels) {
            const dbf = entries.find(e => e.name === `${iso}_admin${level}.dbf`)
            const cols = dbf ? await dbfColumns(s3, dbf) : []
            const missing = columnsOf(level).filter(c => !cols.includes(c))
            if (missing.length > 0) { throw new Error(`${iso} admin${level}: missing ${missing.join(", ")}`) }
            if (!entries.some(e => e.name === `${iso}_admin${level}.cpg`)) { throw new Error(`${iso} admin${level}: no .cpg`) }
        }
        const gadm = /gadm/i.test(`${m.source} ${m.methodology_dataset}`)
        console.error(`${iso3} admin0-${maxLevel} ${(size / 1e6).toFixed(1)} MB${gadm ? " GADM" : ""}`)
        return { p, iso3, resource: shp.m[1] as string, maxLevel, size, gadm, m }
    }
    const sorted = packages.sort((a, b) => a.name.localeCompare(b.name))
    const inspected: Awaited<ReturnType<typeof inspect>>[] = []
    for (let i = 0; i < sorted.length; i += 4) { inspected.push(...await Promise.all(sorted.slice(i, i + 4).map(inspect))) }
    // License numbers follow name order (so the output is the same even though countries are inspected in parallel)
    const rows = inspected.flatMap(x => x ? [x] : []).map(({ p, iso3, resource, maxLevel, size, gadm, m }) => {
        const license = gadm
            ? licenseIndex(`${p.license_title} (source includes GADM)`, "usage_dependent", "https://gadm.org/license.html")
            : licenseIndex(p.license_title, p.license_id === "cc-by-igo" || p.license_id === "cc-by" ? "open" : "usage_dependent", p.license_url ?? "")
        return `    ${JSON.stringify([iso3, resource, maxLevel, size, license, oneLine(m.source), oneLine(m.contributor), m.version, m.date_updated])},`
    })
    skipped.sort()

    const out = `// List of HDX COD-AB per-country files in the standard OCHA form. Generated (do not edit by hand).
// Built by shared/plugin/global/tools/codab.mts from the HDX CKAN API (cod-ab-*) and the world-wide metadata (cod-ab-global).
// Not included: ${skipped.join(", ")}

/** [license name (HDX wording), class, page] */
export const CODAB_LICENSES: readonly (readonly [name: string, licenseClass: "open" | "usage_dependent", url: string])[] = [
${licenses.map(l => `    ${JSON.stringify(l)},`).join("\n")}
]

/** [alpha-3, HDX resource UUID, lowest level, zip size (bytes), index into CODAB_LICENSES, original source, producing organization, version, update date] */
export const CODAB_FILES: readonly (readonly [iso3: string, resource: string, maxLevel: number, bytes: number, license: number, source: string, contributor: string, version: string, updated: string])[] = [
${rows.join("\n")}
]
`
    writeFileSync(OUT, out)
    console.error(`${rows.length} countries → ${OUT}`)
}

await main()
