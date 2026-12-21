// Golden test for the "API reference" guide (api-reference) and the API routes.
//
// - Takes `GET /tables/:uid` from the first column of the "Method and path" tables in the guide (docs/guide/api-reference.md, its translations in the packs, and drafts)
//   and maps it to a Services function by the same rules as the router (api/src/router.ts): /<service>/<name> -> <method>_<name>, otherwise <method>_index.
//   If a path remains, enableSubPath is required (dispatch inside a subpath happens in the handler, so it is not checked here)
// - The matched function is callable with an API key (not denyApiKey, not a guest-only route)
// - The "Write" column (a circle) matches the routes that strict mode blocks for keys not allowed to write (PUT, POST, DELETE, PATCH that are not readOnly)
// - The golden prints the routes in the English guide and the matched function's settings (readOnly, role, allowGuest, enableSubPath) so that changes are noticed
//
//   cd api && npx tsx test/golden/api_reference.ts
//
// No DB or Redis (only reads Services). Translations depend on the packs in the build, so the golden prints only the English version (same as guide_refs.ts)

import "ansuko/plugins/prototype"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../..")
const GOLDEN_PATH = path.join(HERE, "api_reference.golden.json")
const GUIDE_ID = "api-reference"

setupConfig({})
const { Services } = await import("@src/service/index")

/** Same as WRITE_METHODS in router.ts */
const WRITE_METHODS = ["PUT", "POST", "DELETE", "PATCH"]
const METHODS = ["GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"]

interface Documented { route: string, write: boolean }

/** Rows of tables whose first column heading is "Method and path": `GET /tables/:uid`, and whether the second column is a circle */
const documentedOf = (markdown: string): Documented[] => {
    let inTable = false
    let prevTable = false
    return markdown.split("\n").flatMap(l => {
        const isTable = l.startsWith("|")
        if (isTable && !prevTable) { inTable = /^\|\s*(メソッドとパス|Method and path)\s*\|/.test(l) }
        prevTable = isTable
        if (!isTable || !inTable) { return [] }
        const m = l.match(/^\|\s*`([A-Z]+ \/[^`]*)`\s*\|([^|]*)\|/)
        return m ? [{ route: m[1], write: /○|✓|yes/i.test(m[2]) }] : []
    })
}

const resolve = (route: string): { fn: string, opts: Record<string, unknown> } | string => {
    const [method, rawPath] = route.split(" ")
    if (!METHODS.includes(method)) { return `method ${method} is not accepted` }
    const segs = rawPath.split("/").filter(Boolean)
    const service = Services[segs[0]]
    if (!segs.length || !service) { return `no service /${segs[0] ?? ""}` }
    const m = method.toLowerCase()
    // Same as router.ts: with a second segment, <method>_<second> comes first, otherwise <method>_index (:uid never matches as a name, so it falls to index)
    const candidates = segs[1] ? [`${m}_${segs[1]}`, `${m}_index`] : [`${m}_index`]
    for (const name of candidates) {
        const def = service[name]
        if (!def) { continue }
        const opts = (Array.isArray(def) ? def[1] : {}) as Record<string, unknown>
        if (segs.length > 2 && !opts.enableSubPath) { continue }
        return { fn: `${segs[0]}.${name}`, opts }
    }
    return `none of ${candidates.join(", ")} exists (or it takes no subpath)`
}

/** The English guide and its translations (same two levels as guide_refs.ts) */
const guideFiles = (): string[] => {
    const subdirs = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(dir, e.name))
    const plugins = path.join(ROOT, "plugins")
    const translations = existsSync(plugins)
        ? subdirs(plugins).flatMap(pack => [pack, ...subdirs(pack)]).map(dir => path.join(dir, "guides")).filter(existsSync).flatMap(subdirs)
        : []
    return [path.join(ROOT, "docs/guide"), ...translations].map(dir => path.join(dir, `${GUIDE_ID}.md`)).filter(existsSync)
}

const failures: string[] = []
const english = path.join(ROOT, "docs/guide", `${GUIDE_ID}.md`)
const files = guideFiles()
if (!files.length) { failures.push(`${GUIDE_ID}.md is in neither docs/guide nor the translations`) }
let englishResult: Record<string, unknown> | null = null
const routesOf: Record<string, string[]> = {}
for (const file of files) {
    const rel = path.relative(ROOT, file)
    const documented = documentedOf(readFileSync(file, "utf8"))
    if (!documented.length) { failures.push(`${rel}: no "Method and path" table`) }
    routesOf[rel] = documented.map(d => d.route)
    const result: Record<string, unknown> = {}
    for (const d of documented) {
        if (d.route in result) { failures.push(`${rel}: ${d.route} is written twice`); continue }
        const r = resolve(d.route)
        if (typeof r === "string") { failures.push(`${rel}: ${d.route}: ${r}`); continue }
        const { readOnly, role, allowGuest, enableSubPath, denyApiKey } = r.opts
        if (denyApiKey) { failures.push(`${rel}: ${d.route} (${r.fn}) does not accept API keys`) }
        const write = WRITE_METHODS.includes(d.route.split(" ")[0]) && !readOnly
        if (write !== d.write) { failures.push(`${rel}: the "Write" column of ${d.route} (${r.fn}) should be ${write ? "marked" : "empty"}`) }
        result[d.route] = { fn: r.fn, write, readOnly: readOnly ?? false, role: role ?? "user", allowGuest: allowGuest ?? false, enableSubPath: enableSubPath ?? false }
    }
    if (file === english) { englishResult = result }
}
// A translation must list the same routes as the English version (only when the English version exists)
const englishRoutes = routesOf[path.relative(ROOT, english)]
if (englishRoutes) {
    for (const [rel, routes] of Object.entries(routesOf)) {
        if (JSON.stringify(routes) !== JSON.stringify(englishRoutes)) { failures.push(`${rel}: the order of routes differs from docs/guide/${GUIDE_ID}.md`) }
    }
}

if (failures.length) {
    for (const f of failures) { console.error("[FAIL]", f) }
    process.exit(1)
}
if (englishResult) {
    compareGolden(GOLDEN_PATH, { routes: englishResult })
} else {
    console.info("[GOLDEN]", `no English version, so the golden is not written (only the draft check)`)
}
console.info("[OK]", Object.entries(routesOf).map(([f, r]) => `${f}: ${r.length}`).join(", "))
process.exit(0)
