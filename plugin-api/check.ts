// Judges a PR to an official pack. What a machine can decide fails here; what a person must look at (SQL, fetch hosts,
// font licenses, boundary lines) is listed. Authors of their own packs can run the same locally. Contract tests (harness/run.ts) run separately.
//
//   cd api && npx tsx ../plugin-api/check.ts ../plugins/all_jp/jp [--official] [--base <git ref or directory>] [--full] [--json <file>]
//   (npm run plugin:check -- ../plugins/all_jp/jp)
// --official: judge as an official pack (fails without maintainers). With GITHUB_STEP_SUMMARY, appends the result as Markdown.
// --base: diff mode. Compares snapshots (snapshot.ts) of the base version (the PR base: a git ref of the pack, or a pack directory) and
//         the current version, and reports a level (L0-L4) per changed item and for the whole PR. The human lists show changes only
//         (everything with --full). The base pack is loaded in this process (its code runs; the base is a signed, merged version,
//         so the risk is the same as now)
// --json: writes the result (level, changes, current snapshot) as JSON (the pack repository's CI uses it to set labels)
//
// What is judged:
//   1. The shared part depends on no Node API, network access or run-time code generation (syntax tree and type allowlist; check_code.ts)
//   2. Imports only the contract (kazamap-plugin-api, types only) and files in the pack; no npm dependencies of its own
//   3. SQL is only expression templates and macros, and passes the syntax tree allowlist (sql_allow.ts: functions, operators, types,
//      node kinds; no tables or table functions)
//   4. Fetch hosts are written statically in the manifest (checked by LoadPacks). The host list goes to human review
//   5. Scenarios have a license and attribution (LoadPacks' zod), and basemaps (raster) have attribution
//   6. Font sources are declared in data/fonts.json (no shell), pinned by version and sha256, with the full license text
//   7. Contract test cases and golden files exist
//   8. kazamap-plugin.json has maintainers
//   9. A person reviews the disputed-territory lines of scenarios with boundaries (boundary in reference data)
//  10. Region master data files exist and their rows pass the check (a person reviews the attribution)
//  11. Basemap styles (data/styles): name, kind and size, and that they only fetch from https or files of the same pack (a person reviews the hosts).
//      Shape of basemap tone and accent colors
//  12. Symbols in date format candidates (dateFormats) (the era table and AM/PM words are checked by LoadPacks)
//  13. Attribution is only text and http/https links (it is output as HTML in exported styles and tiles.json)
//  14. UI texts (webui/locales/<locale>/) only export default an object of strings (they run in the browser, so no code).
//      Missing and extra keys against the core's English are only listed as warnings, not failures (check_ui_texts.ts)
// SECURITY (pack review): this is input for the AI's first-pass judgment. Added SQL expressions and hosts, and boundary lines,
// are reviewed by a person even when this passes.
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CheckPackCode } from "./check_code"
import { CheckUiTexts } from "./check_ui_texts"
import { ImportGuardedPack } from "./guarded_import"
import {
    BASEMAP_STYLES_PATH, BASEMAP_TONES, CheckBasemapStyleFile, CheckFontSources, CheckGeneratedBasemapStyle, CheckMasterRows, GeneratedBasemapViews, type FontSourcesFile, GENERATED_SOURCE, GeneratedLayerZooms,
    MAP_PURPOSES, type PackBBox, ParseMasterLines, type RegionPack,
} from "./index"
import { DiffSnapshots, MakeSnapshot, type PackSnapshot, type SnapshotDiff } from "./snapshot"
import { ApiSqlParsers, CheckPackSql } from "./sql_allow"

const args = process.argv.slice(2)
/** Options that take a value (--base <ref>, --json <file>) */
const VALUE_FLAGS = ["--base", "--json"]
const flagValue = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const packDir = args.find((a, i) => !a.startsWith("--") && !VALUE_FLAGS.includes(args[i - 1]))
const BASE = flagValue("--base")
const JSON_OUT = flagValue("--json")
if (!packDir || (args.includes("--base") && (!BASE || BASE.startsWith("-"))) || (args.includes("--json") && !JSON_OUT)) {
    console.error("usage: npx tsx ../plugin-api/check.ts <pack dir> [--official] [--base <git ref | pack dir>] [--full] [--json <file>]")
    process.exit(2)
}
const OFFICIAL = args.includes("--official")
const FULL = args.includes("--full")
const PACK_DIR = path.resolve(packDir)
const dirId = path.basename(PACK_DIR)

const errors: string[] = []
const warnings: string[] = []
/** What goes to human review (heading -> items) */
const reviews = new Map<string, string[]>()
const review = (title: string, item: string) => { reviews.set(title, [...reviews.get(title) ?? [], item]) }

const rel = (p: string) => path.relative(PACK_DIR, p) || "."
const walk = (dir: string): string[] => existsSync(dir)
    ? readdirSync(dir).flatMap(name => {
        const p = path.join(dir, name)
        return statSync(p).isDirectory() ? (name === "node_modules" ? [p] : walk(p)) : [p]
    })
    : []

// ------------------------------------------------------------------ layout, dependencies

const manifestPath = path.join(PACK_DIR, "kazamap-plugin.json")
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown> : null
if (!manifest) { errors.push("kazamap-plugin.json is missing") }
if (manifest && manifest.id !== dirId) { errors.push(`kazamap-plugin.json: id (${String(manifest.id)}) differs from the directory name (${dirId})`) }
if (!existsSync(path.join(PACK_DIR, "shared/index.ts"))) { errors.push("shared/index.ts is missing") }
if (!readdirSync(PACK_DIR).some(n => /^(LICENSE|LICENCE|COPYING)(\.|$)/i.test(n))) { errors.push("LICENSE is missing") }
if (existsSync(path.join(PACK_DIR, "node_modules"))) { errors.push("node_modules is present (packs have no npm dependencies of their own)") }
const pkgPath = path.join(PACK_DIR, "package.json")
if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>
    const deps = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].filter(k => pkg[k] && Object.keys(pkg[k] as object).length)
    if (deps.length) { errors.push(`package.json has ${deps.join(", ")} (packs have no npm dependencies of their own; see docs/plugins/README.md, section 0)`) }
}
const maintainers = manifest?.maintainers as { name?: unknown, github?: unknown }[] | undefined
if (!maintainers?.length) { (OFFICIAL ? errors : warnings).push("kazamap-plugin.json has no maintainers (required for official packs; see plugin-api/ci/review-rules.md, section 5)") }
// Values still left as the template's or as placeholders put in by an AI (step 4 in docs/plugins/README.md)
const PLACEHOLDER_RE = /^(?:your[-_ ]|unconfirmed$|unknown$|tbd$|todo$|n\/?a$)/i
const placeholders = (maintainers ?? []).flatMap(m => [m.name, m.github]).filter(v => typeof v === "string" && PLACEHOLDER_RE.test(v.trim()))
if (placeholders.length) { (OFFICIAL ? errors : warnings).push(`kazamap-plugin.json: maintainers still have placeholder values (${placeholders.join(", ")})`) }
const bbox = manifest?.bbox as PackBBox | undefined
// Only region and CRS packs need a range (language and import packs have no region)
const needsBBox = ["region", "crs"].includes(String(manifest?.kind ?? "region"))
// The whole world written as an array of boxes ([[-180, -90, 180, 90]]) counts the same
const worldBBox = (b: PackBBox) => JSON.stringify(Array.isArray(b[0]) && b.length === 1 ? b[0] : b) === "[-180,-90,180,90]"
if (needsBBox && (!bbox || worldBBox(bbox))) {
    (OFFICIAL ? errors : warnings).push("kazamap-plugin.json: bbox is missing or still the whole world (write the region's extent; it is used to score SRIDs and to guess longitude and latitude)")
}

// ------------------------------------------------------------------ code (items 1, 2)

// Allowlist on the TS syntax tree and type checker (check_code.ts). Import specifiers (the contract as types only, within the pack only) are checked here too
const sharedDir = path.join(PACK_DIR, "shared")
const codeFiles = walk(sharedDir).filter(f => /\.(?:ts|tsx|js|mjs|cjs|mts|cts|jsx)$/.test(f))
const codeCheck = CheckPackCode(PACK_DIR, codeFiles)
for (const e of codeCheck.errors) { errors.push(`${e} (shared may use only allowed globals and syntax; see docs/plugins/README.md, section 0)`) }
for (const c of codeCheck.candidates) { review("Possible escape routes (a[k] with a string key, dynamic regular expressions; see plugin-api/ci/review-rules.md, section 1)", c) }
for (const r of codeCheck.regexps) { review("Regular expressions at risk of ReDoS (applied to user values on the api's event loop)", r) }
// webui/ (UI texts) is checked by CheckUiTexts below for "objects of strings only"
const otherCode = walk(PACK_DIR).filter(f => /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(f) && !f.startsWith(sharedDir + path.sep) && !f.startsWith(path.join(PACK_DIR, "test") + path.sep) && !f.startsWith(path.join(PACK_DIR, "webui") + path.sep))
for (const f of otherCode) { review("Code outside shared (runs only in the api)", rel(f)) }

// ------------------------------------------------------------------ UI texts (item 14)

const uiTexts = await CheckUiTexts(PACK_DIR)
errors.push(...uiTexts.errors)
warnings.push(...uiTexts.warnings)

// ------------------------------------------------------------------ base version (diff mode)

const registry = await import("../shared/plugin/registry")
// The range data file list (list.data) is JSON in the pack directory (read and then passed through the values check, as in the api)
registry.UseScopeDataLoader((p, file) => JSON.parse(readFileSync(path.join(p.dir!, file), "utf8")))
// Basemap accent colors. The shape check is the same as for the app.yaml definitions and GET /system/map
const { SplitBasemapColors } = await import("../shared/types/map")

/** Reads fonts.json and returns the declaration if it passes the check, null otherwise (check results are only reported on the current side) */
const readFontSources = (dir: string): FontSourcesFile | null => {
    const file = path.join(dir, "data/fonts.json")
    if (!existsSync(file)) { return null }
    try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as unknown
        return CheckFontSources(raw) ? null : raw as FontSourcesFile
    } catch { return null }
}

/**
 * Files in data/styles. errors are failures, urls are the https URLs each file fetches,
 * json are the style names (what a definition's url may point to)
 */
const readStyles = (dir: string): { errors: string[], urls: Map<string, string[]>, json: string[] } => {
    const out = { errors: [] as string[], urls: new Map<string, string[]>(), json: [] as string[] }
    const stylesDir = path.join(dir, "data/styles")
    if (!existsSync(stylesDir)) { return out }
    const entries = readdirSync(stylesDir, { withFileTypes: true })
    // Directories and symbolic links are not copied (gen.mjs does not copy them either)
    for (const e of entries.filter(e => !e.isFile())) { out.errors.push(`data/styles/${e.name}: not a regular file (do not put directories or symbolic links here)`) }
    const names = entries.filter(e => e.isFile()).map(e => e.name)
    for (const name of names) {
        const buf = readFileSync(path.join(stylesDir, name))
        let raw: unknown
        try { raw = JSON.parse(buf.toString("utf8")) } catch { out.errors.push(`data/styles/${name}: not valid JSON`); continue }
        const r = CheckBasemapStyleFile(dirId, name, buf.length, raw, names)
        if (r.error) { out.errors.push(`data/styles/${name}: ${r.error}`); continue }
        out.urls.set(name, r.urls)
        if (name.endsWith(".json")) { out.json.push(name) }
    }
    return out
}

/**
 * Style templates for basemaps built from masters (data/basemaps). errors are failures, warnings are files no definition uses,
 * urls are the https URLs each definition fetches. Same-origin files a template may point to are those in data/styles
 */
const readGeneratedStyles = (dir: string, p: RegionPack | null): { errors: string[], warnings: string[], urls: Map<string, string[]> } => {
    const out = { errors: [] as string[], warnings: [] as string[], urls: new Map<string, string[]>() }
    const basemapsDir = path.join(dir, "data/basemaps")
    const entries = existsSync(basemapsDir) ? readdirSync(basemapsDir, { withFileTypes: true }) : []
    for (const e of entries.filter(e => !e.isFile())) { out.errors.push(`data/basemaps/${e.name}: not a regular file (do not put directories or symbolic links here)`) }
    const stylesDir = path.join(dir, "data/styles")
    const styleFiles = existsSync(stylesDir) ? readdirSync(stylesDir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name) : []
    // Templates in variants follow the same rules (the PMTiles is the parent's, so source-layer is from the parent's layers)
    const defs = (p?.generatedBasemaps ?? []).flatMap(d => GeneratedBasemapViews(d).map(v => ({ ...v, layers: d.layers })))
    const used = new Set(defs.map(b => b.style))
    for (const e of entries.filter(e => e.isFile() && !used.has(`data/basemaps/${e.name}`))) { out.warnings.push(`data/basemaps/${e.name}: not used by any basemap built from masters (generatedBasemaps)`) }
    for (const b of defs) {
        const file = path.join(dir, b.style)
        const isFile = entries.some(e => e.isFile() && `data/basemaps/${e.name}` === b.style)
        if (!isFile) { out.errors.push(`Basemap built from masters ${b.id}: style template ${b.style} is missing`); continue }
        const buf = readFileSync(file)
        let raw: unknown
        try { raw = JSON.parse(buf.toString("utf8")) } catch { out.errors.push(`${b.style}: not valid JSON`); continue }
        const r = CheckGeneratedBasemapStyle(dirId, b, buf.length, raw, styleFiles)
        if (r.error) { out.errors.push(`${b.style} (${b.id}): ${r.error}`); continue }
        out.urls.set(b.id, r.urls)
    }
    return out
}

/**
 * Directory of the base version. A directory (with kazamap-plugin.json) is used as is; otherwise it is a git ref of the pack,
 * extracted to a temp directory with git archive. null if the base does not have the pack (a new pack)
 */
const baseDirOf = (base: string): string | null => {
    if (existsSync(path.join(path.resolve(base), "kazamap-plugin.json"))) { return path.resolve(base) }
    const top = execFileSync("git", ["-C", PACK_DIR, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
    // Paths are given relative to the repository root (with -C set to the pack, they would be relative to the pack)
    const git = (...a: string[]) => execFileSync("git", ["-C", top, ...a], { encoding: "utf8", maxBuffer: 1 << 30 }).trim()
    const relPack = path.relative(realpathSync(top), realpathSync(PACK_DIR)).split(path.sep).join("/")
    const commit = git("rev-parse", "--verify", "--quiet", `${base}^{commit}`)
    if (!git("ls-tree", "-d", commit, "--", relPack || ".")) { return null }
    const root = mkdtempSync(path.join(os.tmpdir(), "kz-base-"))
    process.on("exit", () => rmSync(root, { recursive: true, force: true }))
    const tar = execFileSync("git", ["-C", top, "archive", "--format=tar", commit, "--", relPack || "."], { maxBuffer: 1 << 30 })
    // If the pack is the git root (the pack's own repository), extract into a directory named after the pack id (the name is compared with the id below)
    const dest = relPack ? root : path.join(root, dirId)
    mkdirSync(dest, { recursive: true })
    execFileSync("tar", ["-x", "-C", dest], { input: tar })
    return relPack ? path.join(root, relPack) : dest
}

/** Snapshot of the base version. snapshot null means a new pack. error when it could not be read (the whole PR becomes L4 with everything listed) */
const loadBase = async (base: string): Promise<{ snapshot: PackSnapshot | null, error?: string }> => {
    let dir: string | null
    try { dir = baseDirOf(base) } catch (e) { return { snapshot: null, error: `cannot extract the base version ${base}: ${(e as Error).message.split("\n")[0]}` } }
    if (!dir) { return { snapshot: null } }
    // The temp directory is named after the pack id (git archive keeps paths; when a directory is given, its name is checked)
    if (path.basename(dir) !== dirId) { return { snapshot: null, error: `the base directory name (${path.basename(dir)}) differs from the pack id (${dirId})` } }
    const m = JSON.parse(readFileSync(path.join(dir, "kazamap-plugin.json"), "utf8")) as Record<string, unknown>
    const files = walk(path.join(dir, "shared")).filter(f => /\.(?:ts|tsx|js|mjs|cjs|mts|cts|jsx)$/.test(f))
    const check = CheckPackCode(dir, files)
    if (check.errors.length) { return { snapshot: null, error: `the base version fails the code check (${check.errors[0]})` } }
    try {
        const imported = await ImportGuardedPack(dir)
        const loaded = registry.UsePluginModules([{ manifest: m, pack: imported.default, guarded: imported.guarded, dir }])
        if (loaded.failures.length) { return { snapshot: null, error: `the current core cannot load the base version (${loaded.failures[0].error})` } }
        const basePack = loaded.packs[0]?.pack ?? null
        return {
            snapshot: MakeSnapshot({
                packDir: dir, id: dirId, pack: basePack, manifest: m, fontSources: readFontSources(dir),
                styleUrls: [...readStyles(dir).urls.values(), ...readGeneratedStyles(dir, basePack).urls.values()].flat(),
                codeFiles: files, candidates: check.candidates, regexps: check.regexps,
            }),
        }
    } catch (e) {
        return { snapshot: null, error: `cannot load the base version: ${(e as Error).message.split("\n")[0]}` }
    }
}
// Loaded before the current version, so the registry's load state left behind is the current version's
const baseState = BASE ? await loadBase(BASE) : null

// ------------------------------------------------------------------ load the pack (LoadPacks checks)

let pack: RegionPack | null = null
// A pack that failed the code check is not loaded (loading it would run its code in this process)
if (codeCheck.errors.length) {
    errors.push("The pack failed the code check, so it was not loaded (load checks, SQL and hosts were not checked)")
} else if (manifest && existsSync(path.join(PACK_DIR, "shared/index.ts"))) {
    try {
        // Load from the copy rewritten by the run-time guard (a[k] rewriting), so it runs the same code as the build
        const imported = await ImportGuardedPack(PACK_DIR)
        if (!imported.guarded) { errors.push("The guarded copy has no marker (shared/index.ts was not read)") }
        const loaded = registry.UsePluginModules([{ manifest, pack: imported.default, guarded: imported.guarded, dir: PACK_DIR }])
        for (const f of loaded.failures) { errors.push(`Load check (LoadPacks): ${f.error}`) }
        pack = loaded.packs[0]?.pack ?? null
    } catch (e) {
        errors.push(`cannot load shared/index.ts: ${(e as Error).message.split("\n")[0]}`)
    }
}

// ------------------------------------------------------------------ region masters

// Data files exist and rows pass the check (the same CheckMasterRows the core runs before copying). A person reviews the attribution
for (const m of pack?.masters ?? []) {
    const file = path.join(PACK_DIR, m.file)
    if (!existsSync(file)) { errors.push(`Master ${m.id}: data file ${m.file} is missing`); continue }
    const rows = ParseMasterLines(readFileSync(file, "utf8"))
    const error = typeof rows === "string" ? rows : CheckMasterRows(m, rows)
    if (error) { errors.push(`Master ${m.id} (${m.file}): ${error}`) }
    review("Region master sources", `${m.id}: ${Object.values(m.source.name)[0] ?? ""} (${m.source.license}, ${m.source.asOf})`)
}

// ------------------------------------------------------------------ date format candidates

// The era table and AM/PM words are checked by LoadPacks (checkDateWords in the registry). Format symbols in candidates are checked by the
// core's parser (era symbols are read with the era table of this pack or of the same build; here only this pack is loaded, so g and e
// in a pack without a table are only warnings)
if (pack?.dateFormats?.length) {
    const { ParseDateFormat } = await import("../shared/ingest/date_format")
    for (const f of pack.dateFormats) {
        const parsed = ParseDateFormat(f)
        if (!parsed.ok) { errors.push(`Date format candidate (dateFormats) "${f}": ${parsed.issue.code}${parsed.issue.symbol ? ` (${parsed.issue.symbol})` : ""}`) }
        else if (parsed.info.hasEra && !pack.eras?.length) { warnings.push(`Date format candidate (dateFormats) "${f}": uses an era symbol, but this pack has no era table (eras) (it does not work in a build without a pack that has one)`) }
    }
}

// ------------------------------------------------------------------ SQL (item 3)

// Syntax tree allowlist (sql_allow.ts). Parsing uses the api dependencies (libpg-query, and only json_serialize_sql in DuckDB)
if (pack) {
    const { parsers, close } = await ApiSqlParsers(createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../api/package.json")))
    const problems = await CheckPackSql(pack, dirId, parsers)
    close()
    for (const p of problems) { errors.push(`SQL allowlist (${p.where}): ${p.problem}`) }
}
// List for people (what passed the allowlist). In diff mode (--base) only changes are shown with their levels, and this list only with --full
for (const n of pack?.normalizers ?? []) {
    n.macros.forEach(m => review("SQL: DuckDB macros", `${n.id}: ${m}`))
    review("SQL: DuckDB expressions", `${n.id}: ${n.sql}`)
}
for (const g of pack?.grids ?? []) {
    g.macros.forEach(m => review("SQL: DuckDB macros", `${g.id}: ${m}`))
    review("SQL: DuckDB expressions", `${g.id}: ${g.sql}`)
}
for (const k of pack?.codeKeys ?? []) {
    review("SQL: PG expressions (run in the user's DB)", `${k.id}: ${k.keySql}`)
}
// Scenario transforms (one DuckDB SELECT statement). At import time they pass the same check as users' transforms (shared/ingest/transform.ts), so here they are only listed for people
for (const p of pack?.scenarios ?? []) {
    if (p.plan?.transform) { review("SQL: scenario transforms (DuckDB)", `${p.id}: ${p.plan.transform.sql.replace(/\s+/g, " ")}`) }
    // The same for each table's transform in whole scenarios
    for (const [i, t] of (p.tables ?? []).entries()) {
        if (t.plan.transform) { review("SQL: scenario transforms (DuckDB)", `${p.id} tables[${i}]: ${t.plan.transform.sql.replace(/\s+/g, " ")}`) }
    }
}

// ------------------------------------------------------------------ fetch hosts, attribution (items 4, 5)

const hostOf = (url: string) => { try { return new URL(url.replace(/\{[^}]*\}/g, "0")).host } catch { return null } }
for (const p of pack?.scenarios ?? []) {
    if (p.acquire) { review("Fetch hosts (SSRF)", `${p.id}: ${p.acquire.hosts.join(", ")}`) }
    // Non-each ranges that go into URLs (a fixed list where exactly one is chosen, such as WorldPop years). Registration limits values to the list,
    // but they widen how URLs are built, so a person reviews them too
    const fixedInUrl = [...new Set((p.acquire?.files ?? []).flatMap(f => [...f.url.matchAll(/\{([^{}.]+)[^{}]*\}/g)].map(m => m[1]).filter(id => id !== f.each)))]
    for (const id of fixedInUrl) {
        const values = p.acquire?.scopes?.find(s => s.id === id)?.values ?? []
        review("Ranges in URLs that are not each", `${p.id} ${id}: ${values.length} values (${values.slice(0, 5).map(v => v.value).join(", ")}${values.length > 5 ? " …" : ""})`)
    }
    const attention = ["share_alike", "noncommercial", "partial", "usage_dependent"]
    if (attention.includes(p.licenseClass)) {
        review("License classes", `${p.id}: ${p.licenseClass} (${p.license})`)
    }
    // Licenses per range value. Shows the count per class, and the values whose terms must be read
    for (const scope of p.acquire?.scopes ?? []) {
        const licensed = (scope.values ?? []).filter(v => v.license)
        if (licensed.length === 0) { continue }
        const counts = licensed.reduce((m, v) => m.set(v.license!.licenseClass, (m.get(v.license!.licenseClass) ?? 0) + 1), new Map<string, number>())
        const flagged = licensed.filter(v => attention.includes(v.license!.licenseClass)).map(v => `${v.value}=${v.license!.licenseClass}`)
        review("License classes (per range value)", `${p.id} ${scope.id}: ${[...counts].map(([c, n]) => `${c} ${n}`).join(", ")}${flagged.length ? `; needs attention: ${flagged.join(", ")}` : ""}`)
    }
    const kind = p.provides ? pack?.references?.find(r => r.id === p.provides!.reference) : null
    // Reference data columns must be columns of the table the scenario imports (plan columns, the geometry column, columns added from location references)
    if (kind && p.plan) {
        const geometry = p.plan.geometry.type === "none" ? [] : [p.plan.geometry.column]
        const columns = new Set([...(p.plan.columns ?? []).map(c => c.name), ...geometry, ...p.plan.join?.columns ?? []])
        const missing = Object.entries(kind.columns).filter(([, c]) => !columns.has(c))
        if (missing.length) { errors.push(`${p.id}: columns of reference data ${kind.id} are not in the imported table (${missing.map(([r, c]) => `${r}: ${c}`).join(", ")})`) }
    }
    // Anything with a boundary policy (boundaryPolicy) is reviewed even if it is not reference data
    if (kind?.use === "boundary" || p.boundaryPolicy) {
        const policy = p.boundaryPolicy ? Object.values(p.boundaryPolicy)[0] : "(no boundaryPolicy)"
        review("Boundary lines (disputed territories)", `${p.id}: ${p.attribution} / ${policy}`)
    }
}
// Basemap styles (data/styles), served by the web UI from the same origin at /basemaps/<id>/
const styles = readStyles(PACK_DIR)
errors.push(...styles.errors)
for (const [name, urls] of styles.urls) {
    if (urls.length) { review("Hosts fetched by basemap styles (users' browsers; data/styles)", `${name}: ${[...new Set(urls.map(hostOf))].join(", ")}`) }
}
const ownStyles = `${BASEMAP_STYLES_PATH}${dirId}/`
for (const b of pack?.basemaps ?? []) {
    if (b.type === "raster" && !b.attribution) { errors.push(`Basemap ${b.id}: attribution is missing`) }
    const unknownUses = (b.uses ?? []).filter(u => !(MAP_PURPOSES as readonly string[]).includes(u))
    if (unknownUses.length) { errors.push(`Basemap ${b.id}: unknown uses: ${unknownUses.join(", ")} (one of ${MAP_PURPOSES.join(", ")})`) }
    if (b.tone !== undefined && !(BASEMAP_TONES as readonly unknown[]).includes(b.tone)) { errors.push(`Basemap ${b.id}: unknown tone: ${String(b.tone)} (one of ${BASEMAP_TONES.join(", ")}; light when omitted)`) }
    if (b.colors !== undefined) {
        const colorErrors = SplitBasemapColors(b.colors).errors
        if (colorErrors.length) { errors.push(`Basemap ${b.id}: accent colors (colors) have the wrong shape: ${colorErrors.join("; ")}`) }
    }
    const urls = [...b.tiles ?? [], ...b.url ? [b.url] : []]
    // A same-origin path only when the style url points to a style in this pack's data/styles (no other paths such as the api)
    const local = urls.filter(u => u.startsWith("/"))
    if (local.some(u => b.type !== "style" || u !== b.url || !u.startsWith(ownStyles) || !styles.json.includes(u.slice(ownStyles.length)))) {
        errors.push(`Basemap ${b.id}: a same-origin path is allowed only as a style url pointing to ${ownStyles}<style in data/styles>.json (${local.join(", ")})`)
    }
    const hosts = [...new Set(urls.filter(u => !u.startsWith("/")).map(hostOf))]
    if (hosts.includes(null)) { errors.push(`Basemap ${b.id}: a URL cannot be parsed`) }
    // An external style also fetches the source, glyphs and sprite hosts in its JSON (the JSON is not fetched here, so a person opens it).
    // Those in the pack's data/styles are in the list above (after the check)
    const where = local.length ? ` (in the pack: ${local.join(", ")})` : b.type === "style" ? " (also check the source, glyphs and sprite hosts inside the style JSON)" : ""
    review("Basemap hosts (fetched by users' browsers)", `${b.id}: ${hosts.filter(Boolean).join(", ")}${where}`)
}

// Basemaps built from masters. Overlaps of master, level, scenario, zoom and id are checked by LoadPacks (checkGeneratedBasemap in the registry).
// Here: the style templates (data/basemaps) and accent colors. The fetch hosts of the source boundaries appear under that scenario's fetch hosts
const generated = readGeneratedStyles(PACK_DIR, pack)
errors.push(...generated.errors)
warnings.push(...generated.warnings)
for (const b of pack?.generatedBasemaps ?? []) {
    for (const v of GeneratedBasemapViews(b).filter(v => v.colors !== undefined)) {
        const colorErrors = SplitBasemapColors(v.colors!).errors
        if (colorErrors.length) { errors.push(`Basemap built from masters ${v.id}: accent colors (colors) have the wrong shape: ${colorErrors.join("; ")}`) }
    }
    const urls = [...new Set(GeneratedBasemapViews(b).flatMap(v => generated.urls.get(v.id) ?? []))]
    const layers = b.layers.map(l => {
        const z = GeneratedLayerZooms(l)
        const levels = typeof l.level === "string" ? l.level : l.level.join("+")
        return `${l.id}=${l.master}:${levels} (${l.kind}, z${z.minzoom}-${z.maxzoom}${l.detail ? `, ${l.detail.scenario} from z${z.detailMinzoom}` : ""})`
    })
    review("Basemaps built from masters (layers, and hosts fetched by the style template; the core adds the source " + GENERATED_SOURCE + ")",
        `${b.id}${b.variants ? ` (variants ${b.variants.map(v => v.id).join(", ")})` : ""}: ${layers.join("; ")}${urls.length ? ` / ${[...new Set(urls.map(hostOf))].join(", ")}` : ""} / attribution ${b.attribution}`)
    if (b.prebuilt) {
        review("Ready-made basemaps (downloaded by the api and delivered to users as they are)", `${b.id}: ${b.prebuilt.url} (sha256 ${b.prebuilt.sha256}, ${b.prebuilt.bytes} bytes)`)
    }
}

// ------------------------------------------------------------------ attribution HTML

// Attribution (of scenarios, basemaps, masters etc.) is output as HTML on other sites through exported styles and tiles.json.
// The output side also limits it to text and http/https links (shared/helpers/attribution.ts), but packs must not contain anything else in the first place
const { SanitizeAttribution } = await import("../shared/helpers/attribution")
const attributionsIn = (value: unknown, where: string, seen = new WeakSet<object>()): [string, string][] => {
    if (!value || typeof value !== "object" || seen.has(value)) { return [] }
    seen.add(value)
    return Object.entries(value).flatMap(([k, v]) => {
        const at = Array.isArray(value) ? `${where}[${k}]` : where ? `${where}.${k}` : k
        if (k === "attribution" && typeof v === "string") { return [[at, v] as [string, string]] }
        return typeof v === "function" ? [] : attributionsIn(v, at, seen)
    })
}
for (const [where, text] of attributionsIn(pack, "")) {
    const { removed } = SanitizeAttribution(text)
    if (removed.length) { errors.push(`${where}: attribution contains HTML that is not allowed (only text and http/https links): ${removed.join(", ")}`) }
}

// ------------------------------------------------------------------ fonts (item 6)

// Packs have no shell scripts and declare font sources in data/fonts.json. Fetching and pbf generation are done by the core's webui/fonts/build_all.sh
if (existsSync(path.join(PACK_DIR, "fonts/build.sh"))) { errors.push("fonts/build.sh is not used (declare font sources in data/fonts.json; webui/fonts/build_all.sh builds them)") }
const fontsPath = path.join(PACK_DIR, "data/fonts.json")
const declared = new Set<string>()
let fontSources: FontSourcesFile | null = null
if (existsSync(fontsPath)) {
    let raw: unknown
    try { raw = JSON.parse(readFileSync(fontsPath, "utf8")) } catch { raw = undefined }
    const bad = raw === undefined ? "not JSON" : CheckFontSources(raw)
    if (bad) {
        errors.push(`data/fonts.json: ${bad}`)
    } else {
        const decl = fontSources = raw as FontSourcesFile
        for (const s of decl.sources) { declared.add(s.fontstack) }
        const urls = [...decl.sources.map(s => s.url), decl.license.url]
        const unpinned = urls.filter(u => /\/(?:main|master|HEAD|latest)(?:\/|$)/.test(u))
        if (unpinned.length) { errors.push(`data/fonts.json: URLs not pinned to a version: ${unpinned.join(", ")}`) }
        review("Font sources and licenses", `${[...new Set(urls.map(hostOf))].join(", ")} (${decl.license.id}; ${rel(fontsPath)})`)
    }
}
const used = new Set((pack?.fonts ?? []).flatMap(f => f.fonts))
const undeclared = [...used].filter(f => !declared.has(f))
if (undeclared.length) { errors.push(`fontstacks of font definitions missing from data/fonts.json: ${undeclared.join(", ")}`) }
const unused = [...declared].filter(f => !used.has(f))
// An unused source is only wasted downloading, so it is reported, but nothing fails to render
if (unused.length) { warnings.push(`fontstacks in data/fonts.json not used by any font definition: ${unused.join(", ")}`) }

// ------------------------------------------------------------------ contract tests (item 7)

for (const f of ["test/contract.json", "test/contract.golden.json"]) {
    if (!existsSync(path.join(PACK_DIR, f))) { errors.push(`${f} is missing (contract tests; plugin-api/harness/run.ts)`) }
}

// ------------------------------------------------------------------ diff and levels (--base)

const snapshot = MakeSnapshot({
    packDir: PACK_DIR, id: dirId, pack, manifest, fontSources, styleUrls: [...styles.urls.values(), ...generated.urls.values()].flat(), codeFiles,
    candidates: codeCheck.candidates, regexps: codeCheck.regexps,
})
let diff: SnapshotDiff | null = null
if (baseState) {
    diff = baseState.error
        ? { level: 4, changes: [{ level: 4, kind: "Base cannot be read (a person reads everything)", item: BASE!, detail: baseState.error }] }
        : DiffSnapshots(baseState.snapshot, snapshot)
    // Failed checks are L4
    if (errors.length) { diff = { level: 4, changes: [{ level: 4, kind: "Failed checks", item: `${errors.length} failures`, detail: "see \"Failed\" above" }, ...diff.changes] } }
}
const LEVEL_TEXT = ["L0 docs and tests", "L1 data", "L2 new declarations", "L3 code", "L4 privileged"]
const LEVEL_WHO = [
    "pack maintainers merge",
    "pack maintainers merge",
    "maintainers plus a core reviewer read the changed items",
    "maintainers plus a core reviewer read the possible escape routes and the changed functions (the full text is read by AI models of two different families)",
    "a core reviewer reads the full text; as a rule not accepted in pull requests from outside contributors",
]
const md = (s: string) => s.replace(/\s+/g, " ").replaceAll("`", "'").slice(0, 400)
const showFull = !diff || FULL || !!baseState?.error

// ------------------------------------------------------------------ result

const lines = [
    `## kazamap-plugin check: ${dirId}${OFFICIAL ? " (official)" : ""}${BASE ? ` (base ${BASE})` : ""}`,
    "",
    errors.length ? `### Failed (${errors.length})` : "### Failed: none",
    ...errors.map(e => `- ${e}`),
    ...(warnings.length ? ["", `### Warnings (${warnings.length})`, ...warnings.map(w => `- ${w}`)] : []),
    ...(diff
        ? [
            "",
            `### Level: ${LEVEL_TEXT[diff.level]} (whole PR: the highest level among the changes; ${LEVEL_WHO[diff.level]})`,
            ...(diff.changes.length ? [] : ["", "No changes"]),
            ...[4, 3, 2, 1, 0].flatMap(level => {
                const items = diff!.changes.filter(c => c.level === level)
                return items.length ? ["", `#### ${LEVEL_TEXT[level]} (${items.length})`, "", ...items.map(c => `- ${c.kind}: \`${md(c.item)}\` — ${md(c.detail)}`)] : []
            }),
        ]
        : []),
    ...(showFull
        ? [
            "",
            "### Needs human review (do not merge on the AI's judgment alone; see plugin-api/ci/review-rules.md)",
            ...[...reviews].flatMap(([title, items]) => ["", `#### ${title}`, "", ...items.map(i => `- \`${md(i)}\``)]),
        ]
        : ["", "(the full listing is shown with --full)"]),
    "",
]
const report = lines.join("\n")
console.log(report)
if (process.env.GITHUB_STEP_SUMMARY) { appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n") }
if (JSON_OUT) {
    writeFileSync(JSON_OUT, JSON.stringify({ pack: dirId, base: BASE ?? null, errors, warnings, level: diff?.level ?? null, changes: diff?.changes ?? null, snapshot }, null, 2) + "\n")
}
process.exit(errors.length ? 1 : 0)
