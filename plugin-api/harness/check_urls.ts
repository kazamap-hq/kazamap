// Checks that the fetch URLs of open data scenarios are alive. Run by hand, not in CI: it makes outside HTTP requests that depend on the publishers.
// Collects URLs from the expansion without a range and from every value of each fixed range list, and sends HEAD to each (bodies are not downloaded).
// Ranges with only a pattern (municipalities etc.) cannot be enumerated, so they are skipped.
// Also checks the entry and registration pages of manual download guides, and every scenario's publisher page (homepage); URLs inside texts are not checked.
//
//   cd api && npx tsx ../plugin-api/harness/check_urls.ts <pack dir> [--only <scenario id prefix>]
//
// Lists everything other than 200 (404, 404 after a redirect, timeouts) and exits 1 if there is any. Meant to notice URLs changing when a publisher releases a new version
import { constants } from "node:crypto"
import { readFileSync } from "node:fs"
import { request as httpsRequest } from "node:https"
import path from "node:path"
import { ImportGuardedPack } from "../guarded_import"

const args = process.argv.slice(2)
const packDir = args.find(a => !a.startsWith("--"))
const onlyIdx = args.indexOf("--only")
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : null
if (!packDir) {
    console.error("usage: npx tsx ../plugin-api/harness/check_urls.ts <pack dir> [--only <scenario id prefix>]")
    process.exit(2)
}
const PACK_DIR = path.resolve(packDir)
const manifest = JSON.parse(readFileSync(path.join(PACK_DIR, "kazamap-plugin.json"), "utf8"))
const imported = await ImportGuardedPack(PACK_DIR)
const registry = await import("../../shared/plugin/registry")
// The range data file list (list.data) is JSON in the pack directory (read and then passed through the values check, as in the api)
registry.UseScopeDataLoader((p, file) => JSON.parse(readFileSync(path.join(p.dir!, file), "utf8")))
const { ScenarioDownloads } = await import("../../shared/ingest/scenarios")
const { failures, packs } = registry.UsePluginModules([{ manifest, pack: imported.default, guarded: imported.guarded, dir: PACK_DIR }])
if (failures.length || !packs.length) {
    console.error(`the pack failed to load: ${failures.map(f => f.error).join("; ")}`)
    process.exit(1)
}

// URL -> scenarios that use it
const urls = new Map<string, Set<string>>()
const addUrl = (url: string, scenarioId: string) => { urls.set(url, (urls.get(url) ?? new Set()).add(scenarioId)) }
for (const scenario of packs[0].pack.scenarios ?? []) {
    if (only && !scenario.id.startsWith(only)) { continue }
    addUrl(scenario.homepage, scenario.id)
    if (scenario.guide) { addUrl(scenario.guide.url, scenario.id) }
    if (scenario.registration) { addUrl(scenario.registration.url, scenario.id) }
    if (!scenario.acquire) { continue }
    const scopeSets: Record<string, string[]>[] = [{}]
    for (const s of scenario.acquire.scopes ?? []) {
        if (s.values?.length && !s.rows) { scopeSets.push({ [s.id]: s.values.map(v => v.value) }) }
    }
    for (const scopes of scopeSets) {
        let downloads: { url: string }[]
        try {
            downloads = ScenarioDownloads(scenario as Parameters<typeof ScenarioDownloads>[0], scopes)
        } catch {
            // No expansion can be made without choosing a required range (municipalities etc.)
            continue
        }
        for (const d of downloads) { addUrl(d.url, scenario.id) }
    }
}

const CONCURRENCY = 6
// GSI (Geospatial Information Authority of Japan) and others return 403 to the default User-Agent, so send a browser's
const HEADERS = { "User-Agent": "Mozilla/5.0 (compatible; kazamap-check-urls)" }
const request = async (url: string, method: "HEAD" | "GET"): Promise<string> => {
    try {
        const res = await fetch(url, { method, headers: HEADERS, redirect: "follow", signal: AbortSignal.timeout(30_000) })
        // For GET, only the headers are read, not the body
        await res.body?.cancel()
        return res.ok ? "ok" : String(res.status)
    } catch (e) {
        if ((e as { cause?: { code?: string } }).cause?.code === "ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED") { return legacyHead(url) }
        return (e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message
    }
}
// Node does not connect to servers without secure renegotiation (RFC 5746), such as www.gsi.go.jp and www1.gsi.go.jp.
// Guide links are opened in the user's browser, so only here the legacy connection is allowed, and these are listed apart from failures
// (kazamap's own fetch path cannot get them)
const legacyHead = (url: string) => new Promise<string>(resolve => {
    const req = httpsRequest(url, { method: "HEAD", headers: HEADERS, secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT, timeout: 30_000 }, res => {
        res.resume()
        resolve(res.statusCode && res.statusCode < 400 ? "legacy_tls" : String(res.statusCode))
    })
    req.on("timeout", () => { req.destroy(); resolve("timeout") })
    req.on("error", e => resolve(e.message))
    req.end()
})
// Pages that reject HEAD (CMSs returning 405 or 403 etc.) are retried with GET
const head = async (url: string): Promise<string> => {
    const status = await request(url, "HEAD")
    return ["ok", "legacy_tls"].includes(status) ? status : request(url, "GET")
}
const list = [...urls.keys()]
const bad: string[] = []
const legacy: string[] = []
let next = 0
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < list.length) {
        const url = list[next++]
        const status = await head(url)
        if (status === "legacy_tls") { legacy.push(`${url} (${[...urls.get(url)!].join(", ")})`) } else if (status !== "ok") { bad.push(`${status} ${url} (${[...urls.get(url)!].join(", ")})`) }
    }
}))
console.log(`checked ${list.length} URLs of ${new Set([...urls.values()].flatMap(s => [...s])).size} scenarios`)
for (const b of bad.sort()) { console.log("NG", b) }
// Opened only with legacy TLS (browsers can open them; they cannot be automatic fetch targets)
for (const l of legacy.sort()) { console.log("LEGACY_TLS", l) }
process.exit(bad.length ? 1 : 0)
