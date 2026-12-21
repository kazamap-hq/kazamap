// Contract test harness. Runs the cases (test/contract.json) through the pack's definitions and compares the result with
// test/contract.golden.json. Besides golden, it fails unless:
//   - The pack loads on its own (LoadPacks checks)
//   - Every definition has cases (normalizers, code keys, grids, readers, scenarios, geocoders, SRID hints)
//   - The JS and SQL versions agree (DuckDB macros for normalizers and grids, PG expressions for code keys)
//   - Every SRID in the table (srids) is found in PROJ, and candidates and alternative datums are in the table
//   - Readers can read the sample files
//   - Keys of the text translations (texts) exist in the core, and {...} placeholders match the core's English
//
// DuckDB and PG (node-pg) come from the api, so run it from the api directory:
//   cd api && npx tsx ../plugin-api/harness/run.ts <pack dir (e.g. ../plugins/us_all/us; for a bundling pack, each pack in it)> [--update] [--require-pg]
//   (npm run plugin:test -- <pack dir>)
// --update: rewrites golden (always read the diff). --require-pg: fails if PG cannot be reached (CI).
// PG connection: KAZAMAP_CONTRACT_PG_URL -> GOLDEN_SUPERUSER_URL (api/.env is read too) -> the golden default. Only SELECTs expressions in PG and creates nothing
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CheckPackCode } from "../check_code"
import { ImportGuardedPack } from "../guarded_import"
import { ApplySqlTemplate, type PackBBox, PointInBBox } from "../index"
import type { ContractCases, FileSample } from "./cases"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../../api")
const requireApi = createRequire(path.join(API_DIR, "package.json"))

const args = process.argv.slice(2)
const packDir = args.find(a => !a.startsWith("--"))
if (!packDir) {
    console.error("usage: npx tsx ../plugin-api/harness/run.ts <pack dir> [--update] [--require-pg]")
    process.exit(2)
}
const UPDATE = args.includes("--update") || process.env.UPDATE_GOLDEN === "1"
const REQUIRE_PG = args.includes("--require-pg")
const PACK_DIR = path.resolve(packDir)
const TEST_DIR = path.join(PACK_DIR, "test")
const CASES_PATH = path.join(TEST_DIR, "contract.json")
const GOLDEN_PATH = path.join(TEST_DIR, "contract.golden.json")

const failures: string[] = []
const fail = (message: string) => { failures.push(message) }

// ------------------------------------------------------------------ load the pack and register only this pack

const manifest = JSON.parse(readFileSync(path.join(PACK_DIR, "kazamap-plugin.json"), "utf8")) as { id?: string, bbox?: PackBBox, name?: Record<string, string> }
/** Languages whose display names are kept in the results: those in the pack's name (manifest.name), in written order. en_US if none */
const LABEL_LOCALES = Object.keys(manifest.name ?? {}).length ? Object.keys(manifest.name!) : ["en_US"]
// A pack that failed the code check is not loaded (loading it would run the pack's code inside CI)
const sharedDir = path.join(PACK_DIR, "shared")
const codeFiles = existsSync(sharedDir)
    ? (readdirSync(sharedDir, { recursive: true }) as string[]).map(f => path.join(sharedDir, f)).filter(f => /\.(?:ts|tsx|js|mjs|cjs|mts|cts|jsx)$/.test(f))
    : []
const codeErrors = CheckPackCode(PACK_DIR, codeFiles).errors
if (codeErrors.length) {
    console.error(`[CONTRACT] NG the pack fails the code check (${codeErrors.length}), so it is not loaded (see plugin-api/check.ts):\n  ${codeErrors.slice(0, 5).join("\n  ")}`)
    process.exit(1)
}
// Load from the copy rewritten by the run-time guard (a[k] rewriting), so it runs the same code as the build
const imported = await ImportGuardedPack(PACK_DIR)
const registry = await import("../../shared/plugin/registry")
// The range data file list (list.data) is JSON in the pack directory (read and then passed through the values check, as in the api)
registry.UseScopeDataLoader((p, file) => JSON.parse(readFileSync(path.join(p.dir!, file), "utf8")))
const { failures: loadFailures, packs } = registry.UsePluginModules([{ manifest, pack: imported.default, guarded: imported.guarded, dir: PACK_DIR }])
if (loadFailures.length || !packs.length) {
    console.error("[CONTRACT]", `the pack failed to load: ${loadFailures.map(f => f.error).join("; ")}`)
    process.exit(1)
}
const pack = packs[0].pack
const id = packs[0].manifest.id

if (!existsSync(CASES_PATH)) {
    console.error("[CONTRACT]", `${path.relative(process.cwd(), CASES_PATH)} not found (a pack needs contract test cases; see docs/plugins/README.md §6)`)
    process.exit(1)
}
const cases = JSON.parse(readFileSync(CASES_PATH, "utf8")) as ContractCases

const { IngestMacrosSql } = await import("../../shared/ingest/duckdb_types")
const { ScenarioDownloads, ScenarioScopeIssues, DetectScenarioFile, CanAcquireScenario } = await import("../../shared/ingest/scenarios")
const { DetectColumnPresets, ColumnPresetColumnOf } = await import("../../shared/ingest/column_presets")
const { IsNoteRow, IsTotalRow } = await import("../../shared/ingest/sheet_layout")
const { OpenIngestDuckDB } = await import("../../api/src/manager/ingest/duckdb")

const { instance, connection: duck } = await OpenIngestDuckDB()
for (const sql of IngestMacrosSql()) { await duck.run(sql) }

/** A string literal (for both DuckDB and PG) */
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`
const duckValue = async (expr: string) => (await duck.runAndReadAll(`SELECT ${expr} AS v`)).getRowObjectsJS()[0].v as unknown
const round = (n: number, digits = 9) => Number(n.toFixed(digits))
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16)

/** Whether every definition has cases (fails for those without) */
const covered = (kind: string, ids: string[], section: Record<string, unknown> | undefined) => {
    for (const d of ids) {
        if (!section?.[d]) { fail(`${kind} "${d}" has no contract samples`) }
    }
    for (const d of Object.keys(section ?? {})) {
        if (!ids.includes(d)) { fail(`${kind} "${d}" in contract.json is not defined in the pack`) }
    }
}

const result: Record<string, unknown> = { pack: id }

// ------------------------------------------------------------------ normalizers (JS and DuckDB macros)

const normalizers = pack.normalizers ?? []
covered("normalizer", normalizers.map(d => d.id), cases.normalizers)
if (normalizers.length) {
    result.normalizers = Object.fromEntries(await Promise.all(normalizers.map(async def => {
        const sample = cases.normalizers?.[def.id]
        const values = []
        for (const v of sample?.values ?? []) {
            const js = def.apply(v)
            const sql = await duckValue(ApplySqlTemplate(def.sql, lit(v)))
            if (js !== sql) { fail(`normalizer ${def.id}: ${JSON.stringify(v)} js=${JSON.stringify(js)} sql=${JSON.stringify(sql)}`) }
            values.push({ value: v, result: js, looksLike: def.looksLike(v) })
        }
        return [def.id, { values }] as const
    })))
}

// ------------------------------------------------------------------ code keys (JS and PG expressions)

type PgClient = { connect: () => Promise<void>, query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>, end: () => Promise<void> }
const connectPg = async (): Promise<PgClient | null> => {
    try { requireApi("dotenv").config({ path: path.join(API_DIR, ".env"), quiet: true }) } catch { /* .env is optional */ }
    const url = process.env.KAZAMAP_CONTRACT_PG_URL ?? process.env.GOLDEN_SUPERUSER_URL ?? "postgres://kazamap:kazamap_init@localhost:5433/kazamap_golden"
    const { Client } = requireApi("pg") as { Client: new (o: { connectionString: string, connectionTimeoutMillis: number }) => PgClient }
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 3000 })
    try {
        await client.connect()
        console.info("[CONTRACT]", `keySql is checked on PG (${new URL(url).host})`)
        return client
    } catch (e) {
        const message = `PG (${new URL(url).host}) is not reachable, so keySql was not checked: ${(e as Error).message}`
        if (REQUIRE_PG) { fail(message) } else { console.warn("[CONTRACT]", message) }
        return null
    }
}

const codeKeys = pack.codeKeys ?? []
covered("code key", codeKeys.map(d => d.id), cases.codeKeys)
if (codeKeys.length) {
    const pg = await connectPg()
    const out: Record<string, unknown> = {}
    for (const def of codeKeys) {
        const sample = cases.codeKeys?.[def.id]
        const values = sample?.values ?? []
        const keys = values.map(v => def.normalize(v))
        if (pg) {
            // Only SELECTs the column expression wrapped in keySql (values are bind parameters)
            const rows = (await pg.query(`SELECT ${ApplySqlTemplate(def.keySql, "v")} AS k FROM unnest($1::text[]) WITH ORDINALITY AS u(v, i) ORDER BY i`, [values])).rows
            rows.forEach((r, i) => {
                if (r.k !== keys[i]) { fail(`code key ${def.id}: ${JSON.stringify(values[i])} js=${JSON.stringify(keys[i])} pg=${JSON.stringify(r.k)}`) }
            })
        }
        out[def.id] = {
            values: values.map((v, i) => ({ value: v, key: keys[i] })),
            columns: (sample?.columns ?? []).map(c => ({ name: c.name, looksLike: def.looksLike(c.name, c.values) })),
        }
    }
    await pg?.end()
    result.codeKeys = out
}

// ------------------------------------------------------------------ grids (JS and DuckDB macros)

const grids = pack.grids ?? []
covered("grid", grids.map(d => d.id), cases.grids)
if (grids.length) {
    const out: Record<string, unknown> = {}
    for (const def of grids) {
        const sample = cases.grids?.[def.id]
        const values = []
        for (const v of sample?.values ?? []) {
            const js = def.bounds(v)
            const row = (await duck.runAndReadAll(`SELECT ST_XMin(g) AS minX, ST_YMin(g) AS minY, ST_XMax(g) AS maxX, ST_YMax(g) AS maxY FROM (SELECT ${ApplySqlTemplate(def.sql, lit(v))} AS g)`)).getRowObjectsJS()[0] as Record<string, number | null>
            const sql = row.minX === null ? null : { minX: row.minX, minY: row.minY!, maxX: row.maxX!, maxY: row.maxY! }
            const same = js === null || sql === null
                ? js === sql
                : (["minX", "minY", "maxX", "maxY"] as const).every(k => Math.abs(js[k] - sql[k]) < 1e-9)
            if (!same) { fail(`grid ${def.id}: ${JSON.stringify(v)} js=${JSON.stringify(js)} sql=${JSON.stringify(sql)}`) }
            values.push({ value: v, bounds: js && { minX: round(js.minX), minY: round(js.minY), maxX: round(js.maxX), maxY: round(js.maxY) } })
        }
        out[def.id] = { srid: def.srid, values, columns: (sample?.columns ?? []).map(c => ({ name: c.name, looksLike: def.looksLike(c.name, c.values) })) }
    }
    result.grids = out
}

// ------------------------------------------------------------------ SRID (table found in PROJ, hints, transform samples)

if (pack.srid) {
    // The table (srids etc.) may be only in a CRS pack and subdivisions only in a region pack. Missing fields are empty
    const provider = { srids: [], candidates: [], datumVariants: {}, ...pack.srid }
    const known = new Set(provider.srids.map(e => e.srid))
    const unknownToProj: number[] = []
    for (const e of provider.srids) {
        try {
            await duckValue(`ST_AsText(ST_Transform(ST_Point(0, 0), 'EPSG:${Math.trunc(e.srid)}', 'EPSG:4326', always_xy := true))`)
        } catch {
            unknownToProj.push(e.srid)
        }
    }
    if (unknownToProj.length) { fail(`srid: not known to PROJ: ${unknownToProj.join(", ")}`) }
    const outside = [
        ...provider.candidates.map(c => c.srid),
        ...Object.entries(provider.datumVariants).flatMap(([k, v]) => [Number(k), ...v]).filter(s => s !== 4326),
    ].filter(s => !known.has(s))
    if (outside.length) { fail(`srid: candidates / datumVariants not in srids: ${[...new Set(outside)].join(", ")}`) }
    if (provider.hints && !cases.srid?.hints?.length) { fail("srid: hints has no contract samples") }
    const bbox = manifest.bbox
    /** Tolerance from the expected position (degrees, about 100 m; covers datum differences and whether PROJ grids are installed) */
    const POINT_TOLERANCE = 0.001
    const points = []
    for (const p of cases.srid?.points ?? []) {
        const row = (await duck.runAndReadAll(`SELECT ST_X(g) AS x, ST_Y(g) AS y FROM (SELECT ST_Transform(ST_Point(${Number(p.x)}, ${Number(p.y)}), 'EPSG:${Math.trunc(p.srid)}', 'EPSG:4326', always_xy := true) AS g)`)).getRowObjectsJS()[0] as { x: number, y: number }
        const inBBox = bbox ? PointInBBox(row.x, row.y, bbox) : null
        if (inBBox === false) { fail(`srid: the point ${JSON.stringify(p)} is outside the pack bbox after transforming (${row.x}, ${row.y})`) }
        // Expected position (only when given). Swapped x and y are not always caught by the bbox
        if (p.lon !== undefined && p.lat !== undefined && (Math.abs(row.x - p.lon) > POINT_TOLERANCE || Math.abs(row.y - p.lat) > POINT_TOLERANCE)) {
            fail(`srid: the point ${JSON.stringify(p)} transforms to (${row.x}, ${row.y}), not the expected lon/lat`)
        }
        points.push({ ...p, lon: round(row.x, 6), lat: round(row.y, 6), inBBox })
    }
    result.srid = {
        srids: provider.srids.length,
        candidates: provider.candidates.length,
        hints: (cases.srid?.hints ?? []).map(text => ({ text, ...provider.hints?.(text) })),
        points,
    }
}

// ------------------------------------------------------------------ format readers

const readers = pack.readers ?? []
covered("reader", readers.map(d => d.id), cases.readers)
if (readers.length) {
    const out: Record<string, unknown> = {}
    for (const def of readers) {
        const files = cases.readers?.[def.id] ?? []
        const names = files.map(f => f.name ?? path.basename(f.file))
        const samples = []
        for (const [i, f] of files.entries()) {
            const text = readFileSync(path.join(TEST_DIR, f.file), "utf8")
            const name = names[i]
            const cls = def.classOfName(name)
            const base = {
                file: f.file,
                name,
                detectHead: def.extensions.some(ext => name.toLowerCase().endsWith(ext)) && def.detectHead(text.slice(0, 4096)),
                class: cls,
                classLabel: cls === null ? null : Object.fromEntries(LABEL_LOCALES.map(locale => [locale, def.classLabel(cls, locale)])),
            }
            try {
                if (def.kind === "table") {
                    const scan = def.scan(text)
                    samples.push({
                        ...base,
                        isBundle: def.isBundle?.(name) ?? false,
                        classes: scan.classes,
                        tables: scan.classes.map(c => def.tableName(c)),
                        sidecar: scan.sidecar && { extension: scan.sidecar.extension, length: scan.sidecar.content.length, sha256: sha(scan.sidecar.content) },
                    })
                } else {
                    const header = def.parseHeader(text)
                    const { values, ...grid } = def.parse(text)
                    if (JSON.stringify(grid) !== JSON.stringify(header)) { fail(`reader ${def.id}: parseHeader and parse disagree on ${f.file}`) }
                    if (values.length !== grid.cols * grid.rows) { fail(`reader ${def.id}: ${f.file} has ${values.length} values for ${grid.cols}x${grid.rows}`) }
                    const data = [...values].filter(v => v !== def.nodata)
                    samples.push({
                        ...base,
                        header,
                        values: { count: values.length, nodata: values.length - data.length, min: data.length ? Math.min(...data) : null, max: data.length ? Math.max(...data) : null, sha256: sha(Buffer.from(values.buffer).toString("base64")) },
                    })
                }
            } catch (e) {
                fail(`reader ${def.id}: cannot read ${f.file}: ${(e as Error).message}`)
                samples.push({ ...base, error: (e as Error).message })
            }
        }
        out[def.id] = {
            kind: def.kind,
            detectArchive: def.detectArchive(names),
            ...(def.kind === "raster" ? { defaultClass: def.defaultClass(names.map(n => def.classOfName(n)).filter((c): c is string => c !== null)) } : {}),
            samples,
        }
    }
    result.readers = out
}

// ------------------------------------------------------------------ open data scenarios (ranges, URL expansion, file detection, column presets)

const scenarios = pack.scenarios ?? []
covered("scenario", scenarios.map(p => p.id), cases.scenarios)
if (scenarios.length) {
    const fileSample = (f: FileSample) => ({
        format: f.format,
        columns: f.columns.map(c => typeof c === "string" ? { name: c, geometry: false } : { name: c.name, geometry: true }),
        values: new Map(Object.entries(f.values ?? {})),
    })
    const out: Record<string, unknown> = {}
    for (const scenario of scenarios) {
        const sample = cases.scenarios?.[scenario.id]
        if (scenario.acquire && !sample?.scopes?.length) { fail(`scenario "${scenario.id}": acquire needs scopes samples`) }
        if (scenario.detect && !sample?.files?.length) { fail(`scenario "${scenario.id}": detect needs files samples`) }
        if (scenario.columnPreset && !sample?.columns?.length) { fail(`scenario "${scenario.id}": columnPreset needs columns samples`) }
        out[scenario.id] = {
            scopes: (sample?.scopes ?? []).map(scopes => {
                const issues = ScenarioScopeIssues(scenario, scopes)
                return { scopes, issues, downloads: !issues.length && CanAcquireScenario(scenario) ? ScenarioDownloads(scenario, scopes) : null }
            }),
            files: (sample?.files ?? []).map(f => ({ file: f, detected: DetectScenarioFile(fileSample(f))?.id ?? null })),
            columns: (sample?.columns ?? []).map(sources => ({
                sources,
                detected: DetectColumnPresets(sources).map(d => ({
                    preset: d.preset.id,
                    matched: d.matched,
                    columns: Object.fromEntries(sources.map(s => [s, ColumnPresetColumnOf(d.preset, s)?.name ?? null])),
                })),
            })),
        }
    }
    result.scenarios = out
}

// ------------------------------------------------------------------ geocoders (address parsing; the SQL that looks up coordinates is covered by the core's golden)

/** A small CSV reader ("..." quoting and "" escapes; empty cells are null) */
const parseCsv = (text: string): Record<string, string | null>[] => {
    const rows: string[][] = []
    let row: string[] = [], cell = "", quoted = false
    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (quoted) {
            if (c === "\"" && text[i + 1] === "\"") { cell += "\""; i++ } else if (c === "\"") { quoted = false } else { cell += c }
        } else if (c === "\"") { quoted = true }
        else if (c === ",") { row.push(cell); cell = "" }
        else if (c === "\n" || c === "\r") {
            if (c === "\r" && text[i + 1] === "\n") { i++ }
            row.push(cell); rows.push(row); row = []; cell = ""
        } else { cell += c }
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row) }
    const [header, ...body] = rows.filter(r => r.some(c => c !== ""))
    return body.map(r => Object.fromEntries(header.map((h, i) => [h, r[i] === undefined || r[i] === "" ? null : r[i]])))
}

const geocoders = pack.geocoders ?? []
covered("geocoder", geocoders.map(d => d.id), cases.geocoders)
if (geocoders.length) {
    const empty = (v: string | null | undefined) => v === null || v === undefined || v === ""
    const matches = (row: Record<string, string | null>, f: { absent?: string[], present?: string[] }) =>
        (f.absent ?? []).every(r => empty(row[r])) && (f.present ?? []).every(r => !empty(row[r]))
    const out: Record<string, unknown> = {}
    for (const def of geocoders) {
        const sample = cases.geocoders?.[def.id]
        if (!sample) { continue }
        // Pass the dictionary in the same order as the core (api manager/ingest/geocode.ts): build with the base rows, add the rows of the
        // divisions the address needs, then parse. Geocoders without a dictionary (the US one) are built with no rows and no divisions
        const dict = def.dictionary
        if (!dict !== !sample.dictionary) { fail(`geocoder ${def.id}: the contract sample must have a dictionary exactly when the geocoder has one`) }
        const rows = dict && sample.dictionary ? parseCsv(readFileSync(path.join(TEST_DIR, sample.dictionary), "utf8")) : []
        const missing = dict?.columns.find(c => rows.length && !(c in rows[0]))
        if (missing) { fail(`geocoder ${def.id}: ${sample.dictionary} has no column "${missing}"`) }
        const pick = (r: Record<string, string | null>) => Object.fromEntries((dict?.columns ?? []).map(c => [c, r[c] ?? null]))
        const parser = def.createParser(dict ? rows.filter(r => matches(r, dict.base)).map(pick) : [])
        const addresses = []
        for (const address of sample.addresses) {
            const partitions = dict ? parser.partitions(address) : []
            for (const key of partitions) {
                if (dict && !parser.hasPartition(key)) {
                    parser.addPartition(key, rows.filter(r => r[dict.partition.role] === key && matches(r, dict.partition.where)).map(pick))
                }
            }
            const parsed = parser.parse(address)
            const unknown = Object.keys(parsed).filter(k => !def.fields.includes(k))
            if (unknown.length) { fail(`geocoder ${def.id}: parse returned fields not in fields: ${unknown.join(", ")}`) }
            addresses.push({ address, partitions, parsed: Object.fromEntries(Object.entries(parsed).filter(([, v]) => v !== null)) })
        }
        out[def.id] = {
            columns: (sample.columns ?? []).map(c => ({ name: c.name, looksLike: def.looksLike?.(c.name, c.values) ?? null })),
            addresses,
        }
    }
    result.geocoders = out
}

// ------------------------------------------------------------------ word dictionary

// Cases are required only when there are words for total rows or note rows (some region packs only have column name words). With cases, the result is reported
if (pack.words && (cases.words?.rows.length || pack.words.totalRow?.length || pack.words.noteRowPatterns?.length)) {
    if (!cases.words?.rows.length) { fail("words has no contract samples") }
    result.words = (cases.words?.rows ?? []).map(cells => ({ cells, total: IsTotalRow(cells), note: IsNoteRow(cells) }))
}

// ------------------------------------------------------------------ text translations

// Keys the core does not have and translations with different placeholders are never used (CodeTextsFor and TextsFor fall back to English), so they fail here.
// The same for mail, notifications and names (mail, notify, names: MAIL_TEXTS, NOTIFY_TEXTS, NAME_TEXTS in api/src/manager/mail_texts.ts).
// Date formats for xlsx export (xlsxDates) are XLSX_DATE_TEXTS in api/src/manager/data_export/zip.ts.
// Definition translations (defs) are only checked for kind (DEF_TEXT_KINDS) and tree shape (string leaves). The translated definitions are
// often in other packs (ja_jp translates jp and the world-wide layers), and this harness loads only one pack, so ids and fields are not
// checked against definitions (missing ones are simply unused when laid over; shared/plugin/def_texts.ts)
if (pack.texts) {
    const { CODE_TEXTS, CodeTextPlaceholders } = await import("../../shared/style/export/code")
    const { MAIL_TEXTS, NOTIFY_TEXTS, NAME_TEXTS } = await import("../../api/src/manager/mail_texts")
    const { DEF_TEXT_KINDS } = await import("../index")
    const { XLSX_DATE_TEXTS } = await import("../../api/src/manager/data_export/zip")
    const CORE_TEXTS = { mail: MAIL_TEXTS, notify: NOTIFY_TEXTS, names: NAME_TEXTS, xlsxDates: XLSX_DATE_TEXTS } as Record<"mail" | "notify" | "names" | "xlsxDates", Record<string, string>>
    const out: Record<string, { styleExportCode: string[], mail?: string[], notify?: string[], names?: string[], xlsxDates?: string[], defs?: Record<string, string[]> }> = {}
    const checkKeys = (locale: string, field: string, texts: Record<string, string>, core: Record<string, string>, placeholders: (t: string) => string[]) => {
        for (const [key, text] of Object.entries(texts)) {
            const base = Object.hasOwn(core, key) ? core[key] : undefined
            if (base === undefined) { fail(`texts.${locale}.${field}.${key}: no such key in the core texts`); continue }
            if (typeof text !== "string") { fail(`texts.${locale}.${field}.${key}: not a string`); continue }
            if (placeholders(text).join() !== placeholders(base).join()) {
                fail(`texts.${locale}.${field}.${key}: placeholders {${placeholders(text).join("}, {")}} differ from the core text`)
            }
        }
    }
    /** Whether every leaf of a translation tree is a string (DefTextTree). Returns the paths that are not */
    const badLeaves = (tree: unknown, at: string): string[] =>
        typeof tree === "string" ? []
            : Array.isArray(tree) ? tree.flatMap((t, i) => badLeaves(t, `${at}[${i}]`))
                : tree !== null && typeof tree === "object" ? Object.entries(tree).flatMap(([k, t]) => badLeaves(t, `${at}.${k}`))
                    : [at]
    for (const [locale, texts] of Object.entries(pack.texts)) {
        const code = texts.styleExportCode ?? {}
        checkKeys(locale, "styleExportCode", code, CODE_TEXTS as Record<string, string>, CodeTextPlaceholders)
        out[locale] = { styleExportCode: Object.keys(code).sort() }
        for (const field of ["mail", "notify", "names", "xlsxDates"] as const) {
            const t = texts[field]
            if (!t) { continue }
            checkKeys(locale, field, t, CORE_TEXTS[field], registry.TextPlaceholders)
            out[locale][field] = Object.keys(t).sort()
        }
        if (texts.defs) {
            const defs: Record<string, string[]> = {}
            for (const [kind, byId] of Object.entries(texts.defs)) {
                if (!(DEF_TEXT_KINDS as readonly string[]).includes(kind)) { fail(`texts.${locale}.defs.${kind}: no such kind (${DEF_TEXT_KINDS.join(", ")})`); continue }
                for (const bad of badLeaves(byId, `texts.${locale}.defs.${kind}`)) { fail(`${bad}: a translation must be a string`) }
                defs[kind] = Object.keys(byId ?? {}).sort()
            }
            out[locale].defs = defs
        }
    }
    result.texts = out
}

instance.closeSync()

// ------------------------------------------------------------------ compare with golden

const actual = JSON.stringify(result, null, 2) + "\n"
let goldenOk = true
if (UPDATE || !existsSync(GOLDEN_PATH)) {
    writeFileSync(GOLDEN_PATH, actual)
    console.info("[CONTRACT]", `written: ${path.relative(process.cwd(), GOLDEN_PATH)}`)
} else if (readFileSync(GOLDEN_PATH, "utf8") !== actual) {
    const out = GOLDEN_PATH.replace(/\.json$/, ".actual.json")
    writeFileSync(out, actual)
    console.error("[CONTRACT]", `golden mismatch. diff ${path.relative(process.cwd(), GOLDEN_PATH)} ${path.relative(process.cwd(), out)}`)
    goldenOk = false
}
for (const f of failures) { console.error("[CONTRACT]", "FAIL", f) }
if (failures.length || !goldenOk) { process.exit(1) }
console.info("[CONTRACT]", `ok ${id}`)
