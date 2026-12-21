// Golden test for importing from a URL.
//
// - SSRF protection (manager/ingest/safe_fetch.ts): rejected addresses (IPv4 / IPv6 / IPv4-mapped), what allow_private_cidrs can open,
//   what it cannot open (link-local = metadata), URL checks (scheme, userinfo, allowed / denied hosts, variants of literal IPs),
//   DNS verdicts (localhost), redirect targets, size and time limits
// - Building URLs (shared/ingest/url_source.ts): guessing the service, Google Sheets, CKAN, ArcGIS, WFS, OGC API
// - The service (manager/ingest/url_fetch.ts): against a fake server inside this process (127.0.0.1; never leaves the machine), inspects, takes samples and imports
//   ArcGIS (offset paging, objectIds), OGC API (next), WFS (2.0 GeoJSON paging, 1.1 GML) and CKAN
// - POST /imports (url) -> import (CSV, ArcGIS, OGC API, WFS, CKAN), URLs rejected at intake, POST /imports/inspect and /imports/sample
// - Failure messages do not show internal addresses or ports; broken redirects; import.url.access; the cap on concurrent /imports/sample
//
//   cd api && npx tsx test/golden/url_fetch.ts
//
// Redis is db 15 of redis-app (localhost:6380). Creates and drops schema golden_u.

import "ansuko/plugins/prototype"
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import http from "node:http"
import { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "url_fetch.golden.json")
const PREVIEW_MAX_BYTES = 2000

// The fake server is on 127.0.0.1 / ::1, so loopback is opened in the import settings (checks that 169.254.0.0/16 stays closed even when written).
const APP_IMPORT = {
    max_upload_bytes: 4 * 1024 * 1024,
    concurrency: 1,
    default_schema: "golden_u",
    url: { allow_private_cidrs: ["127.0.0.0/8", "::1/128", "169.254.0.0/16"], preview_max_bytes: PREVIEW_MAX_BYTES, deny_hosts: ["*.denied.example"] },
}
setupConfig({ import: APP_IMPORT })
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-url-"))

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { Reload } = await import("kazamap-shared/helpers/config")
const {
    ArcGISLocationOf, CkanLocationOf, GoogleSheetsCsvUrl, GuessUrlService, OgcApiLocationOf, UrlFilename, WfsGetFeatureUrl, WfsLocationOf,
} = await import("kazamap-shared/ingest/url_source")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const { CheckFetchUrl, FetchPolicyOf, IsAllowedAddress, ReadBody, SafeFetch, WriteBodyToFile } = await import("@src/manager/ingest/safe_fetch")
const { FetchUrlSample, FetchUrlSources, InspectUrl } = await import("@src/manager/ingest/url_fetch")
const { IngestError } = await import("@src/manager/ingest/error")
const { StartIngest } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue } = await import("@src/manager/ingest/queue")

const WRITER = "golden_u_writer"
const ROLES = [WRITER, "golden_u_owner"]
const CLEANUP_SQL = `DROP SCHEMA IF EXISTS golden_u CASCADE;`
const SETUP_SQL = `
CREATE SCHEMA golden_u AUTHORIZATION golden_u_owner;
GRANT USAGE, CREATE ON SCHEMA golden_u TO ${WRITER};
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.imports;
`
type User = { uid: string, role: string, pgRole: string | null }
const WRITER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: WRITER }

// ------------------------------------------------------------------ Fake server

const feature = (id: number) => ({
    type: "Feature",
    id,
    properties: { OBJECTID: id, name: `p${id}` },
    geometry: { type: "Point", coordinates: [139 + id / 100, 35 + id / 100] },
})
const fc = (ids: number[], extra: Record<string, unknown> = {}) => ({ type: "FeatureCollection", features: ids.map(feature), ...extra })
const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_v, i) => from + i)
const TOTAL = 5

const WFS_CAPS_20 = `<?xml version="1.0" encoding="UTF-8"?>
<wfs:WFS_Capabilities version="2.0.0" xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:ows="http://www.opengis.net/ows/1.1">
<ows:ServiceIdentification><ows:Title>Golden &amp; WFS</ows:Title></ows:ServiceIdentification>
<ows:OperationsMetadata>
  <ows:Operation name="GetFeature"><ows:Parameter name="outputFormat"><ows:AllowedValues>
    <ows:Value>application/gml+xml; version=3.2</ows:Value><ows:Value>application/json</ows:Value>
  </ows:AllowedValues></ows:Parameter></ows:Operation>
  <ows:Constraint name="ImplementsResultPaging"><ows:NoValues/><ows:DefaultValue>TRUE</ows:DefaultValue></ows:Constraint>
</ows:OperationsMetadata>
<wfs:FeatureTypeList><wfs:FeatureType><wfs:Name>ns:pts</wfs:Name><wfs:Title>Points</wfs:Title></wfs:FeatureType></wfs:FeatureTypeList>
</wfs:WFS_Capabilities>`
const WFS_CAPS_11 = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;">]>
<wfs:WFS_Capabilities version="1.1.0" xmlns:wfs="http://www.opengis.net/wfs" xmlns:ows="http://www.opengis.net/ows">
<ows:OperationsMetadata><ows:Operation name="GetFeature"><ows:Parameter name="outputFormat"><ows:Value>text/xml; subtype=gml/3.1.1</ows:Value></ows:Parameter></ows:Operation></ows:OperationsMetadata>
<wfs:FeatureTypeList><wfs:FeatureType><wfs:Name>ns:pts</wfs:Name><wfs:Title>&lol2;</wfs:Title></wfs:FeatureType></wfs:FeatureTypeList>
</wfs:WFS_Capabilities>`
const WFS_GML = `<?xml version="1.0" encoding="UTF-8"?>
<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs" xmlns:gml="http://www.opengis.net/gml" xmlns:ns="http://example.com/ns">
${range(1, 4).map(i => `<gml:featureMember><ns:pts gml:id="pts.${i}"><ns:name>p${i}</ns:name><ns:geom><gml:Point srsName="urn:ogc:def:crs:EPSG::6668"><gml:pos>${35 + i / 100} ${139 + i / 100}</gml:pos></gml:Point></ns:geom></ns:pts></gml:featureMember>`).join("\n")}
</wfs:FeatureCollection>`

const CSV = "name,lon,lat\nA,139.1,35.1\nB,139.2,35.2\nC,139.3,35.3\n"
const BIG_CSV = "name,value\n" + range(0, 400).map(i => `row${i},${i}`).join("\n") + "\n"

const requested: string[] = []
const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost")
    requested.push(`${u.pathname}${u.search}`)
    const q = u.searchParams
    const json = (v: unknown, type = "application/json") => { res.writeHead(200, { "content-type": type }); res.end(JSON.stringify(v)) }
    const redirect = (to: string) => { res.writeHead(302, { location: to }); res.end() }
    const p = u.pathname
    if (p === "/file.csv") { res.writeHead(200, { "content-type": "text/csv" }); res.end(CSV); return }
    if (p === "/big.csv") { res.writeHead(200, { "content-type": "text/csv" }); res.end(BIG_CSV); return }
    if (p === "/big.zip") { res.writeHead(200, { "content-type": "application/zip" }); res.end(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(5000)])); return }
    if (p === "/download") { res.writeHead(200, { "content-type": "text/csv", "content-disposition": "attachment; filename*=UTF-8''%E6%96%BD%E8%A8%AD.csv" }); res.end(CSV); return }
    if (p === "/redirect-local") { redirect("/file.csv"); return }
    if (p === "/redirect-meta") { redirect("http://169.254.169.254/latest/meta-data/"); return }
    if (p === "/redirect-private") { redirect("http://10.0.0.1/x.csv"); return }
    if (p === "/redirect-loop") { redirect("/redirect-loop"); return }
    if (p === "/redirect-broken") { redirect("http://["); return }
    if (p === "/slow") { setTimeout(() => { res.writeHead(200); res.end("late") }, 1500); return }
    if (p === "/huge") { res.writeHead(200, { "content-type": "text/csv" }); res.end("x".repeat(10_000)); return }
    // ArcGIS (offset paging: maxRecordCount 2, exceededTransferLimit)
    if (p === "/arcgis/rest/services/Test/FeatureServer") {
        json({ serviceDescription: "Golden FS", supportedQueryFormats: "JSON, geoJSON", layers: [{ id: 0, name: "points", geometryType: "esriGeometryPoint" }, { id: 9, name: "group", subLayerIds: [0] }], tables: [{ id: 1, name: "table" }] })
        return
    }
    if (p === "/arcgis/rest/services/Test/FeatureServer/0") {
        json({ maxRecordCount: 2, objectIdField: "OBJECTID", supportedQueryFormats: "JSON, geoJSON", advancedQueryCapabilities: { supportsPagination: true } })
        return
    }
    if (p === "/arcgis/rest/services/Test/FeatureServer/0/query") {
        const offset = Number(q.get("resultOffset") ?? 0)
        const count = Number(q.get("resultRecordCount") ?? 2)
        const ids = range(offset + 1, Math.min(TOTAL, offset + count) + 1)
        json(fc(ids, offset + ids.length < TOTAL ? { properties: { exceededTransferLimit: true } } : {}), "application/geo+json")
        return
    }
    // ArcGIS (no paging support: objectIds)
    if (p === "/arcgis/rest/services/Old/MapServer/3") {
        json({ maxRecordCount: 2, objectIdField: "OBJECTID", supportedQueryFormats: "JSON, geoJSON" })
        return
    }
    if (p === "/arcgis/rest/services/Old/MapServer/3/query") {
        if (q.get("returnIdsOnly") === "true") { json({ objectIdFieldName: "OBJECTID", objectIds: [5, 3, 1, 4, 2] }); return }
        json(fc((q.get("objectIds") ?? "").split(",").map(Number)))
        return
    }
    // ArcGIS (an old server that cannot return GeoJSON)
    if (p === "/arcgis/rest/services/Ancient/FeatureServer/0") { json({ maxRecordCount: 1000, supportedQueryFormats: "JSON, AMF" }); return }
    if (p === "/arcgis/rest/services/Broken/FeatureServer/0") { json({ error: { code: 499, message: "Token Required" } }); return }
    // OGC API - Features (follows the next link; for evil, next points at the metadata)
    if (p === "/ogc/collections") { json({ collections: [{ id: "pts", title: "Points" }, { id: "dem", itemType: "coverage" }, { id: "evil" }] }); return }
    if (p === "/ogc/collections/pts/items") {
        const limit = Number(q.get("limit") ?? 10)
        const offset = Number(q.get("offset") ?? 0)
        const n = Math.min(2, limit)
        const ids = range(offset + 1, Math.min(TOTAL, offset + n) + 1)
        const links = offset + n < TOTAL ? [{ rel: "next", type: "application/geo+json", href: `items?limit=${limit}&offset=${offset + n}` }] : []
        json({ ...fc(ids), links }, "application/geo+json")
        return
    }
    if (p === "/ogc/collections/evil/items") { json({ ...fc([1]), links: [{ rel: "next", href: "http://169.254.169.254/latest/meta-data/" }] }); return }
    // WFS 2.0 (GeoJSON, paging)
    if (p === "/wfs") {
        if (q.get("request") === "GetCapabilities") { res.writeHead(200, { "content-type": "application/xml" }); res.end(WFS_CAPS_20); return }
        const count = Number(q.get("count") ?? 1000)
        const start = Number(q.get("startIndex") ?? 0)
        const ids = range(start + 1, Math.min(TOTAL, start + Math.min(count, 2)) + 1)
        // The server's cap (2 features) returns fewer than count. numberMatched shows there is more.
        json({ ...fc(ids), numberMatched: TOTAL, numberReturned: ids.length, crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::4326" } } })
        return
    }
    // WFS 1.1 (GML only, no paging. DOCTYPE entities are not expanded)
    if (p === "/wfs11") {
        if (q.get("request") === "GetCapabilities") { res.writeHead(200, { "content-type": "text/xml" }); res.end(WFS_CAPS_11); return }
        res.writeHead(200, { "content-type": "text/xml; subtype=gml/3.1.1" }); res.end(WFS_GML)
        return
    }
    // CKAN (the URL of r2's resource points at the metadata)
    if (p === "/ckan/api/3/action/package_show") {
        json({ success: true, result: { title: "Golden dataset", resources: [{ id: "r1", name: "facilities.csv", format: "CSV", url: `${BASE}/file.csv`, size: CSV.length }, { id: "r2", name: "evil", format: "CSV", url: "http://169.254.169.254/" }] } })
        return
    }
    if (p === "/ckan/api/3/action/resource_show") {
        const id = q.get("id")
        if (id === "r1") { json({ success: true, result: { url: `${BASE}/file.csv` } }); return }
        if (id === "r2") { json({ success: true, result: { url: "http://169.254.169.254/" } }); return }
        json({ success: false, error: { message: "Not found" } })
        return
    }
    res.writeHead(404)
    res.end("not found")
})
await new Promise<void>(resolve => server.listen(0, "::", resolve))
const PORT = (server.address() as AddressInfo).port
const BASE = `http://127.0.0.1:${PORT}`
/** The shape kept in the golden (ports removed). */
const scrub = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null).replaceAll(`:${PORT}`, ":<port>"))

const DEFAULT_POLICY = FetchPolicyOf({ allow_hosts: [], deny_hosts: [], allow_private_cidrs: [], allow_http: true })
const LOOPBACK_POLICY = FetchPolicyOf({ allow_hosts: [], deny_hosts: [], allow_private_cidrs: ["127.0.0.0/8", "::1/128", "169.254.0.0/16", "fd00::/8"], allow_http: true })
const signal = () => AbortSignal.timeout(10_000)
const outcome = async (fn: () => Promise<unknown>) => {
    try {
        return { ok: scrub(await fn()) }
    } catch (e) {
        if (e instanceof IngestError) { return { reason: e.reason, message: scrub(e.message) } }
        throw e
    }
}

// ------------------------------------------------------------------ Calls (same shape as imports.ts)

type Part = { name: string, value?: string }
const multipart = (parts: Part[]) => {
    const boundary = "----kazamapgolden" + Math.random().toString(16).slice(2)
    const chunks = parts.map(p => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value ?? ""}\r\n`))
    chunks.push(Buffer.from(`--${boundary}--\r\n`))
    return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}
const call = async (method: string, user: User, routePath: string[] = [], event: Record<string, unknown> = {}, data: unknown = {}) => {
    const def = (Services as any).imports[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data, queryString: {} }, { headers: {}, ...event, userInfo: { user } })
    return { status: res.statusCode ?? 200, body: res.body as any, headers: res.headers ?? {} }
}
const postImport = async (user: User, plan: unknown) => {
    const { body, contentType } = multipart([{ name: "plan", value: JSON.stringify(plan) }])
    const stream = Readable.from([body])
    return call("post_index", user, [], {
        headers: { "content-type": contentType, "content-length": String(body.length) },
        pipe: stream.pipe.bind(stream), unpipe: stream.unpipe.bind(stream), resume: stream.resume.bind(stream),
    })
}
const settle = async (uid: string) => {
    for (let i = 0; i < 600; i++) {
        const r = (await call("get_index", WRITER_USER, [uid])).body.rows[0]
        if (["succeeded", "failed", "canceled"].includes(r.status)) { return r }
        await new Promise(res => setTimeout(res, 50))
    }
    throw new Error(`import did not finish: ${uid}`)
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows

const ingest = async (plan: unknown) => {
    const res = await postImport(WRITER_USER, plan)
    if (res.status !== 202) { return { accepted: { status: res.status, reason: res.body?.reason ?? null, message: scrub(res.body?.message ?? null) } } }
    const done = await settle(res.body.rows[0].import_id)
    return scrub({
        status: done.status,
        row_count: done.row_count,
        error: done.error,
        source_name: done.source_name,
        geometry: done.summary?.geometry ?? null,
        columns: done.summary?.columns ?? null,
    })
}
const urlPlan = (table: string, source: Record<string, unknown>, format: string, geometry: Record<string, unknown> = { type: "native", column: "geom" }) => ({
    version: 1, kind: "table", format, source: { type: "url", ...source }, target: { schema: "golden_u", table }, geometry,
})

const result: Record<string, unknown> = {}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await GetIngestQueue().obliterate({ force: true })
    await StartIngest()

    // ---- 1. Rejected addresses ----
    const addresses = [
        "8.8.8.8", "1.1.1.1", "133.1.2.3", "127.0.0.1", "127.255.255.254", "10.1.2.3", "172.16.0.1", "172.31.255.255", "172.32.0.1",
        "192.168.1.1", "100.64.0.1", "169.254.169.254", "0.0.0.0", "224.0.0.1", "255.255.255.255", "192.0.2.1", "198.18.0.1",
        "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "fd00:ec2::23", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:8.8.8.8", "::ffff:10.0.0.1",
        "2001:db8::1", "2404:6800:4004:80f::200e", "64:ff9b::7f00:1", "2002:7f00:1::1", "ff02::1",
    ]
    result["01 addresses"] = Object.fromEntries(addresses.map(a => [a, {
        "default": IsAllowedAddress(a, DEFAULT_POLICY),
        "loopback, 169.254 and fd00::/8 opened": IsAllowedAddress(a, LOOPBACK_POLICY),
    }]))

    // ---- 2. URL checks (before DNS lookup) ----
    const hostPolicy = FetchPolicyOf({ allow_hosts: ["*.go.jp", "example.com"], deny_hosts: ["bad.go.jp"], allow_private_cidrs: [], allow_http: false })
    const urls = [
        "https://www.gsi.go.jp/a.csv", "https://go.jp/a.csv", "https://bad.go.jp/a.csv", "https://sub.example.com/a.csv", "https://example.com/a.csv",
        "http://www.gsi.go.jp/a.csv", "https://evilgo.jp/a.csv", "https://www.gsi.go.jp./a.csv",
    ]
    const literals = [
        "http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/", "http://127.1/", "http://[::1]/", "http://[::ffff:7f00:1]/",
        "http://169.254.169.254/latest/meta-data/", "http://[fd00:ec2::254]/", "http://user:pass@example.com/", "ftp://example.com/a.csv",
        "file:///etc/passwd", "https://localhost/", "http://8.8.8.8/",
    ]
    result["02 URL checks"] = {
        "allow list *.go.jp and example.com / deny bad.go.jp / https only": Object.fromEntries(urls.map(u => [u, CheckFetchUrl(u, hostPolicy)])),
        "literal IPs (default)": Object.fromEntries(literals.map(u => [u, CheckFetchUrl(u, DEFAULT_POLICY)])),
        "literal IPs (loopback and 169.254 opened)": Object.fromEntries(literals.map(u => [u, CheckFetchUrl(u, LOOPBACK_POLICY)])),
        "allow_private_cidrs typo": (() => { try { FetchPolicyOf({ allow_hosts: [], deny_hosts: [], allow_private_cidrs: ["10.0.0.0/33"], allow_http: true }); return "ok" } catch (e) { return (e as Error).message } })(),
    }

    // ---- 3. Fetching (fake server: DNS verdicts, redirects, limits) ----
    const text = async (url: string, policy = LOOPBACK_POLICY) => {
        const { res, url: final } = await SafeFetch(url, { policy, signal: signal() })
        return { url: final, body: (await ReadBody(res, 1000, signal(), true)).data.toString("utf-8").slice(0, 30) }
    }
    const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-url-files-"))
    result["03 fetching"] = {
        "127.0.0.1 (default -> rejected)": await outcome(() => text(`${BASE}/file.csv`, DEFAULT_POLICY)),
        // Whether localhost returns ::1 or 127.0.0.1 first depends on the environment.
        // The message does not show the address DNS returned (only the log does).
        "localhost (default -> rejected by the DNS verdict)": await outcome(() => text(`http://localhost:${PORT}/file.csv`, DEFAULT_POLICY)),
        "localhost (loopback opened)": await outcome(() => text(`http://localhost:${PORT}/file.csv`)),
        "redirect to the same host": await outcome(() => text(`${BASE}/redirect-local`)),
        "redirect to metadata (rejected even with 169.254 opened)": await outcome(() => text(`${BASE}/redirect-meta`)),
        "redirect to a private address": await outcome(() => text(`${BASE}/redirect-private`)),
        "redirect loop": await outcome(() => text(`${BASE}/redirect-loop`)),
        "broken redirect target": await outcome(() => text(`${BASE}/redirect-broken`)),
        // The message does not show the connection address or port (only the code).
        "cannot connect": await outcome(() => text("http://127.0.0.1:1/")),
        "404": await outcome(() => text(`${BASE}/nothing`)),
        "time limit": await outcome(async () => {
            const { res } = await SafeFetch(`${BASE}/slow`, { policy: LOOPBACK_POLICY, signal: AbortSignal.timeout(300) })
            return (await ReadBody(res, 1000, AbortSignal.timeout(300))).data.length
        }),
        "size limit (file)": await outcome(async () => {
            const { res } = await SafeFetch(`${BASE}/huge`, { policy: LOOPBACK_POLICY, signal: signal() })
            await WriteBodyToFile(res, path.join(tmp, "huge"), { received: 0, maxBytes: 5000 }, signal())
            return "written"
        }),
        "requested": scrub(requested.splice(0)),
    }

    // ---- 4. Building URLs ----
    result["04 building URLs"] = {
        "guessing the service": Object.fromEntries([
            "https://example.com/a.csv",
            "https://docs.google.com/spreadsheets/d/1AbC_d-E/edit#gid=12",
            "https://services.arcgis.com/x/arcgis/rest/services/Parks/FeatureServer/0",
            "https://gis.city.example.jp/arcgis/rest/services/Base/MapServer",
            "https://example.jp/geoserver/ows?service=WFS&request=GetCapabilities",
            "https://example.jp/geoserver/wfs",
            "https://demo.ldproxy.net/daraa/collections/AeronauticCrv/items",
            "https://www.geospatial.jp/ckan/dataset/tokyo-shelters",
        ].map(u => [u, GuessUrlService(u)])),
        "Google Sheets": {
            "share link (#gid)": GoogleSheetsCsvUrl("https://docs.google.com/spreadsheets/d/1AbC_d-E/edit#gid=12"),
            "share link (gid given)": GoogleSheetsCsvUrl("https://docs.google.com/spreadsheets/d/1AbC_d-E/edit?usp=sharing", "345"),
            "published to the web": GoogleSheetsCsvUrl("https://docs.google.com/spreadsheets/d/e/2PACX-1vT/pubhtml?gid=0&single=true"),
            "non-digit gid": GoogleSheetsCsvUrl("https://docs.google.com/spreadsheets/d/1AbC/edit", "0&x=1"),
            "not Google": GoogleSheetsCsvUrl("https://docs.google.com.evil.example/spreadsheets/d/1AbC/edit"),
        },
        "CKAN": [
            CkanLocationOf("https://www.geospatial.jp/ckan/dataset/tokyo-shelters"),
            CkanLocationOf("https://data.city.example.jp/dataset/%E9%81%BF%E9%9B%A3%E6%89%80/resource/abc-123"),
        ],
        "ArcGIS": [ArcGISLocationOf("https://x/arcgis/rest/services/P/FeatureServer/12?f=pjson"), ArcGISLocationOf("https://x/arcgis/rest/services/P/MapServer/")],
        "WFS": {
            "entry": WfsLocationOf("https://example.jp/geoserver/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=ns:pts,ns:b&map=/x.map"),
            "2.0 GetFeature": WfsGetFeatureUrl("https://example.jp/wfs?map=a", { version: "2.0.0", typeName: "ns:pts", outputFormat: "application/json", count: 100, startIndex: 200 }),
            "1.1 GetFeature": WfsGetFeatureUrl("https://example.jp/wfs", { version: "1.1.0", typeName: "ns:pts", outputFormat: null, count: 100, startIndex: 200 }),
        },
        "OGC API": [OgcApiLocationOf("https://demo.ldproxy.net/daraa/collections/AeronauticCrv/items?f=json"), OgcApiLocationOf("https://demo.example/ogc/")],
        "file name": [
            UrlFilename("https://example.com/data/%E6%96%BD%E8%A8%AD.csv?x=1"),
            UrlFilename("https://example.com/download", "application/geo+json"),
            UrlFilename("https://example.com/download", "text/csv", "attachment; filename=\"a/../b.csv\""),
        ],
    }

    // ---- 5. Inspecting (the body of POST /imports/inspect) ----
    const inspect = (url: string, service: any = null) => outcome(() => InspectUrl(url, service, { policy: LOOPBACK_POLICY, signal: signal() }))
    result["05 inspecting"] = {
        "file": await inspect(`${BASE}/file.csv`),
        "ArcGIS (service)": await inspect(`${BASE}/arcgis/rest/services/Test/FeatureServer`),
        "ArcGIS (layer URL)": await inspect(`${BASE}/arcgis/rest/services/Test/FeatureServer/0`),
        "OGC API": await inspect(`${BASE}/ogc/collections/pts/items`),
        "WFS 2.0": await inspect(`${BASE}/wfs?service=WFS&request=GetCapabilities`, "wfs"),
        "WFS 1.1 (DOCTYPE entities are not expanded)": await inspect(`${BASE}/wfs11`, "wfs"),
        "CKAN": await inspect(`${BASE}/ckan/dataset/golden`),
        "not a WFS": await inspect(`${BASE}/file.csv`, "wfs"),
        "requested": scrub(requested.splice(0)),
    }

    // ---- 6. Sample (the body of POST /imports/sample) ----
    const sample = (source: { url: string, service: any, resource?: string }) => outcome(async () => {
        const s = await FetchUrlSample(source, { policy: LOOPBACK_POLICY, signal: signal(), maxBytes: PREVIEW_MAX_BYTES })
        const body = s.data.toString("utf-8")
        return { filename: s.filename, truncated: s.truncated, size: s.size, bytes: s.data.length, head: body.slice(0, 60), features: body.startsWith("{") ? JSON.parse(body).features?.length ?? null : null }
    })
    result["06 sample"] = {
        "CSV": await sample({ url: `${BASE}/file.csv`, service: "file" }),
        "big CSV (cut at the last newline, head only)": await sample({ url: `${BASE}/big.csv`, service: "file" }),
        "big zip (cannot be previewed)": await sample({ url: `${BASE}/big.zip`, service: "file" }),
        "Content-Disposition name": await sample({ url: `${BASE}/download`, service: "file" }),
        "ArcGIS (first page)": await sample({ url: `${BASE}/arcgis/rest/services/Test/FeatureServer`, service: "arcgis_feature_server", resource: "0" }),
        "ArcGIS (objectIds)": await sample({ url: `${BASE}/arcgis/rest/services/Old/MapServer`, service: "arcgis_feature_server", resource: "3" }),
        "ArcGIS (cannot return GeoJSON)": await sample({ url: `${BASE}/arcgis/rest/services/Ancient/FeatureServer`, service: "arcgis_feature_server", resource: "0" }),
        "ArcGIS (error response)": await sample({ url: `${BASE}/arcgis/rest/services/Broken/FeatureServer`, service: "arcgis_feature_server", resource: "0" }),
        "OGC API (first page)": await sample({ url: `${BASE}/ogc`, service: "ogc_api_features", resource: "pts" }),
        "WFS 2.0 (GeoJSON)": await sample({ url: `${BASE}/wfs`, service: "wfs", resource: "ns:pts" }),
        "WFS 1.1 (GML)": await sample({ url: `${BASE}/wfs11`, service: "wfs", resource: "ns:pts" }),
        "CKAN": await sample({ url: `${BASE}/ckan/dataset/golden`, service: "ckan", resource: "r1" }),
        "CKAN (resource URL is metadata)": await sample({ url: `${BASE}/ckan/dataset/golden`, service: "ckan", resource: "r2" }),
        "requested": scrub(requested.splice(0)),
    }

    // ---- 7. Fetching (into the import's temp directory) ----
    const sources = (plan: unknown) => outcome(async () => {
        const parsed = ParseImportPlan(plan)
        if (!parsed.ok) { return { issues: parsed.issues } }
        const dir = mkdtempSync(path.join(tmp, "src-"))
        const files = await FetchUrlSources(parsed.plan, dir, { signal: signal(), progress: () => undefined })
        return files.map(f => {
            const body = readFileSync(f.path, "utf-8")
            return { file: path.basename(f.path), entry: f.entry ?? null, features: body.startsWith("{") ? JSON.parse(body).features.length : null, bytes: body.length }
        }).concat(readdirSync(dir).includes("download.part") ? [{ file: "download.part", entry: null, features: null, bytes: -1 }] : [])
    })
    result["07 fetching into the temp directory"] = {
        "ArcGIS (offset paging)": await sources(urlPlan("t", { url: `${BASE}/arcgis/rest/services/Test/FeatureServer`, service: "arcgis_feature_server", resource: "0" }, "geojson")),
        "ArcGIS (objectIds)": await sources(urlPlan("t", { url: `${BASE}/arcgis/rest/services/Old/MapServer`, service: "arcgis_feature_server", resource: "3" }, "geojson")),
        "OGC API (next)": await sources(urlPlan("t", { url: `${BASE}/ogc`, service: "ogc_api_features", resource: "pts" }, "geojson")),
        "OGC API (next is metadata -> rejected)": await sources(urlPlan("t", { url: `${BASE}/ogc`, service: "ogc_api_features", resource: "evil" }, "geojson")),
        "WFS 2.0 (GeoJSON paging)": await sources(urlPlan("t", { url: `${BASE}/wfs`, service: "wfs", resource: "ns:pts" }, "geojson")),
        "WFS 1.1 (GML, no paging)": await sources(urlPlan("t", { url: `${BASE}/wfs11`, service: "wfs", resource: "ns:pts" }, "gml")),
        "asking WFS 1.1 for GeoJSON": await sources(urlPlan("t", { url: `${BASE}/wfs11`, service: "wfs", resource: "ns:pts" }, "geojson")),
        "zip is saved as .zip": await sources(urlPlan("t", { url: `${BASE}/big.zip`, service: "file", entry: "a/b.shp" }, "shapefile")),
        "Plan validation (format mismatch, missing resource, userinfo)": [
            ParseImportPlan(urlPlan("t", { url: `${BASE}/x`, service: "arcgis_feature_server" }, "csv")),
            ParseImportPlan(urlPlan("t", { url: "https://u:p@example.com/a.csv" }, "csv", { type: "none" })),
            ParseImportPlan({ version: 1, kind: "raster", format: "geotiff", name: "r", source: { type: "url", url: "https://example.com/ogc", service: "ogc_api_features", resource: "x" } }),
        ].map(r => r.ok ? "ok" : r.issues.map(i => `${i.path.join(".")}: ${i.reason ?? i.code}`)),
        "requested": scrub(requested.splice(0)),
    }

    // ---- 8. POST /imports (url) -> import ----
    const xy = { type: "xy", x: "lon", y: "lat", srid: 4326, column: "geom" }
    result["08 import"] = {
        "CSV (file)": await ingest(urlPlan("u_csv", { url: `${BASE}/redirect-local` }, "csv", xy)),
        "CSV (CKAN)": await ingest(urlPlan("u_ckan", { url: `${BASE}/ckan/dataset/golden`, service: "ckan", resource: "r1" }, "csv", xy)),
        "ArcGIS": await ingest(urlPlan("u_arcgis", { url: `${BASE}/arcgis/rest/services/Test/FeatureServer`, service: "arcgis_feature_server", resource: "0" }, "geojson")),
        "OGC API": await ingest(urlPlan("u_ogc", { url: `${BASE}/ogc`, service: "ogc_api_features", resource: "pts" }, "geojson")),
        "WFS 2.0 (GeoJSON)": await ingest(urlPlan("u_wfs", { url: `${BASE}/wfs`, service: "wfs", resource: "ns:pts" }, "geojson")),
        "WFS 1.1 (GML)": await ingest(urlPlan("u_wfs_gml", { url: `${BASE}/wfs11`, service: "wfs", resource: "ns:pts" }, "gml")),
        "redirect to metadata (rejected when fetching)": await ingest(urlPlan("u_meta", { url: `${BASE}/redirect-meta` }, "csv", { type: "none" })),
        "rejected at intake: private": await ingest(urlPlan("u_private", { url: "http://10.0.0.1/a.csv" }, "csv", { type: "none" })),
        "rejected at intake: metadata (even if opened in the config)": await ingest(urlPlan("u_meta2", { url: "http://169.254.169.254/latest/meta-data/" }, "csv", { type: "none" })),
        "rejected at intake: denied host": await ingest(urlPlan("u_deny", { url: "https://data.denied.example/a.csv" }, "csv", { type: "none" })),
        "tables": await rows(`
            SELECT c.relname, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM golden_u.%I', c.relname), false, true, '')))[1]::text::int AS n
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'golden_u' AND c.relkind = 'r' ORDER BY c.relname`),
        "recorded source_name": scrub((await rows(`SELECT source_name FROM ${SYSTEM_SCHEMA}.imports_live WHERE source_name LIKE 'http%' ORDER BY source_name`)).map(r => r.source_name)),
    }
    requested.splice(0)

    // ---- 9. API (POST /imports/inspect, /imports/sample, GET /imports/targets) ----
    const sampled = await call("post_sample", WRITER_USER, [], {}, { url: `${BASE}/big.csv`, service: "file" })
    result["09 API"] = {
        "targets url": (({ url_fetch, url_preview_max_bytes }) => ({ url_fetch, url_preview_max_bytes }))((await call("get_targets", WRITER_USER)).body.rows[0]),
        "inspect": scrub((await call("post_inspect", WRITER_USER, [], {}, { url: `${BASE}/arcgis/rest/services/Test/FeatureServer/0` })).body.rows[0]),
        "inspect (rejected at intake)": (r => ({ status: r.status, reason: r.body.reason }))(JSON.parse(JSON.stringify(await call("post_inspect", WRITER_USER, [], {}, { url: "http://169.254.169.254/" })))),
        "inspect (invalid service)": (await call("post_inspect", WRITER_USER, [], {}, { url: `${BASE}/a`, service: "ftp" })).status,
        "sample": { status: sampled.status, headers: sampled.headers, bytes: (sampled.body as Buffer).length },
        "sample (cannot fetch)": await (async () => { const r = await call("post_sample", WRITER_USER, [], {}, { url: `${BASE}/redirect-meta`, service: "file" }); return { status: r.status, body: scrub(typeof r.body === "string" ? JSON.parse(r.body) : r.body) } })(),
        // At most two samples are fetched at once (the third gets 429 url_busy).
        "concurrent samples": await (async () => {
            const slow = () => call("post_sample", WRITER_USER, [], {}, { url: `${BASE}/slow`, service: "file" })
            const running = [slow(), slow()]
            const third = await slow()
            return { running: (await Promise.all(running)).map(r => r.status), third: { status: third.status, reason: (typeof third.body === "string" ? JSON.parse(third.body) : third.body)?.reason ?? null } }
        })(),
    }

    // ---- 10. import.url.access (roles that may use URL imports) ----
    const writeImportConfig = (url: Record<string, unknown>) => {
        writeFileSync(path.join(process.env.CONFIG_DIR!, "app.yaml"), yaml.dump({ import: { ...APP_IMPORT, url: { ...APP_IMPORT.url, ...url } } }))
        Reload("app")
    }
    const statusOf = (r: { status: number, body: any }) => ({ status: r.status, reason: (typeof r.body === "string" ? JSON.parse(r.body) : r.body)?.reason ?? null })
    const ADMIN_USER: User = { uid: "GOLD-TEST-ADMN-0001", role: "admin", pgRole: WRITER }
    const access: Record<string, unknown> = {}
    result["10 import.url.access"] = access
    writeImportConfig({ access: "admin" })
    try {
        Object.assign(access, {
            "admin: targets url_fetch (user / admin)": [
                (await call("get_targets", WRITER_USER)).body.rows[0].url_fetch,
                (await call("get_targets", ADMIN_USER)).body.rows[0].url_fetch,
            ],
            "admin: inspect (user)": statusOf(await call("post_inspect", WRITER_USER, [], {}, { url: `${BASE}/file.csv` })),
            "admin: sample (user)": statusOf(await call("post_sample", WRITER_USER, [], {}, { url: `${BASE}/file.csv`, service: "file" })),
            "admin: import intake (user)": statusOf(await postImport(WRITER_USER, urlPlan("u_access", { url: `${BASE}/file.csv` }, "csv", { type: "none" }))),
            "admin: inspect (admin)": (await call("post_inspect", ADMIN_USER, [], {}, { url: `${BASE}/file.csv` })).status,
        })
        writeImportConfig({ access: "none" })
        access["none: targets url_fetch (admin)"] = (await call("get_targets", ADMIN_USER)).body.rows[0].url_fetch
    } finally {
        writeImportConfig({})
    }

    compareGolden(GOLDEN_PATH, result)
} finally {
    await admin.query(CLEANUP_SQL).catch(() => undefined)
    await admin.end()
    await CloseIngestQueue().catch(() => undefined)
    await Close().catch(() => undefined)
    server.close()
}
process.exit(0)
