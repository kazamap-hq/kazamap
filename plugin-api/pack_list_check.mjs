// Checks that no pack in the plugins directory is missing from the list of packs to judge (gen.mjs --list0, on stdin).
// Used by the CI judging job. Lists any missed ones and exits 1.
//
//   node plugin-api/gen.mjs --list0 | node plugin-api/pack_list_check.mjs <plugins dir>
//
// Counted as missed:
//   - A directory directly under the plugins directory that is not listed and is not a bundling pack (kind: bundle): one gen.mjs
//     skipped because its manifest is missing or unreadable, its id differs from the directory name, it has no shared/index.ts etc.
//     (CI would otherwise skip it silently, while webui/fonts/build_all.sh still fetches fonts from its data/fonts.json alone)
//   - A directory inside a bundling pack that is not listed but has kazamap-plugin.json, shared/ or data/
// A bundling pack's packs that point outside the plugins directory are in the list, so they are judged (only the inside is checked here)
// SECURITY (pack review): a pack that skips judging must not reach the build unseen.
import fs from "node:fs"
import path from "node:path"

const root = process.argv[2]
if (!root) {
    console.error("usage: node plugin-api/gen.mjs --list0 | node plugin-api/pack_list_check.mjs <plugins dir>")
    process.exit(2)
}
const real = p => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
const listed = new Set(fs.readFileSync(0, "utf8").split("\0").filter(Boolean).map(real))
const missed = []
/** Down to the same depth as gen.mjs's nesting limit (MAX_BUNDLE_DEPTH) */
const visit = (dir, depth) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith(".")) { continue }
        const d = path.join(dir, e.name)
        if (listed.has(real(d))) { continue }
        const manifestPath = path.join(d, "kazamap-plugin.json")
        let manifest = null
        try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) } catch { /* missing or unreadable */ }
        if (manifest?.kind === "bundle" && depth < 3) { visit(d, depth + 1); continue }
        if (depth === 0 || [manifestPath, path.join(d, "shared"), path.join(d, "data")].some(p => fs.existsSync(p))) {
            missed.push(path.relative(root, d) || ".")
        }
    }
}
if (fs.existsSync(root)) { visit(root, 0) }
for (const m of missed) { console.error(`[plugins] ${m} is not judged (gen.mjs skips it). Fix its kazamap-plugin.json, or remove it from plugins/`) }
console.log(`[plugins] ${listed.size} pack(s) to judge${missed.length ? `, ${missed.length} not judged` : ""}`)
process.exit(missed.length ? 1 : 0)
