// Takes inventory of the licenses of npm dependencies.
//
// Collects non-dev dependencies (those that can end up in a distributed artifact) from the package-lock.json of api, tile-server, webui and shared,
// and prints them grouped by license as Markdown. For entries without a license in the lock, the package.json in node_modules is read
// (npm install must have been run). Paste the result into the license inventory.
//
// The count is an upper bound of what can end up in artifacts: it also includes what esbuild and vite drop from the bundle because it is unused (e.g. children of unused dependencies).
// Docker images (node, Debian gdal-bin, nginx, the bundled DuckDB extensions) and images pulled by compose are outside npm,
// so they are checked by hand and written in the inventory.
//
//   node bin/license_inventory.mjs          prints Markdown
//   node bin/license_inventory.mjs --check  exits with code 1 if there is a license that is not allowed or unknown (for CI)

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
// The table of substitutions is shared with the THIRD_PARTY_NOTICES generation (the reasons are written there)
import { LICENSE_OVERRIDES as OVERRIDES, NormalizeLicense as normalize } from "../shared/tools/third_party_notices.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const PACKAGES = ["api", "tile-server", "webui", "shared"]

// Permissive licenses that may be bundled as they are. An SPDX expression is split on OR; one permissive alternative is enough.
const PERMISSIVE = [
    "MIT", "MIT-0", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "BlueOak-1.0.0",
    "Unlicense", "CC0-1.0", "Python-2.0", "Zlib", "CC-BY-4.0",
    // The EDL-1.0 of jsts is the Eclipse Distribution License (its content is BSD-3-Clause)
    "EDL-1.0",
]

const licenseOf = (pkgDir, key, entry, name) => {
    if (OVERRIDES[name]) return OVERRIDES[name]
    const fromLock = normalize(entry.license)
    if (fromLock) return fromLock
    const pj = path.join(ROOT, pkgDir, key, "package.json")
    if (!existsSync(pj)) return "(not installed)"
    const json = JSON.parse(readFileSync(pj, "utf8"))
    return normalize(json.license ?? json.licenses) ?? "(not stated)"
}

// Allowed if any alternative of the SPDX expression consists only of permissive licenses (AND needs all, OR needs one)
const isPermissive = (expr) => expr
    .replace(/[()]/g, "")
    .split(/\s+OR\s+/)
    .some(alt => alt.split(/\s+AND\s+/).every(id => PERMISSIVE.includes(id.trim())))

const collect = () => {
    const found = new Map()
    for (const dir of PACKAGES) {
        const lock = JSON.parse(readFileSync(path.join(ROOT, dir, "package-lock.json"), "utf8"))
        for (const [key, entry] of Object.entries(lock.packages)) {
            // "" is the package itself; link is a local reference such as kazamap-shared
            if (!key || entry.dev || entry.link) continue
            const name = key.replace(/^.*node_modules\//, "")
            const id = `${name}@${entry.version}`
            const hit = found.get(id) ?? { name, version: entry.version, license: licenseOf(dir, key, entry, name), usedBy: new Set() }
            hit.usedBy.add(dir)
            found.set(id, hit)
        }
    }
    return [...found.values()]
}

const deps = collect()
const byLicense = new Map()
for (const d of deps) byLicense.set(d.license, [...(byLicense.get(d.license) ?? []), d])
const flagged = deps.filter(d => !isPermissive(d.license))

if (process.argv.includes("--check")) {
    for (const d of flagged) console.error("[license]", `${d.name}@${d.version}`, d.license, [...d.usedBy].join(","))
    process.exit(flagged.length ? 1 : 0)
}

const lines = []
lines.push(`Non-dev npm dependencies: ${deps.length} (package-lock.json of ${PACKAGES.join(", ")}; one entry per name and version)`, "")
lines.push("| License | Count |", "|---|---|")
for (const [lic, list] of [...byLicense].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`| ${lic} | ${list.length} |`)
}
lines.push("", "Not available under a permissive license alone:", "")
if (!flagged.length) lines.push("(none)")
else {
    lines.push("| Package | License | Used by |", "|---|---|---|")
    for (const d of flagged) lines.push(`| ${d.name}@${d.version} | ${d.license} | ${[...d.usedBy].join(", ")} |`)
}
console.info(lines.join("\n"))
