// Reads plugins/*/kazamap-plugin.json and writes shared/plugins.gen.ts, which imports the packs statically. Not in git.
// A bundling pack (kind: bundle, such as plugins/all_jp/) is expanded into the packs listed in its manifest's packs (nested up to 3 levels).
// Both the web UI (vite) and the api (esbuild) import the output. Run before the build (the Dockerfile builder, predev, prestart:dev).
// For each pack's shared/, makes a copy with a[k] routed through the guard function (plugins.guarded/<pack dir>/shared/ next to the output;
// not in git), and plugins.gen.ts imports the copy (the run-time guard; guard_keys.mjs). Making the copy needs TypeScript
// (a devDependency of the api or the web UI; in Docker, run after npm ci).
// Before making the copy, the pack's shared/ goes through the same code check as check.ts (check_code.ts), and packs that fail (errors)
// are not imported. UI texts (webui/locales/<locale>/) are checked the same way for being objects of strings only (the shape check in
// check_ui_texts.ts). The reason is reported as an error and the build continues with the other packs: a failing pack could be written
// to get around the guard, which would make the guarded copy pointless. Possible escape hatches (candidates) are still not failures
// (they go to human review). If the check cannot run, the build stops.
// Results are cached by the hash of shared/ contents and not rerun for changes during --watch (no checks while the dev api is being edited).
// Before the code check, the official review signature (kazamap-plugin.sig; signature.mjs) is verified. Unsigned, mismatched, expired,
// revoked or below-minimum packs are only imported when named in KAZAMAP_PLUGINS_UNSIGNED (while the trust table trust.json has no keys,
// i.e. before the official key exists, they are imported with a warning). The result is embedded as review in plugins.gen.ts and shown by
// GET /system/plugins and the settings screen.
// A verified signature does not skip the code check (the signature marks "a version the official review saw", it does not replace the check)
//
//   node plugin-api/gen.mjs [--plugins <dir>] [--out <file>] [--data-out <dir>] [--styles-out <dir>] [--none] [--watch] [--list0]
//   --none                 Import no packs at all (core-only build, golden)
//   --list0                Print the directories (absolute paths) of the packs to import to stdout, NUL separated, and exit (writes nothing,
//                          no code check; signatures are verified and packs not imported are left out). This is the only place that decides
//                          the pack list (used by the CI judging job and webui/fonts/build_all.sh)
//   --ignore-signatures    Only with --list0: list without dropping by signature (the CI judging job; a PR's version is not signed yet).
//                          No effect on the build
//   --watch                After writing, keep mirroring changes in the packs' shared/ into the copies (dev api; tsx watch restarts on copy changes)
//   --data-out <dir>       Copy the imported packs' data/ (region master data files) to <dir>/<pack dir>/data/
//                          (the api build, dist/plugins; the api at run time has neither shared nor plugins/)
//   --styles-out <dir>     Copy the imported packs' basemap styles (data/styles) to <dir>/<pack id>/
//                          (the web UI's public/basemaps; the UI reads /basemaps/<pack id>/<name>). <dir> is recreated (nothing else goes there).
//                          Files that fail the check (CheckBasemapStyleFile in plugin-api/index.ts, same as check.ts) or are not regular files
//                          are not copied, with a warning (they are served from the same origin, so unlike the code check, failures are not served)
//   KAZAMAP_PLUGINS=jp,us  Ids of the packs to import (comma separated; all packs in the plugins directory when omitted).
//                          A bundling pack's id (all_jp) means all packs in it
//   KAZAMAP_PLUGINS=none   Import no packs at all (same as --none: only the core, even if the plugins directory has packs.
//                          Set from compose or Dockerfile build arguments). Listing it with other ids stops the build
//   KAZAMAP_PLUGINS_CHECK_EXEMPT=<id>,<id>
//                          Ids of packs imported even when they fail the code check (comma separated; there is no way to allow all).
//                          Only for naming packs a person has reviewed (not for turning off the automatic rejection).
//                          Separate from allowing unsigned packs (KAZAMAP_PLUGINS_UNSIGNED)
//   KAZAMAP_PLUGINS_UNSIGNED=<id>,<id>
//                          Ids of packs imported without an official signature (unsigned, mismatched, expired, revoked etc.; comma separated).
//                          Pack ids only: a bundling pack's id does not count, and there is no way to allow all. The UI keeps showing them as unreviewed
//
// The packs are in plugins/ at the repository root and the output is shared/plugins.gen.ts (in Docker too, /plugins and /shared next to /plugin-api).
// Packs whose manifest is invalid are still embedded here (the zod check at startup disables them and logs it).
// Those that are not valid JSON or whose id differs from the directory name cannot be imported, so they are skipped with a warning
//
// SECURITY (pack admission): this decides which pack code gets into the build. When changing: keep signature verification, the code check
// and the guarded copy all in the path, and keep exemptions limited to packs named one by one.
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { GUARD_MARKER, GUARDED_CHECK_CACHE, GUARDED_DIR, GUARDED_SOURCES, GuardPackShared, LoadTypeScript, PruneGuarded, WriteIfChanged } from "./guard_keys.mjs"
import { DecidePackAdmission, ExcludedFromContentHash, ParseTrust, SIG_FILE, VerifyPackSignature } from "./signature.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = name => {
    const i = process.argv.indexOf(`--${name}`)
    return i >= 0 ? process.argv[i + 1] : undefined
}
const pluginsDir = path.resolve(arg("plugins") ?? path.join(here, "../plugins"))
const outFile = path.resolve(arg("out") ?? path.join(here, "../shared/plugins.gen.ts"))
const dataOut = arg("data-out") ? path.resolve(arg("data-out")) : null
const stylesOut = arg("styles-out") ? path.resolve(arg("styles-out")) : null
const named = (process.env.KAZAMAP_PLUGINS ?? "").split(",").map(s => s.trim()).filter(Boolean)
/** "none" in KAZAMAP_PLUGINS: no packs (treated as a name that cannot be a pack id) */
const NONE_ID = "none"
if (named.includes(NONE_ID) && named.length > 1) {
    console.error(`[plugins] KAZAMAP_PLUGINS="${named.join(",")}": "${NONE_ID}" means no packs and cannot be listed with other ids`)
    process.exit(1)
}
const only = named.includes(NONE_ID) ? [] : named

const checkExempt = (process.env.KAZAMAP_PLUGINS_CHECK_EXEMPT ?? "").split(",").map(s => s.trim()).filter(Boolean)
const namedUnsigned = (process.env.KAZAMAP_PLUGINS_UNSIGNED ?? "").split(",").map(s => s.trim()).filter(Boolean)

const none = process.argv.includes("--none") || named.includes(NONE_ID)
const watch = process.argv.includes("--watch")
const list0 = process.argv.includes("--list0")
const ignoreSignatures = list0 && process.argv.includes("--ignore-signatures")
// With --list0, stdout carries only the list (logs go to stderr)
const log = list0 ? (...a) => console.error(...a) : (...a) => console.log(...a)

/** Maximum nesting depth of bundling packs (kind: bundle) inside bundling packs. Also stops cycles */
const MAX_BUNDLE_DEPTH = 3

/** Only the string values of a display name ({ locale: string }). undefined if none (a bundling pack's manifest does not go through the zod check at startup) */
const displayName = name => {
    if (!name || typeof name !== "object" || Array.isArray(name)) { return undefined }
    const entries = Object.entries(name).filter(([k, v]) => /^[A-Za-z_]{2,16}$/.test(k) && typeof v === "string" && v.length <= 200)
    return entries.length ? Object.fromEntries(entries) : undefined
}

/** null if not valid JSON (with a warning unless quiet) */
const readManifest = (dir, label, quiet) => {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, "kazamap-plugin.json"), "utf8"))
    } catch (e) {
        if (!quiet) { console.warn(`[plugins] skip ${label}: kazamap-plugin.json is not valid JSON (${e.message})`) }
        return null
    }
}

/**
 * The packs in dir (for a bundling pack, the packs in it, in listed order). chain is the ids of the enclosing bundling packs (outermost first).
 * When KAZAMAP_PLUGINS narrows the set, a pack is imported if its id or the id of any enclosing bundling pack is listed.
 * quiet: a directory directly under the plugins directory not named in KAZAMAP_PLUGINS (read only to see whether it holds a bundling
 * pack, so no warning if unreadable)
 * bundleName: display name of the outermost bundling pack ("part of X" on the settings screen; bundling packs are not read at run time,
 * so it is embedded here)
 */
const collect = (dir, chain, rank, quiet = false, bundleName = undefined) => {
    const label = path.relative(pluginsDir, dir) || dir
    if (!fs.existsSync(path.join(dir, "kazamap-plugin.json"))) {
        console.warn(`[plugins] skip ${label}: kazamap-plugin.json not found`)
        return []
    }
    const manifest = readManifest(dir, label, quiet)
    if (!manifest) { return [] }
    // Manifests without an id or with the wrong shape are embedded (the zod check at startup disables them with the reason)
    if (typeof manifest.id === "string" && manifest.id !== path.basename(dir)) {
        console.warn(`[plugins] skip ${label}: id "${manifest.id}" differs from the directory name`)
        return []
    }
    if (manifest.kind === "bundle") {
        if (chain.length >= MAX_BUNDLE_DEPTH || chain.includes(manifest.id)) {
            console.warn(`[plugins] skip ${label}: bundles are nested too deeply (or in a cycle)`)
            return []
        }
        return (Array.isArray(manifest.packs) ? manifest.packs : []).flatMap(p =>
            typeof p?.path === "string" ? collect(path.resolve(dir, p.path), [...chain, manifest.id], p.rank, false, chain.length ? bundleName : displayName(manifest.name)) : [])
    }
    const entry = path.join(dir, "shared/index.ts")
    if (!fs.existsSync(entry)) {
        console.warn(`[plugins] skip ${label}: shared/index.ts not found`)
        return []
    }
    // dir is relative to the plugins directory (/ separated). The api uses it to find master data files (api/src/manager/region_masters.ts)
    return [{ id: manifest.id, manifest, entry, chain, rank, bundleName, dir: path.relative(pluginsDir, dir).split(path.sep).join("/") }]
}

const found = !none && fs.existsSync(pluginsDir)
    ? fs.readdirSync(pluginsDir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith("."))
        .map(e => e.name).sort()
        .filter(id => fs.existsSync(path.join(pluginsDir, id, "kazamap-plugin.json")))
        .flatMap(id => collect(path.join(pluginsDir, id), [], undefined, only.length > 0 && !only.includes(id)))
    : []

for (const id of only) {
    if (!found.some(p => p.id === id || p.chain.includes(id))) { console.warn(`[plugins] KAZAMAP_PLUGINS lists "${id}" but no such pack (or bundle) was found in ${pluginsDir}`) }
}

/** List of guides/<locale>/<id>.md */
const walkGuides = dir => fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory())
        // Regular files only (empty directories are not in contentHash, so a directory named *.md could stop the build while keeping the signature valid)
        .flatMap(l => fs.readdirSync(path.join(dir, l.name), { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith(".md")).map(e => path.join(dir, l.name, e.name)))
    : []

const packs = found.filter(p => !only.length || [p.id, ...p.chain].some(i => only.includes(i)))

// Official review signatures. Packs not admitted are dropped (not in the copies, plugins.gen.ts, data, styles or fonts)
let trust
try {
    trust = ParseTrust(fs.readFileSync(path.join(here, "trust.json"), "utf8"))
} catch (e) {
    console.error(`[plugins] plugin-api/trust.json could not be read (${e.message}). Stopping, as signatures cannot be verified`)
    process.exit(1)
}
const REVIEW_HINT = {
    none: `no ${SIG_FILE}`,
    malformed: `${SIG_FILE} is malformed`,
    unknown_key: "signed with a key this build does not trust",
    bad_signature: "the signature does not verify",
    id_mismatch: "the signature is for another pack id or directory",
    version_mismatch: "the signature is for another version",
    content_mismatch: "the files changed after signing",
    content_unreadable: "the content hash cannot be computed",
    expired: "the signature has expired",
    revoked: "the signed version is revoked",
    below_minimum: "the version is older than this build accepts",
}
if (!ignoreSignatures) {
    const noKeys = []
    for (let i = packs.length - 1; i >= 0; i--) {
        const p = packs[i]
        const result = VerifyPackSignature({ dir: path.dirname(path.dirname(p.entry)), manifest: p.manifest, trust })
        const { admit, review } = DecidePackAdmission(result, { id: p.id, namedUnsigned, trust })
        p.review = review
        if (review.status === "signed") { continue }
        const why = `${REVIEW_HINT[review.reason] ?? review.reason}${review.detail ? ` (${review.detail})` : ""}`
        if (!admit) {
            console.error(`[plugins] ERROR ${p.id}: not loaded, as it has no valid official signature: ${why}. To load it anyway, name it in KAZAMAP_PLUGINS_UNSIGNED (it is shown as "not reviewed"; see docs/plugins/README.md §9)`)
            packs.splice(i, 1)
        } else if (review.allowed === "named") {
            console.warn(`[plugins] WARNING ${p.id}: loaded without a valid official signature (${why}), as KAZAMAP_PLUGINS_UNSIGNED names it. It is shown as "not reviewed"`)
        } else {
            noKeys.unshift(p.id)
        }
    }
    if (noKeys.length) { log(`[plugins] not reviewed (this build has no signing keys yet, so unsigned packs are loaded): ${noKeys.join(", ")}`) }
    for (const id of namedUnsigned) {
        if (!found.some(p => p.id === id)) { console.warn(`[plugins] KAZAMAP_PLUGINS_UNSIGNED lists "${id}" but no such pack was found (bundle ids are not accepted; name each pack)`) }
    }
}

// Two packs with the same id stop the build (taking only the first with a warning would let another pack placed earlier push out
// an official pack; same as for duplicate guides).
// Checked after the signatures decide what is imported, so ids and guides of packs not imported cannot stop the build (while there are
// no keys everything is imported, so this protection is unchanged)
const seen = []
for (const p of packs) {
    const dup = seen.find(x => x.id === p.id)
    if (dup) {
        const where = x => path.relative(pluginsDir, path.dirname(path.dirname(x.entry))) || "."
        console.error(`[plugins] the pack id "${p.id}" is in both ${where(dup)} and ${where(p)}. Keep one of them, or narrow KAZAMAP_PLUGINS (a duplicate id could push an official pack out of the list)`)
        process.exit(1)
    }
    seen.push(p)
}

// Guides with the same language and id (guides/<locale>/<id>.md) in more than one pack stop the build (which one shows would depend on
// the order, and another pack could replace an official guide; docs-site's collect.mts does the same)
const guideOwners = new Map()
/** Id of a guide a pack owns under its own name (same as PACK_GUIDE_ID_RE in webui/src/guides) */
const PACK_GUIDE_ID_RE = /^[a-z][a-z0-9_]{0,31}-[a-z0-9]+(?:-[a-z0-9]+)*$/
const coreGuidesDir = path.join(here, "../docs/guide")
for (const p of packs) {
    const guidesDir = path.join(path.dirname(path.dirname(p.entry)), "guides")
    for (const f of walkGuides(guidesDir)) {
        const key = path.relative(guidesDir, f).split(path.sep).join("/")
        // A guide in the core language (en_US) stops the build if the core (docs/guide) has the same id (the UI would use the pack's first
        // and replace the official English guide). Skipped where docs/guide is absent (the api's Docker builder); the web UI build stops instead
        const coreGuide = /^en_US\/([^/]+\.md)$/.exec(key)
        if (coreGuide && fs.existsSync(path.join(coreGuidesDir, coreGuide[1]))) {
            console.error(`[plugins] "${p.id}" has the guide ${key}, which would replace the core English guide docs/guide/${coreGuide[1]}. Remove it from the pack`)
            process.exit(1)
        }
        // An id the core does not have is a guide the pack owns under its own name (`<pack id>-<topic>`). The wrong shape stops the build
        // (used for links in the web UI, GUIDE_LINK_RE and PACK_GUIDE_ID_RE, and for docs site URLs). Skipped where docs/guide is absent (as above)
        const guideId = path.basename(f, ".md")
        // The prefix must be the id of an imported pack (so old translations left in a pack do not pass after a core guide is renamed or removed)
        if (fs.existsSync(coreGuidesDir) && !fs.existsSync(path.join(coreGuidesDir, `${guideId}.md`))
            && !(PACK_GUIDE_ID_RE.test(guideId) && packs.some(x => x.id === guideId.slice(0, guideId.indexOf("-"))))) {
            console.error(`[plugins] "${p.id}" has the guide ${key}: a pack's own guide is named "<pack id>-<topic>" with the id of a pack in this build (lowercase, e.g. jp-search). If the core guide was renamed or removed, rename or remove this translation too`)
            process.exit(1)
        }
        if (guideOwners.has(key)) {
            console.error(`[plugins] the guide ${key} is in both "${guideOwners.get(key)}" and "${p.id}". Keep it in one pack only`)
            process.exit(1)
        }
        guideOwners.set(key, p.id)
    }
}

if (list0) {
    process.stdout.write(packs.map(p => path.dirname(path.dirname(p.entry)) + "\0").join(""))
    process.exit(0)
}

// Guarded copies (guard_keys.mjs). A pack's shared/ -> <next to the output>/plugins.guarded/<pack directory name>/shared/
// (named by directory name, not the relative dir, because a bundling pack's packs can point outside the plugins directory; a number is added on collisions)
const guardedRoot = path.join(path.dirname(outFile), GUARDED_DIR)
const guardedNames = new Map()
for (const [i, p] of packs.entries()) {
    const base = path.basename(path.dirname(path.dirname(p.entry)))
    guardedNames.set(p, [...guardedNames.values()].includes(base) ? `${base}_${i}` : base)
}
const guardedShared = p => path.join(guardedRoot, guardedNames.get(p), "shared")
const ts = packs.length ? LoadTypeScript(here) : null
if (packs.length && !ts) {
    console.error("[plugins] TypeScript not found (api or webui devDependencies). It is needed to guard the packs' code (plugin-api/guard_keys.mjs)")
    process.exit(1)
}
// Code check (check_code.ts; Node 24 strips the types when loading .ts). If the hash of shared/ contents and of the check code
// (check_code.ts, guard_keys.mjs) is unchanged, the previous result is reused (failures are reported every time)
const CODE_RE = /\.(?:ts|tsx|js|mjs|cjs|mts|cts|jsx)$/
const walkFiles = dir => fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(e => {
        const p = path.join(dir, e.name)
        return e.isDirectory() ? walkFiles(p) : [p]
    })
    : []
const cachePath = path.join(guardedRoot, GUARDED_CHECK_CACHE)
/** Packs not imported because they failed the code check */
const rejected = new Set()
const readCache = () => { try { return JSON.parse(fs.readFileSync(cachePath, "utf8")) } catch { return {} } }
if (packs.length) {
    const checker = ["check_code.ts", "guard_keys.mjs", "check_ui_texts.ts"].map(f => fs.readFileSync(path.join(here, f), "utf8")).join("\0")
    const before = readCache()
    const after = {}
    let check = null
    let checkUiTexts = null
    for (const p of packs) {
        const packDir = path.dirname(path.dirname(p.entry))
        const files = walkFiles(path.join(packDir, "shared")).filter(f => CODE_RE.test(f))
        const hash = createHash("sha256").update(checker)
        for (const f of files) { hash.update(`\0${path.relative(packDir, f)}\0`).update(fs.readFileSync(f)) }
        // UI texts (webui/) are part of the cache key too (CheckUiTexts below)
        for (const f of walkFiles(path.join(packDir, "webui"))) { hash.update(`\0${path.relative(packDir, f)}\0`).update(fs.readFileSync(f)) }
        const key = hash.digest("hex")
        const name = guardedNames.get(p)
        let errors = before[name]?.hash === key ? before[name].errors : null
        if (!errors) {
            try {
                check ??= (await import("./check_code.ts")).CheckPackCode
                errors = check(packDir, files).errors
                // UI texts (webui/locales/<locale>/) must be objects of strings only (they run in the browser, so a pack with code in them is
                // not imported). Shape check only; missing and extra keys against the core's English are warnings in check.ts
                checkUiTexts ??= (await import("./check_ui_texts.ts")).CheckUiTexts
                errors = [...errors, ...(await checkUiTexts(packDir, { compare: false })).errors]
            } catch (e) {
                // Never import without the check
                console.error(`[plugins] ${p.id}: the code check could not run (${e.message.split("\n")[0]}). Stopping, as the pack would be loaded unchecked`)
                process.exit(1)
            }
        }
        after[name] = { hash: key, errors }
        if (errors.length) {
            const exempt = checkExempt.includes(p.id)
            const head = exempt
                ? `[plugins] WARNING ${p.id}: the pack's shared code or UI texts (webui/locales) fail the check (${errors.length}). It is loaded because KAZAMAP_PLUGINS_CHECK_EXEMPT names it; such a pack can work around the runtime guards:`
                : `[plugins] ERROR ${p.id}: the pack's shared code or UI texts (webui/locales) fail the check (${errors.length}), so the pack is not loaded (such a pack can work around the runtime guards). Fix it and run plugin-api/check.ts on it. To load it anyway after a person has reviewed the code, name it in KAZAMAP_PLUGINS_CHECK_EXEMPT:`
            const out = exempt ? console.warn : console.error
            out(head)
            for (const e of errors.slice(0, 20)) { out(`[plugins]   ${e}`) }
            if (errors.length > 20) { out(`[plugins]   … and ${errors.length - 20} more`) }
            if (!exempt) { rejected.add(p) }
        }
    }
    fs.mkdirSync(guardedRoot, { recursive: true })
    WriteIfChanged(cachePath, JSON.stringify(after, null, 2) + "\n")
} else {
    fs.rmSync(cachePath, { force: true })
}
for (const id of checkExempt) {
    if (!packs.some(p => p.id === id)) { console.warn(`[plugins] KAZAMAP_PLUGINS_CHECK_EXEMPT lists "${id}" but no such pack is loaded`) }
}
// Drop packs that failed the check (not in the copies, plugins.gen.ts, data or styles; PruneGuarded below removes their copies)
for (let i = packs.length - 1; i >= 0; i--) { if (rejected.has(packs[i])) { packs.splice(i, 1) } }

/** Rebuilds the copies (only changed files when cache is given). Removes copies of packs not imported */
const guardAll = cache => {
    for (const p of packs) { GuardPackShared(ts, path.dirname(p.entry), guardedShared(p), cache) }
    PruneGuarded(guardedRoot, packs.map(guardedShared))
}
guardAll()
// List of the copies' sources (watched by the web UI's vite in development; webui/vite.config.ts). Paths are relative to the copies' location (the same shape in Docker's /shared and /plugins)
const sources = Object.fromEntries(packs.map(p => [guardedNames.get(p), path.relative(guardedRoot, path.dirname(p.entry)).split(path.sep).join("/")]))
if (packs.length) { WriteIfChanged(path.join(guardedRoot, GUARDED_SOURCES), JSON.stringify(sources, null, 2) + "\n") }
else { fs.rmSync(path.join(guardedRoot, GUARDED_SOURCES), { force: true }) }

// Import specifiers are relative to outFile (with / even on Windows)
const rel = p => {
    const r = path.relative(path.dirname(outFile), p.replace(/\.ts$/, "")).split(path.sep).join("/")
    return r.startsWith(".") ? r : `./${r}`
}
// guarded: the copy's marker (the registry warns about packs without it, to notice a stale plugins.gen.ts or imports that skip the copy)
const lines = [
    "// Generated by plugin-api/gen.mjs (not in git; do not edit).",
    `import type { PluginModule } from "./plugin/types"`,
    ...packs.map((p, i) => `import pack_${i}, { ${GUARD_MARKER} as guarded_${i} } from ${JSON.stringify(rel(path.join(guardedShared(p), "index.ts")))}`),
    "",
    "export const PLUGIN_MODULES: PluginModule[] = [",
    ...packs.map((p, i) => `    { manifest: ${JSON.stringify(p.manifest)}, pack: pack_${i}, guarded: guarded_${i}, dir: ${JSON.stringify(p.dir)}, review: ${JSON.stringify(p.review)}${p.chain.length ? `, bundle: ${JSON.stringify(p.chain[0])}` : ""}${p.bundleName ? `, bundleName: ${JSON.stringify(p.bundleName)}` : ""}${p.rank !== undefined ? `, rank: ${JSON.stringify(p.rank)}` : ""} },`),
    "]",
    "",
]
const content = lines.join("\n")
// Not written when the contents are the same (so vite and tsx watch do not reload). Renamed from a temp file, so a half-written file is never read
WriteIfChanged(outFile, content)
if (dataOut) {
    for (const p of packs) {
        // A bundling pack's packs[].path can point outside the plugins directory (bundling pack manifests are not signed). Outside, it would write outside dataOut, so it is not copied
        if (p.dir === "" || p.dir.startsWith("..") || path.isAbsolute(p.dir)) {
            console.warn(`[plugins] ${p.id}: its data/ is not copied, as the pack is outside ${pluginsDir}`)
            continue
        }
        const packDir = path.join(pluginsDir, p.dir)
        const src = path.join(packDir, "data")
        // Files not covered by the signature (contentHash), such as .DS_Store, are not copied (ExcludedFromContentHash in signature.mjs)
        const filter = f => !ExcludedFromContentHash(path.relative(packDir, f).split(path.sep).join("/"), fs.lstatSync(f).isDirectory())
        if (fs.existsSync(src)) { fs.cpSync(src, path.join(dataOut, p.dir, "data"), { recursive: true, filter }) }
    }
}
if (stylesOut) {
    const { CheckBasemapStyleFile, PLUGIN_ID_RE } = await import("./index.ts")
    /** What to copy (<pack id>/<name> -> contents) */
    const files = new Map()
    for (const p of packs) {
        const src = path.join(pluginsDir, p.dir, "data/styles")
        if (!fs.existsSync(src)) { continue }
        if (typeof p.id !== "string" || !PLUGIN_ID_RE.test(p.id)) { console.warn(`[plugins] ${p.dir}: basemap styles are not copied (invalid pack id)`); continue }
        const entries = fs.readdirSync(src, { withFileTypes: true })
        const names = entries.filter(e => e.isFile()).map(e => e.name)
        for (const e of entries) {
            const warn = reason => console.warn(`[plugins] WARNING ${p.id}: data/styles/${e.name} is not copied (${reason}). Run plugin-api/check.ts on the pack`)
            // withFileTypes behaves like lstat (symbolic links are not isFile)
            if (!e.isFile()) { warn("not a regular file"); continue }
            const buf = fs.readFileSync(path.join(src, e.name))
            let raw
            try { raw = JSON.parse(buf.toString("utf8")) } catch { warn("not JSON"); continue }
            const { error } = CheckBasemapStyleFile(p.id, e.name, buf.length, raw, names)
            if (error) { warn(error); continue }
            files.set(`${p.id}/${e.name}`, buf)
        }
    }
    fs.rmSync(stylesOut, { recursive: true, force: true })
    for (const [rel, buf] of files) {
        fs.mkdirSync(path.join(stylesOut, path.dirname(rel)), { recursive: true })
        fs.writeFileSync(path.join(stylesOut, rel), buf)
    }
    console.log(`[plugins] ${stylesOut}: ${[...files.keys()].join(", ") || "(no basemap styles)"}`)
}
log(`[plugins] ${outFile}: ${packs.map(p => p.id).join(", ") || "(none)"}`)

// Development: watch the packs' shared/ and mirror into the copies (file system events may not arrive through Docker bind mounts, so mtime is polled every second).
// Added packs and manifest changes are not picked up (rerun gen.mjs)
if (watch && packs.length) {
    const cache = new Map()
    guardAll(cache)
    console.log(`[plugins] watching ${packs.length} pack(s) to keep ${path.relative(process.cwd(), guardedRoot) || guardedRoot} up to date`)
    setInterval(() => {
        try { guardAll(cache) } catch (e) { console.warn(`[plugins] guard failed: ${e.message}`) }
    }, 1000)
}
