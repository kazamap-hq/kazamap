// Golden test for the world-wide layer. Runs regardless of installed packs (golden:common).
//
// - registration: the world-wide layer (shared/plugin/global/) is always enabled regardless of region blocking, comes after region packs, does not appear in the region list (Packs),
//   the pack id cannot be global, and the row filter range (rows) is validated
// - Natural Earth scenario: Plan defaults, URL fetched (one file even when a range is chosen), range validation, row conditions
// - auto fetch: fetch is replaced and returns a sample admin-0 zip built with DuckDB (nothing goes outside). Choosing countries imports only their rows.
// - country code keys (global.iso3166_1): the JS and PG expressions give the same value, column guessing, code_join with the imported countries (reference data global.country),
//   POST /imports/match
// - geoBoundaries (per country and level): license per range value (ScenarioLicenses, strictest class, classes needing confirmation), size of the selection,
//   import simulating the LFS redirect (github.com -> media.githubusercontent.com; GeoJSON in a zip), redirect to a host that is not allowed,
//   attribution of the imported table (properties.source.licenses)
// - HDX COD-AB (per country and level): expansion and validation of URL parts per value (parts: resource UUID, lower case alpha-3), GADM-derived country class,
//   import simulating the HDX -> S3 redirect (level Shapefile in a zip). GADM is guidance only (no acquire).
// - WorldPop (raster scenario; Plan is kind: "raster"): {...} in a range that is not each (year), registration checks, POST /scenarios/:id/plan.
//   Importing (needs GDAL) is case 07 in rasters.ts.
// - building footprints (Microsoft, Google; tile range is a bbox per value): tile count, parts, range, URL, bbox validation, import of gzipped GeoJSONL (read_json) and
//   CSV without a header (read_csv) (the geometry is built by transform; Microsoft puts 2 tiles in one table)
//
//   cd api && npx tsx test/golden/global_scenarios.ts
//
// Redis is db 15 of redis-app (localhost:6380). Creates and drops schema golden_w.

import "ansuko/plugins/prototype"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { gzipSync } from "node:zlib"
import { fileURLToPath } from "node:url"
import { zipSync } from "fflate"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "global_scenarios.golden.json")

setupConfig({ import: { max_upload_bytes: 4 * 1024 * 1024, concurrency: 1, default_schema: "golden_w" } })
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-global-"))

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const {
    BuildScenarioPlan, BuildScenarioRasterPlan, LICENSE_CONFIRM_CLASSES, ScenarioDownloads, ScenarioLicenses, ScenarioRowFilters, ScenarioScopeBytes, ScenarioScopeIssues, StrictestLicenseClass,
} = await import("kazamap-shared/ingest/scenarios")
const { LoadPacks, Packs, ScenarioEntries, ScenarioGroups, ScenarioOf, RasterScenarioOf, UseActiveRegions, UseScopeDataLoader } = await import("kazamap-shared/plugin/registry")
const { GLOBAL_MODULE } = await import("kazamap-shared/plugin/global/index")
const { GLOBAL_SCOPE_DATA } = await import("kazamap-shared/plugin/global/scope_data")
const summary = await import("kazamap-shared/plugin/global/summary")
const { MS_BUILDINGS_PART_ID, MS_BUILDINGS_RELEASE } = await import("kazamap-shared/plugin/global/buildings_data")
const { CODAB_MAX_LEVEL_OF_DATA, CODAB_VERSION_OF_DATA } = await import("kazamap-shared/plugin/global/codab_values")
const { ReadScenarioScopeData, UseScenarioScopeData } = await import("@src/manager/scenario_scope_data")
// The list of data files per range (building footprint tiles, geoBoundaries, COD-AB countries; list.data) is read the same way as in the api
UseScenarioScopeData()
const { Iso3166KeySql, NormalizeIso3166, ISO3166_CODE_KEY } = await import("kazamap-shared/plugin/global/iso3166")
const { ApplySqlTemplate } = await import("kazamap-shared/plugin/types")
const { GuessGeometry } = await import("kazamap-shared/ingest/geometry_guess")
const { StartIngest } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue } = await import("@src/manager/ingest/queue")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { SetFetchTransport } = await import("@src/manager/ingest/safe_fetch")

const WRITER = "golden_w_writer"
const ROLES = [WRITER, "golden_w_owner"]
const CLEANUP_SQL = `DROP SCHEMA IF EXISTS golden_w CASCADE;`
const SETUP_SQL = `
CREATE SCHEMA golden_w AUTHORIZATION golden_w_owner;
GRANT USAGE, CREATE ON SCHEMA golden_w TO ${WRITER};
GRANT ${ROLES.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.imports;
`
type User = { uid: string, role: string, pgRole: string | null }
const WRITER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: WRITER }

// ------------------------------------------------------------------ calls (same shape as code_join.ts)

const call = async (service: "imports" | "scenarios", method: string, user: User, routePath: string[] = [], event: Record<string, unknown> = {}, data: unknown = {}, queryString: Record<string, string> = {}) => {
    const def = (Services as any)[service][method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data, queryString }, { headers: {}, ...event, userInfo: { user } })
    return { status: res.statusCode ?? 200, body: res.body as any }
}
const postImport = async (user: User, plan: unknown, csv?: string) => {
    const boundary = "----kazamapgolden" + Math.random().toString(16).slice(2)
    const file = csv === undefined ? ""
        : `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data.csv"\r\nContent-Type: application/octet-stream\r\n\r\n${csv}\r\n`
    const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="plan"\r\n\r\n${JSON.stringify(plan)}\r\n${file}--${boundary}--\r\n`)
    const stream = Readable.from([body])
    return call("imports", "post_index", user, [], {
        headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(body.length) },
        pipe: stream.pipe.bind(stream), unpipe: stream.unpipe.bind(stream), resume: stream.resume.bind(stream),
    })
}
const settle = async (uid: string) => {
    for (let i = 0; i < 600; i++) {
        const r = (await call("imports", "get_index", WRITER_USER, [uid])).body.rows[0]
        if (["succeeded", "failed", "canceled"].includes(r.status)) { return r }
        await new Promise(res => setTimeout(res, 50))
    }
    throw new Error(`import did not finish: ${uid}`)
}
const ingest = async (plan: unknown, csv?: string) => {
    const res = await postImport(WRITER_USER, plan, csv)
    if (res.status !== 202) { return { accepted: { status: res.status, reason: res.body?.reason ?? null } } }
    const done = await settle(res.body.rows[0].import_id)
    return { status: done.status, row_count: done.row_count, error: done.error, source_name: done.source_name }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows

// ------------------------------------------------------------------ sample admin-0 (has every scenario column; built with DuckDB)

const admin0 = ScenarioOf("global.ne.admin0")!
const GEN = mkdtempSync(path.join(tmpdir(), "kazamap-golden-global-fixtures-"))
const square = (x: number, y: number) => `POLYGON((${x} ${y}, ${x + 1} ${y}, ${x + 1} ${y + 1}, ${x} ${y + 1}, ${x} ${y}))`
// [ISO_A2_EH, NAME, lower-left longitude and latitude]. -99 means no code (Somaliland in Natural Earth, etc.)
// France is 2 rows, the mainland and Clipperton Island (same as Natural Earth; ST_Union when joined)
const COUNTRIES: [string, string, number, number][] = [
    ["JP", "Japan", 139, 35], ["FR", "France", 2, 48], ["FR", "Clipperton I.", -110, 10], ["KR", "South Korea", 127, 37], ["-99", "Somaliland", 45, 9],
]
const { instance: genInstance, connection: duck } = await OpenIngestDuckDB()
const admin0Zip = async () => {
    const dir = path.join(GEN, "admin0")
    mkdirSync(dir)
    const stem = "ne_10m_admin_0_countries"
    const value = (source: string, type: string, c: [string, string, number, number]) =>
        source === "ISO_A2_EH" ? `'${c[0]}'` : source === "NAME" ? `'${c[1]}'` : type === "text" ? `'${source.toLowerCase()}'` : "1"
    const selects = COUNTRIES.map(c =>
        `SELECT ${admin0.plan.columns.map(col => `${value(col.source, col.type, c)} AS ${col.source}`).join(", ")}, ST_GeomFromText('${square(c[2], c[3])}') AS geom`)
    await duck.run(`COPY (${selects.join(" UNION ALL ")}) TO '${path.join(dir, `${stem}.shp`)}'
        WITH (FORMAT GDAL, DRIVER 'ESRI Shapefile', SRS 'EPSG:4326', LAYER_CREATION_OPTIONS 'ENCODING=UTF-8')`)
    const files = Object.fromEntries(readdirSync(dir).sort().map(f => [f, new Uint8Array(readFileSync(path.join(dir, f)))]))
    // README and VERSION are included, as in the real zip
    return Buffer.from(zipSync({ ...files, [`${stem}.VERSION.txt`]: new TextEncoder().encode("5.1.1"), [`${stem}.README.html`]: new TextEncoder().encode("<html/>") }))
}
const zip = await admin0Zip()
// geoBoundaries ADM1 (2 features each for Kenya and Japan). GeoJSON, Shapefile and metadata are included, as in the real zip.
const gbZip = (iso3: string) => {
    const feature = (name: string, iso: string, x: number) => ({
        type: "Feature",
        properties: { shapeName: name, shapeISO: iso, shapeID: `${iso3}-ADM1-1B${x}`, shapeGroup: iso3, shapeType: "ADM1" },
        geometry: { type: "Polygon", coordinates: [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]] },
    })
    const names = iso3 === "KEN" ? [["Nairobi", "KE-30"], ["Mombasa", "KE-28"]] : [["Tōkyō", "JP-13"], ["Hokkaidō", "JP-01"]]
    const geojson = { type: "FeatureCollection", features: names.map(([n, i], k) => feature(n, i, k * 2)) }
    const stem = `geoBoundaries-${iso3}-ADM1`
    return Buffer.from(zipSync({
        [`${stem}.geojson`]: new TextEncoder().encode(JSON.stringify(geojson)),
        [`${stem}_simplified.geojson`]: new TextEncoder().encode(JSON.stringify(geojson)),
        [`${stem}-metaData.json`]: new TextEncoder().encode("{}"),
        "CITATION-AND-USE-geoBoundaries.txt": new TextEncoder().encode("geoBoundaries"),
    }))
}
const gbZips: Record<string, Buffer> = { KEN: gbZip("KEN"), JPN: gbZip("JPN") }
// COD-AB Kenya (2 features, admin0 and admin1; columns named as in the real .dbf; built with DuckDB)
const codZip = async () => {
    const dir = path.join(GEN, "codab")
    mkdirSync(dir)
    const lang = "'en' AS lang, '' AS lang1, '' AS lang2, '' AS lang3, DATE '2019-10-31' AS valid_on, 'v01' AS version"
    const names = (level: number, name: string, pcode: string) => `'${name}' AS adm${level}_name, '' AS adm${level}_name1, '' AS adm${level}_name2, '' AS adm${level}_name3, '${pcode}' AS adm${level}_pcode`
    const layers: Record<string, string> = {
        ken_admin0: `SELECT ${names(0, "Kenya", "KE")}, ${lang}, ST_GeomFromText('${square(36, 0)}') AS geom`,
        ken_admin1: [["Baringo", "KE030", 36], ["Murang'a", "KE021", 37]].map(([n, c, x]) =>
            `SELECT ${names(1, String(n).replace("'", "''"), String(c))}, ${names(0, "Kenya", "KE")}, ${lang}, ST_GeomFromText('${square(Number(x), 0)}') AS geom`).join(" UNION ALL "),
    }
    for (const [stem, sql] of Object.entries(layers)) {
        await duck.run(`COPY (${sql}) TO '${path.join(dir, `${stem}.shp`)}' WITH (FORMAT GDAL, DRIVER 'ESRI Shapefile', SRS 'EPSG:4326', LAYER_CREATION_OPTIONS 'ENCODING=UTF-8')`)
    }
    return Buffer.from(zipSync(Object.fromEntries(readdirSync(dir).sort().map(f => [f, new Uint8Array(readFileSync(path.join(dir, f)))]))))
}
const codKen = await codZip()
duck.closeSync()
genInstance.closeSync()

// Building footprints: Microsoft is gzipped GeoJSON with one feature per line (-1 for height and confidence means no value); Google is gzipped CSV without a header
const msTile = (x: number, rows: [number, number][]) => gzipSync(rows.map(([height, confidence], i) => JSON.stringify({
    type: "Feature", properties: { height, confidence },
    geometry: { type: "Polygon", coordinates: [[[x + i, 0], [x + i + 0.5, 0], [x + i + 0.5, 0.5], [x + i, 0.5], [x + i, 0]]] },
})).join("\n") + "\n")
const msTiles: Record<string, Buffer> = { "131221223": msTile(141, [[-1, -1], [6.5, 0.9]]), "133002112": msTile(139, [[12, -1]]) }
const googleTile = gzipSync([
    `-1.2,36.8,24.89,0.7192,"POLYGON((36.8 -1.2, 36.81 -1.2, 36.81 -1.19, 36.8 -1.2))",6GCRPR6C+24`,
    `-1.3,36.9,15.47,0.6500,"POLYGON((36.9 -1.3, 36.91 -1.3, 36.91 -1.29, 36.9 -1.3))",6GCRMWW5+22`,
].join("\n") + "\n")

const fetched: string[] = []
const ADMIN0_URL = "https://naciscdn.org/naturalearth/10m/cultural/ne_10m_admin_0_countries.zip"
const GB_RAW = "https://github.com/wmgeolab/geoBoundaries/raw/9469f09/releaseData/gbOpen"
const COD_S3 = "https://s3.us-east-1.amazonaws.com/hdx-production-filestore/resources"
const GB_MEDIA = "https://media.githubusercontent.com/media/wmgeolab/geoBoundaries/9469f09592ced973a3448cf66b6100b741b64c0d/releaseData/gbOpen"
SetFetchTransport(async (input: URL) => {
    const url = String(input)
    fetched.push(url)
    if (url === ADMIN0_URL) { return new Response(new Uint8Array(zip), { headers: { "content-length": String(zip.length) } }) }
    // GitHub LFS: github.com raw -> media.githubusercontent.com (Japan goes to a host that is not allowed)
    const gb = /\/gbOpen\/([A-Z]{3})\/ADM1\/geoBoundaries-[A-Z]{3}-ADM1-all\.zip$/.exec(url)
    if (gb && url.startsWith(GB_RAW)) {
        const location = gb[1] === "JPN" ? "https://evil.example.com/jpn.zip" : `${GB_MEDIA}/${gb[1]}/ADM1/geoBoundaries-${gb[1]}-ADM1-all.zip`
        return new Response(null, { status: 302, headers: { location } })
    }
    if (gb && url.startsWith(GB_MEDIA)) { return new Response(new Uint8Array(gbZips[gb[1]])) }
    // HDX distribution URL -> signed S3 (path style)
    const cod = /^https:\/\/data\.humdata\.org\/dataset\/cod-ab-ken\/resource\/([0-9a-f-]{36})\/download\/ken_admin_boundaries\.shp\.zip$/.exec(url)
    if (cod) { return new Response(null, { status: 302, headers: { location: `${COD_S3}/${cod[1]}/ken_admin_boundaries.shp.zip?Signature=x` } }) }
    if (url.startsWith(`${COD_S3}/`)) { return new Response(new Uint8Array(codKen)) }
    const ms = /^https:\/\/minedbuildings\.z5\.web\.core\.windows\.net\/global-buildings\/[0-9-]+\/global-buildings\.geojsonl\/RegionName=Japan\/quadkey=(\d+)\/part-\d{5}-[0-9a-f-]+\.c000\.csv\.gz$/.exec(url)
    if (ms && msTiles[ms[1]]) { return new Response(new Uint8Array(msTiles[ms[1]])) }
    if (url === "https://storage.googleapis.com/open-buildings-data/v3/polygons_s2_level_6_gzip_no_header/182f_buildings.csv.gz") { return new Response(new Uint8Array(googleTile)) }
    return new Response("not found", { status: 404 })
})

const result: Record<string, unknown> = {}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await GetIngestQueue().obliterate({ force: true })
    await StartIngest()

    // ---- 1. registration ----
    const globalIds = () => ScenarioEntries().filter(e => e.region === "global").map(e => e.scenario.id)
    const afterRegions = () => {
        const entries = ScenarioEntries()
        const firstGlobal = entries.findIndex(e => e.region === "global")
        return firstGlobal >= 0 && entries.slice(firstGlobal).every(e => e.region === "global")
    }
    const all = { ids: globalIds(), afterRegions: afterRegions() }
    UseActiveRegions(() => [])
    const stopped = { ids: globalIds(), groups: ScenarioGroups().map(g => g.id), anyRegion: ScenarioEntries().some(e => e.region !== "global") }
    UseActiveRegions(() => null)
    const manifest = (id: string, scenarios: unknown[]) => ({
        manifest: { id, apiVersion: 1, version: "0.0.1", name: { en_US: id }, license: "Apache-2.0" },
        pack: { scenarioGroups: [{ id: `${id}.g`, label: { en_US: "g" } }], scenarios },
    })
    const rowsScenario = (id: string, extra: Record<string, unknown> = {}, scope: Record<string, unknown> = {}) => ({
        id: `${id}.p`, group: `${id}.g`, title: { en_US: "p" }, publisher: { en_US: "p" }, version: "1", licenseClass: "public_domain", license: "PD",
        attribution: "a", homepage: "https://example.com/",
        acquire: {
            hosts: ["example.com"],
            scopes: [{ id: "country", label: { en_US: "c" }, values: [{ value: "JP", label: { en_US: "Japan" } }], rows: { column: "ISO_A2" }, ...scope }],
            files: [{ url: "https://example.com/a.zip", entry: "a.shp" }],
            approxBytes: 1,
        },
        plan: { format: "shapefile", columns: [], geometry: { type: "none" }, defaultTable: "t", fileImportable: true },
        ...extra,
    })
    const failures = (modules: { manifest: unknown, pack: unknown, dir?: string }[]) => LoadPacks(modules as never).failures
    result["01 registration"] = {
        "world-wide layers (all regions of the build)": all,
        "still listed with all regions stopped": stopped,
        "global is not in the pack list (Packs)": !Packs().some(p => p.manifest.id === "global"),
        "world-wide layer definitions pass the check": failures([GLOBAL_MODULE]),
        "global cannot be used as a pack id": failures([manifest("global", [])]),
        "scenario that filters rows with a rows scope passes": failures([manifest("zz", [rowsScenario("zz")])]),
        "rows scope used for each": failures([manifest("zz", [rowsScenario("zz", {}, {})].map(p => ({ ...p, acquire: { ...p.acquire, files: [{ url: "https://example.com/{country}.zip", entry: "a.shp", each: "country" }] } })))]),
        "shape of the rows column name": failures([manifest("zz", [rowsScenario("zz", {}, { rows: { column: "a\"; DROP" } })])]),
        "rows and list cannot be used together": failures([manifest("zz", [rowsScenario("zz", {}, { list: { reference: "x", value: "v", label: ["l"] } })])]),
        "boundary policy (boundaryPolicy)": failures([manifest("zz", [rowsScenario("zz", { boundaryPolicy: { en_US: "de facto" } })])]),
        // Items the user decides (only those written in the plan, no duplicates, members of SCENARIO_ASK_KEYS)
        "ask: items written in the plan pass": failures([manifest("zz", [rowsScenario("zz", { ask: ["columns", "geometry"] })])]),
        "ask: items not in the plan are invalid": failures([manifest("zz", [rowsScenario("zz", { ask: ["encoding"] })])]),
        "ask: duplicates are invalid": failures([manifest("zz", [rowsScenario("zz", { ask: ["columns", "columns"] })])]),
        "ask: format cannot be asked": failures([manifest("zz", [rowsScenario("zz", { ask: ["format"] })])]),
    }

    // ---- 2. scenario ----
    const validate = (p: unknown) => {
        const r = ParseImportPlan(p)
        return r.ok ? { ok: true } : { ok: false, issues: r.issues.map(i => ({ path: i.path, reason: i.reason ?? i.code })) }
    }
    const plan = (countries: string[], table = "ne_countries") =>
        BuildScenarioPlan(admin0, { source: { type: "scenario", scopes: countries.length ? { country: countries } : {} }, schema: "golden_w", table, replace: false })
    result["02 scenarios"] = {
        "list": ScenarioEntries().filter(e => e.region === "global").map(({ scenario: p }) => ({
            id: p.id, group: p.group, version: p.version, licenseClass: p.licenseClass, attribution: p.attribution, boundaryPolicy: p.boundaryPolicy,
            urls: p.acquire?.files.map(f => f.url) ?? null, hosts: p.acquire?.hosts ?? null, rows: p.acquire?.scopes!.map(s => s.rows) ?? null, countries: p.acquire?.scopes![0].values!.length ?? null,
            defaultTable: p.plan?.defaultTable ?? null, columns: p.plan?.columns?.map(c => `${c.source}→${c.name}:${c.type}`) ?? null,
        })),
        "admin-0 Plan (Japan, France)": plan(["JP", "FR"]),
        "Plan validation": ["global.ne.admin0", "global.ne.admin1", "global.ne.places"].map(id => validate(BuildScenarioPlan(ScenarioOf(id)!, { source: { type: "scenario", scopes: { country: ["JP"] } }, schema: "golden_w", table: "t", replace: false }))),
        "URLs to fetch (the same single file whichever country is chosen)": [ScenarioDownloads(admin0 as any, {}), ScenarioDownloads(admin0 as any, { country: ["JP", "FR"] })],
        "row conditions": {
            "none chosen": ScenarioRowFilters(admin0, {}),
            "Japan, France": ScenarioRowFilters(admin0, { country: ["JP", "FR"] }),
        },
        "scope check": {
            "unknown code": ScenarioScopeIssues(admin0, { country: ["ZZ", "JP"] }),
            "entries without a code (-99) cannot be chosen": ScenarioScopeIssues(admin0, { country: ["-99"] }),
            "with SQL": ScenarioScopeIssues(admin0, { country: ["JP') OR 1=1 --"] }),
            "overlap": ScenarioScopeIssues(admin0, { country: ["JP", "JP"] }),
        },
        "validation: unknown code": validate(plan(["ZZ"])),
        "GET /scenarios?region=global": await call("scenarios", "get_index", WRITER_USER, [], {}, {}, { region: "global" })
            .then(r => ({ status: r.status, groups: r.body.rows[0].groups.map((g: any) => g.id), scenarios: r.body.rows[0].scenarios.map((p: any) => `${p.region}:${p.id}`) })),
    }

    // ---- 3. auto fetch (row filter) ----
    const scoped = await ingest(plan(["JP", "FR"]))
    const scopedRows = await rows(`SELECT iso_a2, name, pop_est, ST_GeometryType(geom) AS type, ST_SRID(geom) AS srid FROM golden_w.ne_countries ORDER BY iso_a2`)
    const whole = await ingest(plan([], "ne_countries_all"))
    result["03 auto fetch"] = {
        "Japan, France": scoped,
        "Japan, France rows": scopedRows,
        "world-wide (no scope chosen)": whole,
        "world-wide rows": await rows(`SELECT iso_a2, name FROM golden_w.ne_countries_all ORDER BY iso_a2`),
        "indexes": await rows(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'golden_w' AND indexdef NOT LIKE '%gist%' ORDER BY indexname`).then(r => r.map(x => x.indexdef.replace(/INDEX \S+/, "INDEX <name>"))),
        "fetched URLs": fetched.splice(0),
        "unknown code is rejected at intake": await ingest(plan(["ZZ"], "ne_bad")),
    }

    // ---- 4. country code keys ----
    const values = ["JP", "jp", " JPN ", "392", "36", "036.0", "4", "UK", "EL", "XK", "XKX", "gb", "GBR", "826", "ZZ", "ZZZ", "999", "-99", "Japan", "日本", "", null, "ıt", "JP1", "１"]
    const pg = (await rows(`SELECT ${ApplySqlTemplate(Iso3166KeySql, "v")} AS k FROM unnest($1::text[]) WITH ORDINALITY AS u(v, i) ORDER BY i`, [values])).map(r => r.k)
    const col = (name: string, vals: (string | null)[]) => ISO3166_CODE_KEY.looksLike(name, vals)
    const csv = ["code,name", "JP,01 alpha-2", "JPN,02 alpha-3", "392,03 numeric", "fr,04 lowercase (mainland and Clipperton Island)", "250,05 numeric code for France", "KR,06 country not in the reference data", "ZZ,07 cannot be a key", ",08 empty"].join("\n") + "\n"
    const joinPlan = (table: string) => ({
        version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "data.csv" },
        target: { schema: "golden_w", table },
        columns: [{ source: "code", name: "code", type: "text" }, { source: "name", name: "name", type: "text" }],
        geometry: { type: "code_join", source: "code", code: "global.iso3166_1" },
    })
    const joined = await ingest(joinPlan("stats"), csv)
    result["04 country codes"] = {
        "JS and PG": values.map((v, i) => ({ value: v, js: NormalizeIso3166(v), pg: pg[i], same: NormalizeIso3166(v) === pg[i] })),
        "column guess": {
            "iso_a2": col("iso_a2", ["JP", "FR", "US"]),
            "country_code (alpha-3)": col("country_code", ["JPN", "FRA", "USA"]),
            "Country Code (numeric)": col("Country Code", ["392", "250", "840"]),
            "alpha-3 sequence without a column name": col("c", ["JPN", "FRA", "USA"]),
            "alpha-2 without a column name (may be a state abbreviation)": col("c", ["CA", "NY", "TX"]),
            "numbers without a column name (may be population)": col("c", ["392", "250", "840"]),
            "country (country name)": col("country", ["Japan", "France"]),
            "currency (no column name)": col("c", ["USD", "EUR", "JPY"]),
        },
        "geometry guess": GuessGeometry([{ name: "name", duckType: "VARCHAR", values: ["a"] }, { name: "iso3", duckType: "VARCHAR", values: ["JPN", "FRA"] }]),
        "code_join import": joined,
        "code_join rows": await rows(`SELECT code, name, ST_GeometryType(geom) AS type, ST_SRID(geom) AS srid, ST_NumGeometries(geom) AS parts FROM golden_w.stats ORDER BY name`),
        "POST /imports/match": await call("imports", "post_match", WRITER_USER, [], {}, { kind: "global.iso3166_1", values: ["JP", "JPN", "KR", "ZZ", "fr"] })
            .then(r => r.status === 200 ? r.body.rows[0] : { status: r.status, reason: r.body?.reason }),
    }

    // ---- 5. geoBoundaries ----
    const gb1 = ScenarioOf("global.gb.adm1")!
    const gbPlan = (countries: string[], table: string) =>
        BuildScenarioPlan(gb1, { source: { type: "scenario", scopes: { country: countries } }, schema: "golden_w", table, replace: false })
    const licensesOf = (countries: string[]) => ScenarioLicenses(gb1, { country: countries }).map(l => ({ ...l.license, values: l.values.map(v => v.value) }))
    const classesOf = (countries: string[]) => ScenarioLicenses(gb1, { country: countries }).map(l => l.license.licenseClass)
    const gbImport = await ingest(gbPlan(["KEN"], "gb_adm1"))
    result["05 geoBoundaries"] = {
        "number of countries per level": ScenarioEntries().filter(e => e.scenario.id.startsWith("global.gb.")).map(e => `${e.scenario.id}:${e.scenario.acquire!.scopes![0].values!.length}`),
        "license class per value": Object.entries(
            ScenarioEntries().filter(e => e.scenario.id.startsWith("global.gb.")).flatMap(e => e.scenario.acquire!.scopes![0].values!.map(v => v.license!.licenseClass))
                .reduce((m, c) => ({ ...m, [c]: (m[c] ?? 0) + 1 }), {} as Record<string, number>),
        ).sort(),
        "URLs to fetch": ScenarioDownloads(gb1 as any, { country: ["KEN", "JPN"] }),
        "effective licenses (Kenya, Japan, Nigeria)": licensesOf(["KEN", "JPN", "NGA"]),
        "strictest class": {
            "Kenya": StrictestLicenseClass(classesOf(["KEN"])),
            "Kenya, Japan": StrictestLicenseClass(classesOf(["KEN", "JPN"])),
        },
        "needs confirmation (Japan is ODbL)": { "Kenya": classesOf(["KEN"]).some(c => LICENSE_CONFIRM_CLASSES.includes(c)), "Japan": classesOf(["JPN"]).some(c => LICENSE_CONFIRM_CLASSES.includes(c)) },
        "size of the chosen part": ScenarioScopeBytes(gb1, { country: ["KEN", "JPN"] }),
        "intake rejects a request with no scope chosen": await ingest(gbPlan([], "gb_none")),
        "Kenya (follows the LFS redirect, GeoJSON inside a zip)": gbImport,
        "Kenya rows": await rows(`SELECT country_iso3, level, name, iso_code, ST_GeometryType(geom) AS type, ST_SRID(geom) AS srid FROM golden_w.gb_adm1 ORDER BY name`),
        "Kenya attribution": await rows(`SELECT properties->'source' AS s FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_w' AND table_name = 'gb_adm1'`)
            .then(r => r[0] ? { ...r[0].s, imported_at: !!r[0].s.imported_at } : null),
        "Japan (redirect to a host that is not allowed)": await ingest(gbPlan(["JPN"], "gb_adm1_jp")).then(r => ({ ...r, error: (r as any).error?.reason ?? null })),
        "fetched URLs": fetched.splice(0),
        "shape of the license url": failures([manifest("zz", [{
            ...rowsScenario("zz"),
            acquire: { ...rowsScenario("zz").acquire, scopes: [{ id: "country", label: { en_US: "c" }, values: [{ value: "JP", label: { en_US: "J" }, license: { licenseClass: "open", license: "x", attribution: "a", url: "javascript:alert(1)" } }], rows: { column: "ISO_A2" } }] },
        }])]),
        "shape of the license class": failures([manifest("zz", [{
            ...rowsScenario("zz"),
            acquire: { ...rowsScenario("zz").acquire, scopes: [{ id: "country", label: { en_US: "c" }, values: [{ value: "JP", label: { en_US: "J" }, license: { licenseClass: "free", license: "x", attribution: "a" } }], rows: { column: "ISO_A2" } }] },
        }])]),
    }

    // ---- 6. COD-AB (URL parts per value) and GADM ----
    const cod1 = ScenarioOf("global.cod.adm1")!
    const codPlan = (countries: string[], table: string) =>
        BuildScenarioPlan(cod1, { source: { type: "scenario", scopes: { country: countries } }, schema: "golden_w", table, replace: false })
    const partsScenario = (values: Record<string, unknown>[], url: string, scope: Record<string, unknown> = {}) => {
        const p = rowsScenario("zz")
        return {
            ...p,
            acquire: { ...p.acquire, scopes: [{ id: "country", label: { en_US: "c" }, values, ...scope }], files: [{ url, entry: "{country.iso}.shp", each: "country" }] },
        }
    }
    const v = (value: string, parts?: Record<string, string>) => ({ value, label: { en_US: value }, ...(parts ? { parts } : {}) })
    const codImport = await ingest(codPlan(["KEN"], "cod_adm1"))
    result["06 COD-AB"] = {
        "number of countries per level": ScenarioEntries().filter(e => e.scenario.id.startsWith("global.cod.")).map(e => `${e.scenario.id}:${e.scenario.acquire!.scopes![0].values!.length}`),
        "license class per value": Object.entries(
            cod1.acquire!.scopes![0].values!.map(x => x.license!.licenseClass).reduce((m, c) => ({ ...m, [c]: (m[c] ?? 0) + 1 }), {} as Record<string, number>),
        ).sort(),
        "URLs to fetch (Kenya, Angola)": ScenarioDownloads(cod1 as any, { country: ["KEN", "AGO"] }),
        "effective licenses (Kenya, Angola = from GADM)": ScenarioLicenses(cod1, { country: ["KEN", "AGO"] }).map(l => ({ licenseClass: l.license.licenseClass, license: l.license.license, values: l.values.map(x => x.value) })),
        "part check": {
            "parts held by every value pass": failures([manifest("zz", [partsScenario([v("JP", { iso: "jp" }), v("FR", { iso: "fr" })], "https://example.com/{country.iso}/{country}.zip")])]),
            "some values lack it": failures([manifest("zz", [partsScenario([v("JP", { iso: "jp" }), v("FR")], "https://example.com/{country.iso}.zip")])]),
            "/ in a part value": failures([manifest("zz", [partsScenario([v("JP", { iso: "../x" })], "https://example.com/{country.iso}.zip")])]),
            "shape of a part name": failures([manifest("zz", [partsScenario([v("JP", { "a.b": "jp" })], "https://example.com/{country.a.b}.zip")])]),
            "parts of a scope that is not each": failures([manifest("zz", [partsScenario([v("JP", { iso: "jp" })], "https://example.com/{other.iso}.zip")])]),
            "parts of a scope without a fixed list (pattern)": failures([manifest("zz", [partsScenario([], "https://example.com/{country.iso}.zip", { values: undefined, pattern: "^[A-Z]{2}$" })])]),
        },
        "Kenya (HDX -> S3 redirect, admin1 inside a zip)": codImport,
        "Kenya rows": await rows(`SELECT pcode, name, parent_pcode, lang, valid_on::text, version, ST_GeometryType(geom) AS type, ST_SRID(geom) AS srid FROM golden_w.cod_adm1 ORDER BY pcode`),
        "fetched URLs": fetched.splice(0),
        "GADM (guidance only)": (({ id, licenseClass, acquire, plan, guide }) => ({ id, licenseClass, acquire: acquire ?? null, plan: plan ?? null, guide: guide?.url }))(ScenarioEntries().find(e => e.scenario.id === "global.gadm.boundaries")!.scenario),
    }

    // ---- 7. WorldPop (raster scenario) ----
    const wp = RasterScenarioOf("global.worldpop.pop100m")!
    const wp1km = RasterScenarioOf("global.worldpop.pop1km")!
    const rasterScenario = (extra: Record<string, unknown> = {}, acquire: Record<string, unknown> = {}) => {
        const { plan: _plan, ...p } = rowsScenario("zz")
        return {
            ...p,
            raster: { format: "geotiff", fileImportable: true },
            acquire: {
                hosts: ["example.com"],
                scopes: [
                    { id: "country", label: { en_US: "c" }, values: [v("JP"), v("FR")], required: true, max: 1 },
                    { id: "year", label: { en_US: "y" }, values: [v("2020"), v("2021")], required: true, max: 1 },
                ],
                files: [{ url: "https://example.com/{year}/{country}.tif", entry: "{country}.tif", each: "country" }],
                approxBytes: 1,
                ...acquire,
            },
            ...extra,
        }
    }
    const scenarioPlan = async (id: string, data: unknown) => {
        const r = await call("scenarios", "post_index", WRITER_USER, [id, "plan"], {}, data)
        return r.status === 200 ? r.body : { status: r.status, reason: r.body?.reason ?? null }
    }
    result["07 WorldPop"] = {
        "list": [wp, wp1km].map(p => ({
            id: p.id, version: p.version, licenseClass: p.licenseClass, attribution: p.attribution, raster: p.raster, urls: p.acquire!.files.map(f => f.url),
            scopes: p.acquire!.scopes!.map(s => `${s.id}:${s.values!.length}:${s.required}:${s.max}`), plan: (p as any).plan ?? null,
        })),
        "URLs to fetch (Kenya 2026, Kosovo 2020, world 2030)": [
            ScenarioDownloads(wp as any, { country: ["KEN"], year: ["2026"] }), ScenarioDownloads(wp as any, { country: ["XKX"], year: ["2020"] }), ScenarioDownloads(wp1km as any, { year: ["2030"] }),
        ],
        "size of the chosen part (year not counted)": ScenarioScopeBytes(wp, { country: ["KEN"], year: ["2026"] }),
        "Plan validation": {
            "Kenya 2026": validate(BuildScenarioRasterPlan(wp, { source: { type: "scenario", scopes: { country: ["KEN"], year: ["2026"] } }, name: "x" })),
            "rejected: two countries": validate(BuildScenarioRasterPlan(wp, { source: { type: "scenario", scopes: { country: ["KEN", "AGO"], year: ["2026"] } }, name: "x" })),
            "rejected: no year": validate(BuildScenarioRasterPlan(wp, { source: { type: "scenario", scopes: { country: ["KEN"] } }, name: "x" })),
            "rejected: raster scenario for a table Plan": validate({ ...plan(["JP"]), scenario: { id: wp.id, version: wp.version } }),
            "pass a file (fileImportable)": validate(BuildScenarioRasterPlan(wp, { source: { type: "upload", filename: "ken_pop_2026_CN_100m_R2025A_v1.tif" }, name: "x" })),
        },
        "POST /scenarios/:id/plan": {
            "name omitted (title and chosen values)": await scenarioPlan(wp.id, { source: { type: "scenario", scopes: { country: ["KEN"], year: ["2026"] } } }),
            "name given": await scenarioPlan(wp1km.id, { source: { type: "scenario", scopes: { year: ["2030"] } }, name: "World population" }),
            "rejected: no year": await scenarioPlan(wp1km.id, { source: { type: "scenario", scopes: {} } }),
        },
        "registration check": {
            "country and year (year is not each, exactly one) pass": failures([manifest("zz", [rasterScenario()])]),
            "together with plan": failures([manifest("zz", [rasterScenario({ plan: rowsScenario("zz").plan })])]),
            "two files": failures([manifest("zz", [rasterScenario({}, { files: [{ url: "https://example.com/a.tif", entry: "a.tif" }, { url: "https://example.com/b.tif", entry: "b.tif" }] })])]),
            "each scopes are not limited to one": failures([manifest("zz", [rasterScenario({}, {
                scopes: [{ id: "country", label: { en_US: "c" }, values: [v("JP")], required: true }, { id: "year", label: { en_US: "y" }, values: [v("2020")], required: true, max: 1 }],
            })])]),
            "scope that is not each is not always exactly one": failures([manifest("zz", [rasterScenario({}, {
                scopes: [{ id: "country", label: { en_US: "c" }, values: [v("JP")], required: true, max: 1 }, { id: "year", label: { en_US: "y" }, values: [v("2020")], max: 1 }],
            })])]),
            "a table scenario can also have exactly one scope that is not each": failures([manifest("zz", [partsScenario([v("JP", { iso: "jp" })], "https://example.com/{year}/{country.iso}.zip")].map(p => ({
                ...p, acquire: { ...p.acquire, scopes: [...p.acquire.scopes, { id: "year", label: { en_US: "y" }, values: [v("2020")], required: true, max: 1 }] },
            })))]),
        },
    }

    // ---- 8. building footprints (tile range is a bbox per value) ----
    const ms = ScenarioOf("global.microsoft.buildings")!
    const google = ScenarioOf("global.google.buildings")!
    const tiles = (p: typeof ms) => p.acquire!.scopes![0].values!
    const pick = (p: typeof ms, values: string[]) => tiles(p).filter(x => values.includes(x.value))
    const buildingsPlan = (p: typeof ms, values: string[], table: string) =>
        BuildScenarioPlan(p, { source: { type: "scenario", scopes: { tile: values } }, schema: "golden_w", table, replace: false })
    // A quadkey that lies in 2 or more regions on a border (values are split as "quadkey.number")
    const shared = tiles(ms).filter(x => x.value.endsWith(".1")).slice(0, 1).map(x => x.value.replace(/\.1$/, ""))
    const msImport = await ingest(buildingsPlan(ms, ["131221223.0", "133002112.0"], "ms_buildings"))
    const googleImport = await ingest(BuildScenarioPlan(google, { source: { type: "scenario", scopes: { tile: ["182f"], license: ["cc_by_4_0"] } }, schema: "golden_w", table: "google_buildings", replace: false }))
    const bboxScenario = (bbox: unknown) => ({
        ...rowsScenario("zz"),
        acquire: { ...rowsScenario("zz").acquire, scopes: [{ id: "tile", label: { en_US: "t" }, values: [{ value: "a", label: { en_US: "a" }, bbox }] }],
            files: [{ url: "https://example.com/{tile}.zip", entry: "a.shp", each: "tile" }] },
    })
    result["08 building footprints"] = {
        "list": [ms, google].map(p => ({
            id: p.id, group: p.group, version: p.version, licenseClass: p.licenseClass, license: p.license, attribution: p.attribution, hosts: p.acquire!.hosts,
            urls: p.acquire!.files.map(f => f.url), tiles: tiles(p).length, everyHasBBox: tiles(p).every(x => !!x.bbox), max: p.acquire!.scopes![0].max ?? null,
            scopes: p.acquire!.scopes!.map(s => ({ id: s.id, list: s.list ?? null, required: !!s.required, max: s.max ?? null, values: s.list ? null : s.values })),
            plan: p.plan,
        })),
        "tiles (2 for Japan, 1 for Google)": [...pick(ms, ["131221223.0", "133002112.0"]), ...pick(google, ["182f"])],
        "quadkey values at the border": pick(ms, shared.flatMap(q => [`${q}.0`, `${q}.1`])).map(x => ({ value: x.value, label: x.label, parts: x.parts })),
        "URLs to fetch": [ScenarioDownloads(ms as any, { tile: ["131221223.0", "133002112.0"] }), ScenarioDownloads(google as any, { tile: ["182f"], license: ["cc_by_4_0"] })],
        "scope check": {
            "unknown tile": ScenarioScopeIssues(ms, { tile: ["999999999.0"] }),
            "21 tiles (no upper limit on the count)": ScenarioScopeIssues(google, { tile: tiles(google).slice(0, 21).map(x => x.value), license: ["cc_by_4_0"] }),
            "Google with no license chosen": ScenarioScopeIssues(google, { tile: ["182f"] }),
            "Google with two licenses chosen": ScenarioScopeIssues(google, { tile: ["182f"], license: ["cc_by_4_0", "odbl_1_0"] }),
        },
        "size of the chosen part": ScenarioScopeBytes(ms, { tile: ["131221223.0", "133002112.0"] }),
        "Google effective licenses (chosen at import)": {
            "CC BY 4.0": ScenarioLicenses(google, { tile: ["182f"], license: ["cc_by_4_0"] }).map(l => ({ ...l.license, values: l.values })),
            "ODbL 1.0 (inheritance needs confirmation)": (l => ({ licenses: l.map(x => ({ ...x.license, values: x.values })), strictest: StrictestLicenseClass(l.map(x => x.license.licenseClass)), confirm: l.some(x => LICENSE_CONFIRM_CLASSES.includes(x.license.licenseClass)) }))(ScenarioLicenses(google, { tile: ["182f"], license: ["odbl_1_0"] })),
        },
        "bbox check of values": {
            "box that crosses the antimeridian (west > east) passes": failures([manifest("zz", [bboxScenario([179, -17, -179, -16])])]),
            "longitude over 180": failures([manifest("zz", [bboxScenario([200, 0, 201, 1])])]),
            "north and south reversed": failures([manifest("zz", [bboxScenario([0, 1, 1, 0])])]),
        },
        "Microsoft (2 tiles, gzip GeoJSONL)": msImport,
        "Microsoft rows": await rows(`SELECT height, confidence, ST_AsText(geom) AS geom, ST_SRID(geom) AS srid FROM golden_w.ms_buildings ORDER BY ST_XMin(geom)`),
        "Google (gzip CSV without a header)": googleImport,
        "Google rows": await rows(`SELECT area_in_meters, confidence, full_plus_code, ST_GeometryType(geom) AS type, ST_SRID(geom) AS srid FROM golden_w.google_buildings ORDER BY full_plus_code`),
        "fetched URLs": fetched.splice(0),
        "attribution of the imported table (Google)": await rows(`SELECT properties->'source'->>'attribution' AS attribution, properties->'source'->>'license_class' AS license_class, properties->'source'->'licenses' AS licenses
            FROM ${SYSTEM_SCHEMA}.tables_info WHERE properties->'source'->>'scenario' = 'global.google.buildings'`),
    }

    // ---- 9. list of data files per range (list.data; large lists are returned from the api instead of being put in the web UI bundle) ----
    const dataDir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-scope-data-"))
    mkdirSync(path.join(dataDir, "data"))
    writeFileSync(path.join(dataDir, "data/tiles.json"), JSON.stringify([
        { value: "a", label: { en_US: "A" }, approxBytes: 10, parts: { key: "k1" }, bbox: [179, -17, -179, -16] },
        { value: "b", label: { en_US: "B" }, approxBytes: 20, parts: { key: "k2" }, bbox: [0, 0, 1, 1] },
    ]))
    writeFileSync(path.join(dataDir, "data/bad.json"), JSON.stringify([{ value: "a" }]))
    const dataScenario = (data: string, extra: Record<string, unknown> = {}, url = "https://example.com/{tile.key}.zip") => ({
        ...rowsScenario("zd"),
        acquire: { ...rowsScenario("zd").acquire, scopes: [{ id: "tile", label: { en_US: "t" }, list: { data }, required: true, ...extra }], files: [{ url, entry: "a.shp", each: "tile" }] },
    })
    const dataPack = (scenario: unknown) => ({ ...manifest("zd", [scenario]), dir: dataDir })
    const loadedData = LoadPacks([dataPack(dataScenario("data/tiles.json"))] as never)
    const dataScope = loadedData.packs[0]?.pack.scenarios?.[0].acquire?.scopes?.[0]
    UseScopeDataLoader(null)
    const unloaded = LoadPacks([dataPack(dataScenario("data/tiles.json", {}, "https://example.com/{tile.nothing}.zip"))] as never)
    UseScenarioScopeData()
    const scopeList = (id: string, scope: string) => call("scenarios", "get_index", WRITER_USER, [id, "scopes", scope]).then(r => ({ status: r.status, rows: r.body.rows ?? r.body }))
    const msList = await scopeList("global.microsoft.buildings", "tile")
    const gbList = await scopeList("global.gb.adm1", "country")
    const listed = await call("scenarios", "get_index", WRITER_USER, [], {}, {}, { region: "global" })
    result["09 scope data file list"] = {
        "summary (summary.ts) matches the list": {
            bytes: Object.entries(GLOBAL_SCOPE_DATA).every(([file, values]) => summary.GLOBAL_DATA_BYTES[file] === values().reduce((sum, v) => sum + (v.approxBytes ?? 0), 0))
                && Object.keys(summary.GLOBAL_DATA_BYTES).length === Object.keys(GLOBAL_SCOPE_DATA).length,
            ms: summary.MS_BUILDINGS_RELEASE === MS_BUILDINGS_RELEASE && summary.MS_BUILDINGS_PART_ID === MS_BUILDINGS_PART_ID,
            codab: summary.CODAB_MAX_LEVEL === CODAB_MAX_LEVEL_OF_DATA && summary.CODAB_VERSION === CODAB_VERSION_OF_DATA,
        },
        "Microsoft region names without a Japanese name (shown as the region name)": [...new Set(GLOBAL_SCOPE_DATA["data/buildings_microsoft.json"]()
            .filter(v => v.label.ja_JP === v.label.en_US).map(v => (v.parts as Record<string, string>).region))].sort(),
        "number of world-wide layers in the list": Object.fromEntries(Object.entries(GLOBAL_SCOPE_DATA).map(([file, values]) => [file, values().length])),
        "list.data scopes get values at registration (JSON in the pack directory)": { failures: loadedData.failures, values: dataScope?.values ?? null, list: dataScope?.list ?? null },
        "nothing to read (webui): passes without values and skips checks that need the list": { failures: unloaded.failures, values: unloaded.packs[0]?.pack.scenarios?.[0].acquire?.scopes?.[0].values ?? null },
        "when the list is readable, part names are checked too": failures([dataPack(dataScenario("data/tiles.json", {}, "https://example.com/{tile.nothing}.zip"))]),
        "no file": failures([dataPack(dataScenario("data/none.json"))]),
        "wrong shape": failures([dataPack(dataScenario("data/bad.json"))]),
        "both values and list.data": failures([dataPack(dataScenario("data/tiles.json", { values: [{ value: "a", label: { en_US: "A" } }] }))]),
        "file name shape (.json under data/)": [failures([dataPack(dataScenario("../tiles.json"))]), failures([dataPack(dataScenario("data/tiles.jsonl"))])],
        "cannot be used together with the region master's bbox": failures([dataPack(dataScenario("data/tiles.json", { bbox: { master: "zd.m", level: "a" } }))]),
        "how world-wide layers are read (names not in the core list)": (() => { try { ReadScenarioScopeData({ id: "global" }, "data/none.json"); return "read" } catch (e) { return (e as Error).message } })(),
        "GET /scenarios/:id/scopes/:scope (Microsoft tiles)": { status: msList.status, count: msList.rows.length, sample: msList.rows.find((v: any) => v.value === "131221223.0"), anyParts: msList.rows.some((v: any) => "parts" in v) },
        "GET /scenarios/:id/scopes/:scope (geoBoundaries ADM1 for Japan)": { status: gbList.status, count: gbList.rows.length, sample: gbList.rows.find((v: any) => v.value === "JPN") },
        "GET /scenarios does not include the values of lists": listed.body.rows[0].scenarios.filter((p: any) => p.acquire?.scopes?.some((s: any) => s.list?.data))
            .map((p: any) => `${p.id}:${p.acquire.scopes.map((s: any) => `${s.id}=${s.list?.data ?? "-"}/${s.values ? s.values.length : "none"}`).join(",")}`),
    }
} finally {
    await CloseIngestQueue().catch(() => undefined)
    await admin.query(CLEANUP_SQL).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
process.exit(0)
