// What the screenshots show: fixed users and data, put into the empty database of stack.mts on every run.
// No passwords: the users have none, and the browser gets a session made with the api's own createSession.
// Add to it what the guides' screenshots need. The data comes from the repository or is written here, except the public data the
// guides import (getting-started: Natural Earth's countries, and Tokyo's population mesh for the Japanese guide), which is downloaded
// once into .shots-cache and imported through POST /imports like a file the user dropped (the same import as on the screen)
import { existsSync, mkdirSync, openAsBlob, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { basename, join } from "node:path"
import { API_URL, ApiSnippet, PORTS, ROOT, Sql, WORK_DIR } from "./stack.mts"

export type ShotUser = "admin" | "user"

const USERS: Record<ShotUser, { email: string, displayName: string, role: "admin" | "user" }> = {
    admin: { email: "admin@kazamap.test", displayName: "Alex Admin", role: "admin" },
    user: { email: "sam@kazamap.test", displayName: "Sam Kazama", role: "user" },
}

/** A small table to have something on the data screen and the map (made-up values) */
const SAMPLE_SQL = `
CREATE SCHEMA sample;
CREATE SCHEMA opendata;
CREATE TABLE sample.weather_stations (
    id integer PRIMARY KEY,
    name text NOT NULL,
    elevation_m integer,
    opened date,
    geom geometry(Point, 4326) NOT NULL
);
INSERT INTO sample.weather_stations (id, name, elevation_m, opened, geom) VALUES
    (1, 'Harbor', 4, '1951-04-01', ST_SetSRID(ST_MakePoint(139.77, 35.62), 4326)),
    (2, 'Hillside', 412, '1968-10-15', ST_SetSRID(ST_MakePoint(139.23, 35.66), 4326)),
    (3, 'Riverside', 18, '1975-06-01', ST_SetSRID(ST_MakePoint(139.62, 35.87), 4326)),
    (4, 'Airport', 9, '1982-01-20', ST_SetSRID(ST_MakePoint(140.39, 35.77), 4326)),
    (5, 'Lakeshore', 102, '1990-07-07', ST_SetSRID(ST_MakePoint(140.12, 36.05), 4326)),
    (6, 'Summit', 1265, '2003-11-03', ST_SetSRID(ST_MakePoint(138.73, 35.36), 4326));
`

/**
 * getting-started's example, per guide language (the Japanese guide uses Japan's National Land Numerical Information):
 * the public data and the range of it, the table it becomes, the column the layer is coloured by, and the names of the layer and the map.
 * The table isn't the scenario's default name: import-public shows the form with that name, which would be marked "a table with the same
 * name exists". list.mts opens the map by its name
 */
export const POPULATION_EXAMPLES = {
    en_US: {
        group: "global.naturalearth", scenario: "global.ne.admin0", scopes: {}, table: "countries", column: "pop_est", layer: "Countries", map: "World population",
        view: { center: [10, 15], zoom: 0.9, bearing: 0, pitch: 0 },
    },
    ja_JP: {
        group: "jp.ksj", scenario: "jp.ksj.mesh1000r6", scopes: { pref: ["13"] }, table: "tokyo_population_1km", column: "ptn_2020", layer: "東京都の人口",
        map: "東京都の人口（2020 年）",
        // The main part of Tokyo (the islands are far to the south)
        view: { center: [139.45, 35.68], zoom: 8.6, bearing: 0, pitch: 0 },
    },
} as const satisfies Record<string, { group: string, scenario: string, scopes: Record<string, readonly string[]>, table: string, column: string, layer: string, map: string, view: object }>
type PopulationExample = typeof POPULATION_EXAMPLES[keyof typeof POPULATION_EXAMPLES]
/** The example of a guide language (English for the languages without their own) */
export const PopulationExampleOf = (locale: string): PopulationExample =>
    POPULATION_EXAMPLES[locale as keyof typeof POPULATION_EXAMPLES] ?? POPULATION_EXAMPLES.en_US
const SCHEMA = "public"
// Outside .shots (stack.mts empties it on every run)
const CACHE_DIR = join(WORK_DIR, "..", ".shots-cache")
const IMPORT_TIMEOUT_MS = 5 * 60_000

/** The scenario's file for the range (its URL and the entry in the zip) and the import plan for it as a dropped file, built by the api's own code */
const scenarioPlan = async (p: PopulationExample, apiEnv: Record<string, string>) => {
    const out = await ApiSnippet(`
        import { ScenarioOf } from "kazamap-shared/plugin/registry"
        import { BuildScenarioPlan, ScenarioDownloads } from "kazamap-shared/ingest/scenarios"
        const scenario = ScenarioOf(${JSON.stringify(p.scenario)}) as any
        const files = ScenarioDownloads(scenario, ${JSON.stringify(p.scopes)})
        if (files.length !== 1) { throw new Error("one file is expected: " + JSON.stringify(files)) }
        const [file] = files
        const filename = file.url.split("/").pop()
        const plan = BuildScenarioPlan(scenario, { source: { type: "upload", filename, entry: file.entry }, schema: ${JSON.stringify(SCHEMA)}, table: ${JSON.stringify(p.table)}, replace: false })
        console.log("PLAN=" + JSON.stringify({ url: file.url, plan }))
    `, apiEnv)
    const json = out.match(/PLAN=(.+)/)?.[1]
    if (!json) { throw new Error(`no plan for ${p.scenario}: ${out}`) }
    return JSON.parse(json) as { url: string, plan: { source: { filename: string } } }
}

/** The first row of the api's answer ({ result, rows }) */
const firstRow = <T,>(text: string): T | undefined => (JSON.parse(text || "{}") as { rows?: T[] }).rows?.[0]

/** Downloads the file once (later runs use .shots-cache) */
const cached = async (url: string) => {
    const file = join(CACHE_DIR, basename(new URL(url).pathname))
    if (existsSync(file)) { return file }
    console.info(`[shots] downloading ${url} (once; kept in .shots-cache)`)
    const res = await fetch(url)
    if (!res.ok) { throw new Error(`GET ${url}: ${res.status}`) }
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(file, Buffer.from(await res.arrayBuffer()))
    return file
}

/** Imports the example's public data as the admin and waits until it is done */
const importPublicData = async (sid: string, p: PopulationExample, apiEnv: Record<string, string>) => {
    const { url, plan } = await scenarioPlan(p, apiEnv)
    const body = new FormData()
    // The plan goes first (the api checks it before taking the file)
    body.append("plan", JSON.stringify(plan))
    body.append("file", await openAsBlob(await cached(url)), plan.source.filename)
    const res = await fetch(`${API_URL}/imports`, { method: "POST", headers: { cookie: `kazamap_sid=${sid}` }, body })
    const text = await res.text()
    const id = res.ok ? firstRow<{ import_id?: string }>(text)?.import_id : undefined
    if (!id) { throw new Error(`POST /imports (${p.scenario}): ${res.status} ${text}`) }
    const until = Date.now() + IMPORT_TIMEOUT_MS
    for (;;) {
        const r = await fetch(`${API_URL}/imports/${id}`, { headers: { cookie: `kazamap_sid=${sid}` } })
        const body = await r.text()
        if (!r.ok) { throw new Error(`GET /imports/${id}: ${r.status} ${body}`) }
        const record = firstRow<{ status: string, error?: unknown }>(body)
        if (!record) { throw new Error(`GET /imports/${id}: ${body}`) }
        if (record.status === "succeeded") { break }
        if (["failed", "canceled"].includes(record.status)) { throw new Error(`import ${p.scenario}: ${record.status} ${JSON.stringify(record.error)}`) }
        if (Date.now() > until) { throw new Error(`import ${p.scenario}: not done in ${IMPORT_TIMEOUT_MS / 1000} s`) }
        await new Promise(r => setTimeout(r, 1000))
    }
    console.info(`[shots] imported ${SCHEMA}.${p.table}`)
}

/** The admin's call to the api (JSON in, the first row of the answer out) */
const call = async <T,>(sid: string, method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${API_URL}${path}`, {
        method,
        headers: { cookie: `kazamap_sid=${sid}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    const row = res.ok ? firstRow<T>(text) : undefined
    if (!row) { throw new Error(`${method} ${path}: ${res.status} ${text}`) }
    return row
}

/** Rounds to 3 significant digits (as the style editor shows the class breaks: 57,800, 1.39M) */
const round3 = (n: number) => n === 0 ? 0 : Number(n.toPrecision(3))
/** "Blues" in 5 classes (what the style editor picks for Steps) */
const BLUES = ["#deebf7", "#aed2e6", "#74aed4", "#3578ae", "#08306b"]

/**
 * The style "Steps" on the column makes on the screen (quantiles in 5 classes, Blues; the shape of the style the editor saved, the breaks
 * from the data here). Numeric (decimal) columns come as text in the tiles, so they are read with to-number, as the editor does
 */
const stepsStyle = async (p: PopulationExample) => {
    const [{ breaks, numeric }] = await Sql(`
        SELECT percentile_disc(ARRAY[0.2, 0.4, 0.6, 0.8]) WITHIN GROUP (ORDER BY ${p.column}) AS breaks,
               pg_typeof(min(${p.column}))::text = 'numeric' AS numeric
        FROM ${SCHEMA}.${p.table} WHERE ${p.column} IS NOT NULL`) as [{ breaks: (number | string)[], numeric: boolean }]
    const value = numeric ? ["to-number", ["get", p.column]] : ["get", p.column]
    const steps = ["step", value, BLUES[0], ...breaks.flatMap((b, i) => [round3(Number(b)), BLUES[i + 1]])]
    const color = ["case", ["==", ["get", p.column], null], "#9ca3af", steps]
    const classify = { "kazamap:classify": { color: { method: "quantile", palette: "blues", reverse: false } } }
    return {
        type: "kazamap",
        style: {
            version: 1,
            layers: [
                { id: "fill", type: "fill", metadata: classify, opacity: 0.7, color },
                { id: "outline", type: "line", metadata: classify, opacity: 1, color, width: 1.25 },
            ],
        },
    }
}

/** Makes getting-started's layer (coloured in steps) and saved map */
const makePopulationMap = async (sid: string, p: PopulationExample) => {
    const tables = await fetch(`${API_URL}/tables`, { headers: { cookie: `kazamap_sid=${sid}` } }).then(r => r.json()) as { rows?: { uid: string, table_schema: string, table_name: string }[] }
    const table = tables.rows?.find(t => t.table_schema === SCHEMA && t.table_name === p.table)
    if (!table) { throw new Error(`${SCHEMA}.${p.table} isn't in GET /tables`) }
    const layer = await call<{ uid: string }>(sid, "POST", "/layers", {
        name: p.layer,
        source: { kind: "table", table_uid: table.uid, geom_column: "geom" },
        style: await stepsStyle(p),
    })
    await call<{ uid: string }>(sid, "POST", "/maps", { name: p.map, layers: [{ layer_uid: layer.uid, visible: true, opacity: 1 }], view: p.view })
}

// ---------------------------------------------------------------- the whole-zip scenario and its schedule (import-scenarios §2, §6)

// fflate from api's node_modules (docs-site doesn't depend on it)
const { zipSync, strToU8 } = createRequire(join(ROOT, "api/package.json"))("fflate") as {
    zipSync(entries: Record<string, Uint8Array>): Uint8Array, strToU8(s: string): Uint8Array,
}

/**
 * A city's open data as one zip (made-up values): shops by month (grouped by year by the rule), bus stops (matched by columns), a file
 * no way of reading fits, and a readme the rule excludes. The guides drop it on the import screen (scenario-save-whole) and the
 * whole-zip schedule fetches it (schedule-run)
 */
export const CITY_ZIP = "city_open_data.zip"
const shopsCsv = (rows: [number, string, number, number][]) => "id,name,lon,lat\n" + rows.map(r => r.join(",")).join("\n") + "\n"
export const CITY_FILES: Record<string, string> = {
    "shops_2025_01.csv": shopsCsv([[1, "Corner Bakery", 139.701, 35.689], [2, "Green Grocer", 139.703, 35.691]]),
    "shops_2025_02.csv": shopsCsv([[3, "Book Nook", 139.699, 35.687]]),
    "shops_2026_01.csv": shopsCsv([[4, "Tea House", 139.705, 35.690], [5, "Bike Repair", 139.698, 35.692]]),
    "bus_stops.csv": "stop_id,stop_name,lon,lat\nS1,City Hall,139.700,35.690\nS2,Station East,139.704,35.689\nS3,Library,139.697,35.691\n",
    "notes.csv": "date,note\n2026-01-05,Data updated monthly\n",
    "readme.txt": "Open data of the city (sample)\n",
}
/** The zip's bytes (the same on every run) */
export const CityZip = () => zipSync(Object.fromEntries(Object.entries(CITY_FILES).map(([k, v]) => [k, strToU8(v)])))
/** Where the screenshots say the zip is (the schedule is moved there after its run; the run itself fetches it from FILES_URL) */
const SHOWN_URL = `https://opendata.example.org/city/${CITY_ZIP}`
const FILES_URL = `http://127.0.0.1:${PORTS.files}/${CITY_ZIP}`
const OPEN_DATA_SCHEMA = "opendata"
const RUN_TIMEOUT_MS = 2 * 60_000

/** Serves the zip on 127.0.0.1 for the schedule's run (the process exits when the shots are done) */
const serveCityZip = () => new Promise<void>((resolve, reject) => {
    const zip = CityZip()
    const server = createServer((req, res) => {
        if (req.url !== `/${CITY_ZIP}`) { res.writeHead(404).end(); return }
        res.writeHead(200, { "content-type": "application/zip", "content-length": String(zip.byteLength) }).end(Buffer.from(zip))
    })
    server.on("error", reject)
    server.listen(PORTS.files, "127.0.0.1", () => { server.unref(); resolve() })
})

const xy = { type: "xy", x: "lon", y: "lat", srid: 4326, column: "geom" }

/**
 * The whole-zip scenario (shops by year by the rule, bus stops by their columns), a whole-zip schedule into the schema opendata
 * (shops_2025 and bus_stops), and one run of it: shops_2026 becomes a new table, notes.csv isn't imported, readme.txt is excluded
 */
const makeWholeSchedule = async (sid: string) => {
    await serveCityZip()
    const scenario = await call<{ uid: string }>(sid, "POST", "/scenarios/user", {
        title: "City open data",
        tables: [
            { rule: 0, match: null, plan: { format: "csv", geometry: xy, defaultTable: "shops", fileImportable: true } },
            { rule: null, match: { format: "csv", columns: ["stop_id", "stop_name", "lon", "lat"] }, plan: { format: "csv", geometry: xy, defaultTable: "bus_stops", fileImportable: true } },
        ],
        series_rules: { version: 1, exclude: ["*.txt"], groups: [{ match_re: "shops_(\\d{4})_\\d{2}\\.csv", series: "shops_{1}" }] },
    })
    const schedule = await call<{ uid: string }>(sid, "POST", "/imports/schedules", {
        scenario: { uid: scenario.uid },
        source: { type: "url", url: FILES_URL },
        targets: { schema: OPEN_DATA_SCHEMA, if_exists: "replace", tables: [{ series: "shops_2025", table: "shops_2025" }, { series: "bus_stops", table: "bus_stops" }] },
        pattern: "0 3 1 * *", timezone: "UTC",
    })
    const { run_id } = await call<{ run_id: string }>(sid, "POST", `/imports/schedules/${schedule.uid}/run`)
    const until = Date.now() + RUN_TIMEOUT_MS
    for (;;) {
        const run = await call<{ status: string, error?: unknown, imports: { status: string }[] }>(sid, "GET", `/imports/schedules/${schedule.uid}/runs/${run_id}`)
        if (run.status !== "running" && run.imports.every(i => !["queued", "running"].includes(i.status))) {
            if (run.status !== "succeeded") { throw new Error(`the whole-zip schedule's run: ${run.status} ${JSON.stringify(run.error)}`) }
            break
        }
        if (Date.now() > until) { throw new Error(`the whole-zip schedule's run: not done in ${RUN_TIMEOUT_MS / 1000} s`) }
        await new Promise(r => setTimeout(r, 1000))
    }
    // The screenshots show the URL of a city's site, not the stack's own server (the next run would fail; the shots are done before)
    await call<{ uid: string }>(sid, "PUT", `/imports/schedules/${schedule.uid}`, { source: { type: "url", url: SHOWN_URL } })
    console.info(`[shots] ran the whole-zip schedule into ${OPEN_DATA_SCHEMA}`)
}

/** Makes the users and the data, scans the tables, and returns a session id per user (the kazamap_sid cookie) */
export const Seed = async (apiEnv: Record<string, string>): Promise<Record<ShotUser, string>> => {
    await Sql(SAMPLE_SQL)
    const sessions = {} as Record<ShotUser, string>
    for (const [key, u] of Object.entries(USERS) as [ShotUser, typeof USERS[ShotUser]][]) {
        const [{ uid }] = await Sql(
            `INSERT INTO kazamap.users (provider, subject, email, display_name, role) VALUES ('password', $1, $1, $2, $3) RETURNING uid`,
            [u.email, u.displayName, u.role],
        )
        const user = { uid, provider: "password", subject: u.email, email: u.email, displayName: u.displayName, role: u.role, isApi: false }
        const out = await ApiSnippet(
            `import { createSession } from "@src/manager/session"; createSession({ user: ${JSON.stringify(user)} }).then(sid => { console.log("SID=" + sid); process.exit(0) })`,
            apiEnv,
        )
        const sid = out.match(/SID=([0-9a-f]+)/)?.[1]
        if (!sid) { throw new Error(`no session for ${key}: ${out}`) }
        sessions[key] = sid
    }
    // The tables appear on the data screen after a scan (what an admin does once after connecting a database)
    const scan = await fetch(`${API_URL}/tables/scan`, { method: "POST", headers: { cookie: `kazamap_sid=${sessions.admin}` } })
    if (!scan.ok) { throw new Error(`POST /tables/scan: ${scan.status} ${await scan.text()}`) }
    for (const p of Object.values(POPULATION_EXAMPLES)) {
        await importPublicData(sessions.admin, p, apiEnv)
        await makePopulationMap(sessions.admin, p)
    }
    await makeWholeSchedule(sessions.admin)
    return sessions
}
