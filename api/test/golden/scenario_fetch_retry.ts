// Golden test for retry and resume of open data scenario fetches (scenario_fetch.ts). No DB.
//
// - Cut midway (ECONNRESET) -> if the server honors Range, continue with If-Range (206). The file equals the original and counted bytes are not doubled
// - A server that ignores Range (no Accept-Ranges) -> start over
// - The content changed during retry (If-Range mismatch, 200) -> rewrite from the start
// - 503 from the server is retried; 404 is not; failure when the cut continues past the retry limit
// - 206 whose start does not match -> fail without appending
//
//   cd api && npx tsx test/golden/scenario_fetch_retry.ts
//
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "scenario_fetch_retry.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

setupConfig({})
const registry = await import("kazamap-shared/plugin/registry")
const { FetchScenarioSources, SetScenarioFetchRetryDelays } = await import("@src/manager/ingest/scenario_fetch")
const { SetFetchTransport } = await import("@src/manager/ingest/safe_fetch")

const label = (s: string) => ({ en_US: s, ja_JP: s })
const URL_A = "https://example.com/data/big.zip"
const pack = {
    manifest: { id: "zr", apiVersion: 1, version: "0.0.1", name: label("zr"), license: "Apache-2.0", recommended: { locale: "en_US" } },
    pack: {
        scenarioGroups: [{ id: "zr.g", label: label("g") }],
        scenarios: [{
            id: "zr.big", group: "zr.g", title: label("big"), publisher: label("x"), version: "2026", homepage: "https://example.com/", licenseClass: "open", license: "x", attribution: "x",
            acquire: { hosts: ["example.com"], approxBytes: 1000, files: [{ url: URL_A, entry: "big.shp" }] },
            plan: { format: "shapefile", columns: [{ source: "A", name: "a", type: "text" }], geometry: { type: "native", column: "geom", srid: 4326 }, defaultTable: "zr_big", fileImportable: true },
        }],
    },
}
const loaded = registry.UsePluginModules([pack] as never)
check("pack loads", !loaded.failures.length)
if (loaded.failures.length) { console.error(loaded.failures) }
registry.UseActiveRegions(() => null)
SetScenarioFetchRetryDelays([1, 1, 1])

const plan = { kind: "table", source: { type: "scenario", scopes: {} }, scenario: { id: "zr.big" } } as never
const FULL = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251))
const CHANGED = Buffer.from(Array.from({ length: 900 }, (_, i) => (i * 7) % 253))

/** Folder of the fetch in progress (set by run) */
let workDir = ""
/** Waits until a file in workDir has the size (up to 10 seconds) */
const waitWritten = async (size: number) => {
    const until = Date.now() + 10_000
    while (Date.now() < until) {
        if (readdirSync(workDir).some(f => statSync(path.join(workDir, f)).size === size)) { return }
        await new Promise(resolve => setTimeout(resolve, 5))
    }
}
/**
 * A body that streams partway then is cut with ECONNRESET (same code as when node's http is cut by the peer).
 * The cut waits until the first part is in the file, because the resume position is the size of the file (a fixed delay failed on a slow machine).
 */
const cutBody = (data: Buffer, cutAt: number) => new ReadableStream<Uint8Array>({
    async start(controller) {
        controller.enqueue(new Uint8Array(data.subarray(0, cutAt)))
        await waitWritten(cutAt)
        controller.error(Object.assign(new Error("aborted"), { code: "ECONNRESET" }))
    },
})
type Req = { range: string | null, ifRange: string | null }
type Handler = (req: Req, n: number) => Response

/** Builds a response in handler and fetches. Returns request headers, resulting file, counted bytes and failure. */
const run = async (handler: Handler) => {
    const reqs: Req[] = []
    SetFetchTransport(async (_url, init) => {
        const req = { range: init.headers.Range ?? null, ifRange: init.headers["If-Range"] ?? null }
        reqs.push(req)
        return handler(req, reqs.length)
    })
    workDir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-pfr-"))
    let lastBytes: number | null = null
    try {
        const fetched = await FetchScenarioSources(plan, workDir, { maxBytes: 10_000, signal: new AbortController().signal, progress: p => { lastBytes = p.processed_bytes ?? null } })
        const data = readFileSync(fetched[0].path)
        return { reqs, ok: true as const, data, bytes: lastBytes, error: null }
    } catch (e) {
        return { reqs, ok: false as const, data: null, bytes: lastBytes, error: `${(e as { reason?: string }).reason ?? "?"}: ${(e as Error).message}` }
    } finally {
        SetFetchTransport(null)
    }
}
const ranged = { "accept-ranges": "bytes", etag: "\"v1\"" }
const summary = (r: Awaited<ReturnType<typeof run>>, expected?: Buffer) => ({
    requests: r.reqs,
    ok: r.ok,
    same: expected && r.data ? r.data.equals(expected) : null,
    bytes: r.bytes,
    error: r.error,
})

// 1. Cut at 400 bytes, continue with Range
{
    const r = await run((req, n) => {
        if (n === 1) { return new Response(cutBody(FULL, 400), { headers: { ...ranged, "content-length": String(FULL.length) } }) }
        const start = Number(/^bytes=(\d+)-$/.exec(req.range ?? "")?.[1] ?? -1)
        return new Response(new Uint8Array(FULL.subarray(start)), { status: 206, headers: { ...ranged, "content-range": `bytes ${start}-${FULL.length - 1}/${FULL.length}`, "content-length": String(FULL.length - start) } })
    })
    result.resume = summary(r, FULL)
    check("after a cut, continues with Range; the file equals the original; counted bytes are for one pass",
        r.ok && !!r.data?.equals(FULL) && r.reqs.length === 2 && r.reqs[0].range === null && r.reqs[1].range === "bytes=400-" && r.reqs[1].ifRange === "\"v1\"" && r.bytes === FULL.length)
}

// 2. A server that ignores Range starts over
{
    const r = await run((_req, n) => n === 1
        ? new Response(cutBody(FULL, 400), { headers: { "content-length": String(FULL.length) } })
        : new Response(new Uint8Array(FULL), { headers: { "content-length": String(FULL.length) } }))
    result.no_range = summary(r, FULL)
    check("a server that ignores Range is fetched again from the start", r.ok && !!r.data?.equals(FULL) && r.reqs.length === 2 && r.reqs[1].range === null && r.bytes === FULL.length)
}

// 3. Content changed during retry (If-Range mismatch, 200 with the whole body)
{
    const r = await run((_req, n) => n === 1
        ? new Response(cutBody(FULL, 400), { headers: { ...ranged, "content-length": String(FULL.length) } })
        : new Response(new Uint8Array(CHANGED), { headers: { "accept-ranges": "bytes", etag: "\"v2\"", "content-length": String(CHANGED.length) } }))
    result.changed = summary(r, CHANGED)
    check("when the content changed, it is rewritten from the start", r.ok && !!r.data?.equals(CHANGED) && r.reqs[1].range === "bytes=400-" && r.bytes === CHANGED.length)
}

// 4. 503 is retried
{
    const r = await run((_req, n) => n === 1 ? new Response("busy", { status: 503 }) : new Response(new Uint8Array(FULL)))
    result.http_503 = summary(r, FULL)
    check("503 is retried", r.ok && !!r.data?.equals(FULL) && r.reqs.length === 2)
}

// 5. 404 is not retried
{
    const r = await run(() => new Response("no", { status: 404 }))
    result.http_404 = summary(r)
    check("404 is not retried", !r.ok && r.reqs.length === 1 && r.error === "fetch_failed: HTTP 404 example.com")
}

// 6. Failure at the limit if cuts continue (first try + 3 retries)
{
    const r = await run(() => new Response(cutBody(FULL, 100), { headers: { "content-length": String(FULL.length) } }))
    result.always_reset = summary(r)
    check("fails at the limit if cuts continue", !r.ok && r.reqs.length === 4 && r.error === "fetch_failed: ECONNRESET")
}

// 7. 206 whose start does not match
{
    const r = await run((_req, n) => n === 1
        ? new Response(cutBody(FULL, 400), { headers: { ...ranged, "content-length": String(FULL.length) } })
        : new Response(new Uint8Array(FULL.subarray(300)), { status: 206, headers: { ...ranged, "content-range": `bytes 300-${FULL.length - 1}/${FULL.length}` } }))
    result.bad_range = summary(r)
    check("fails without appending if the start of the 206 does not match", !r.ok && r.reqs.length === 2 && r.error === "fetch_failed: unexpected partial content: example.com")
}

SetScenarioFetchRetryDelays(null)
if (failures.length) {
    console.error("[GOLDEN] failed:\n" + failures.map(f => `  - ${f}`).join("\n"))
    console.error(JSON.stringify(result, null, 2))
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
console.info("[OK] scenario_fetch_retry")
process.exit(0)
