// Golden test for the delivery gate on private layers in strict mode (visibility, signed tile tokens, admin key).
// Starts the real tile-server (tile-server/src/app.ts) as a child process (same shape as tile_strict_cache.ts; Redis is not used).
// Tokens are made with SignTileToken from shared/helpers/tile_token.ts (tile_tokens.ts covers how the API issues them).
//
// What it checks
// - Strict mode with TILE_VERIFY_KEYS: a layer whose visibility is private returns 403 without a token (?t= or Bearer kzt1.xxx) or the admin key.
// Bad tokens (other layer, map token, expired, too far in the future, other tenant, unknown key, forged internal marker) also return 403.
// A missing layer returns 404 (existence is not hidden). Public layers are served without a token as before.
// - Cache headers: ?t= responses are public but must not outlive the token (immutable is dropped); Bearer and admin key responses are private.
// - PMTiles (/pmtiles/<layer_id>/<generation>.pmtiles) follow the same rules.
// - Changing visibility: PATCH /layers/:id (no rebuild, applies from the next tile), visibility at creation,
// GET /layers returns visibility and, when asked with ?pg_role=, pg_role_matches (the role name is not returned).
// - Unreadable keys (invalid): private layers return 503 invalid_config (fail closed); public layers are served.
// - No keys, or simple mode: behavior is unchanged (no gate).
// - The feature attribute API (/tiles/:id/.../features, /maps/:public_id/.../features) uses the same tokens. A map's attributes use the map token (map:<public_id>),
// and only the layers placed on the map (layer_ids) are queried, even if the style points at other layers.
// - Fonts and sprites (/render/glyphs, /render/sprite): the Content-Type is fixed per kind, whatever the origin says (an origin that answers HTML).
// Not checked: raster, map images and internal markers of the render worker (these need the RENDER_URL worker and Redis; check on dev).
//
//   cd api && npx tsx test/golden/tile_access.ts

import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { GenerateTileTokenKeyPair, ParseTileSignKey, SignTileToken, TileSignKey, TileTokenMapSubject } from "kazamap-shared/helpers/tile_token"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_access.golden.json")

const P = "golden_tac_"
const OWNER = `${P}owner`
const APP = `${P}app`
const LOGIN = `${P}login`
const READER = `${P}reader`
const SCHEMA = `${P}tile`
const CACHE_SCHEMA = `${SCHEMA}_cache`
const DATA = `${P}data`
// Strict mode returns 503 for weak keys (under 32 chars, example values), so use a value of 32 chars or more.
const KEY = "golden-tac-strong-api-key-0123456789abcdef"
const PASSWORDS = { app: "golden-tac-pass-app-1", login: "golden-tac-pass-login-2" }

const PRIVATE = "golden-tac-private"
const PUBLIC = "golden-tac-public"
const OTHER = "golden-tac-other"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tac-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
const pmtilesDir = path.join(tmp, "pmtiles")
mkdirSync(pmtilesDir)

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const nowSeconds = () => Math.floor(Date.now() / 1000)

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()

const cleanup = async () => {
    for (const schema of [SCHEMA, CACHE_SCHEMA, DATA]) {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of [LOGIN, READER, APP, OWNER]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_strict_cache.ts. */
const createTileSchema = async () => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORDS.app })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, conn.database, SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate exited ${r}`) }
}

/** Membership that allows only SET ROLE (on PG16+: WITH INHERIT FALSE, SET TRUE). */
const grantSetOnly = async (role: string, to: string) => {
    const version = Number((await admin.query("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0].v)
    await admin.query(version >= 160000 ? `GRANT ${role} TO ${to} WITH INHERIT FALSE, SET TRUE` : `ALTER ROLE ${to} NOINHERIT; GRANT ${role} TO ${to}`)
}

const SETUP_SQL = `
CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORDS.login}';
CREATE ROLE ${READER} NOLOGIN;
GRANT ${READER} TO ${APP};
CREATE SCHEMA ${DATA};
CREATE TABLE ${DATA}.feat (id int PRIMARY KEY, name text, geom geometry(Point, 4326));
INSERT INTO ${DATA}.feat SELECT g, 'n' || g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
GRANT USAGE ON SCHEMA ${DATA} TO ${APP}, ${READER};
GRANT SELECT ON ${DATA}.feat TO ${APP}, ${READER};
-- pg_role needs CREATE on the dedicated schema of the cache tables
GRANT USAGE, CREATE ON SCHEMA ${CACHE_SCHEMA} TO ${READER};
`
const LAYER_SQL = `SELECT id, name, geom FROM ${DATA}.feat ORDER BY id`

const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

const baseDb = { ...conn, user: APP, password: PASSWORDS.app, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
let serial = 0

interface Fetched {
    status: number
    reason?: string | null
    cache?: string | null
    /** For the attribute API: count of returned features per layer_id. */
    features?: Record<string, number>
}

interface Server {
    base: string
    create: (id: string, extra?: Record<string, unknown>) => Promise<number>
    /** Sends JSON with the admin key (PATCH /layers/:id, GET /layers?ids=). Returns the status and body. */
    admin: (method: string, urlPath: string, body?: unknown) => Promise<{ status: number, body: any }>
    exportPmtiles: (id: string) => Promise<number>
    get: (urlPath: string, headers?: Record<string, string>) => Promise<Fetched>
}

const withServer = async <T>(db: Record<string, unknown>, env: Record<string, string>, fn: (s: Server) => Promise<T>): Promise<T> => {
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({ ...baseDb, ...db }))
    const cacheDir = path.join(tmp, `cache${++serial}`)
    mkdirSync(cacheDir)
    const port = await freePort()
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, PMTILES_DIR: pmtilesDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY,
            TILE_VERIFY_KEYS: "", TILE_SIGN_KEY: "", DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1", ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", c => { output += c; if (process.env.TAC_LOG) process.stderr.write(c) })
    child.stderr.on("data", c => { output += c; if (process.env.TAC_LOG) process.stderr.write(c) })
    const base = `http://127.0.0.1:${port}`
    const adminHeaders = { Authorization: `Bearer ${KEY}` }
    const server: Server = {
        base,
        create: async (id, extra = {}) => {
            const res = await fetch(`${base}/layers`, {
                method: "POST", headers: { ...adminHeaders, "Content-Type": "application/json" },
                body: JSON.stringify({ layer_id: id, sql: LAYER_SQL, geom_column: "geom", cache_mode: "cache", mode: "sync", pg_role: READER, ...extra }),
            })
            await res.arrayBuffer()
            return res.status
        },
        admin: async (method, urlPath, body) => {
            const res = await fetch(`${base}${urlPath}`, {
                method, headers: { ...adminHeaders, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            })
            return { status: res.status, body: await res.json().catch(() => null) }
        },
        exportPmtiles: async id => {
            const res = await fetch(`${base}/layers/${id}/export/pmtiles`, {
                method: "POST", headers: { ...adminHeaders, "Content-Type": "application/json" },
                body: JSON.stringify({ min_zoom: Z, max_zoom: Z, mode: "sync" }),
            })
            await res.arrayBuffer()
            return res.status
        },
        get: async (urlPath, headers = {}) => {
            const res = await fetch(`${base}${urlPath}`, { headers })
            const cache = res.headers.get("cache-control")
            if (!res.ok) {
                const json = await res.json().catch(() => null) as any
                return { status: res.status, reason: json?.reason ?? null, cache }
            }
            if ((res.headers.get("content-type") ?? "").includes("application/json")) {
                const json = await res.json() as any
                const features: Record<string, number> = {}
                for (const f of json?.features ?? []) { features[f.layer_id] = (features[f.layer_id] ?? 0) + 1 }
                return { status: res.status, cache, features }
            }
            await res.arrayBuffer()
            return { status: res.status, cache }
        },
    }
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers: adminHeaders }).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${output}`) }
            await sleep(500)
        }
        return await fn(server)
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }
}

const tilePath = (id: string, query = "") => `/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf${query}`
/** Tile endpoint of the attribute API (all features of a tile). */
const featuresPath = (prefix: string, query = "") => `/${prefix}/${Z}/${TILE_X}/${TILE_Y}/features${query}`
/** Map style (the shape passed to tile-server PUT /maps). Draws the points of the layers in ids. */
const mapStyleOf = (ids: string[]) => ({
    version: 8,
    sources: Object.fromEntries(ids.map(id => [id, { type: "vector", tiles: [`/tiles/${id}/{z}/{x}/{y}.pbf`] }])),
    layers: ids.map(id => ({ id: `${id}-circle`, type: "circle", source: id, "source-layer": id })),
})
const cacheBusterOf = async (id: string) => String((await admin.query(`SELECT cache_buster FROM ${SCHEMA}.map_configs WHERE layer_id = $1`, [id])).rows[0].cache_buster)
const generationOf = async (id: string) => Number((await admin.query(`SELECT generation FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 AND status = 'active'`, [id])).rows[0].generation)

/** Cache-Control for a ?t= response. max-age depends on the clock, so it only checks that it is at most the token's remaining life and that immutable is absent. */
const queryCache = (f: Fetched, exp: number) => {
    const maxAge = Number(/max-age=(\d+)/.exec(f.cache ?? "")?.[1] ?? NaN)
    return {
        status: f.status,
        "public": (f.cache ?? "").startsWith("public"),
        "no immutable": !(f.cache ?? "").includes("immutable"),
        "max-age at most the remaining life of the token": maxAge <= exp - nowSeconds() + 1,
    }
}

/** The origin sends text/html for everything. The first request goes to the origin, the second (after it is closed) is answered from what was kept. */
const fontsAndSprites = async () => {
    const html = "<script>alert(1)</script>"
    const origin = createHttpServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(html) })
    await new Promise<void>(resolve => origin.listen(0, "127.0.0.1", resolve))
    const glyphs = "http://fonts.example/{fontstack}/{range}.pbf"
    const sprite = "http://fonts.example/sprite"
    await admin.query(`UPDATE ${SCHEMA}.map_configs SET style = $1 WHERE layer_id = $2`, [{ version: 8, sources: {}, layers: [], glyphs, sprite }, PUBLIC])
    const key = (url: string) => Buffer.from(url).toString("base64url")
    const env = {
        RENDER_ASSET_DIR: path.join(tmp, "render-assets"),
        RENDER_ASSET_ORIGINS: `http://fonts.example=http://127.0.0.1:${(origin.address() as AddressInfo).port}`,
    }
    const read = () => withServer({}, env, async s => {
        const get = async (urlPath: string) => {
            const res = await fetch(`${s.base}${urlPath}`)
            return { status: res.status, type: res.headers.get("content-type"), nosniff: res.headers.get("x-content-type-options"), same_body: await res.text() === html }
        }
        return {
            "glyphs": await get(`/render/glyphs/${key(glyphs)}/Any/0-255.pbf`),
            "sprite .json": await get(`/render/sprite/${key(sprite)}.json`),
            "sprite @2x.png": await get(`/render/sprite/${key(sprite)}@2x.png`),
            "URL not in a saved style": (await get(`/render/sprite/${key("http://fonts.example/other")}.json`)).status,
        }
    })
    const fetched = await read()
    await new Promise(resolve => { origin.close(resolve); origin.closeAllConnections() })
    return { "fetched from the origin": fetched, "kept copy (the origin is down)": await read() }
}

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(SETUP_SQL)
    await grantSetOnly(READER, LOGIN)
    await grantSetOnly(READER, APP)
    const roles = { [READER]: { user: LOGIN, password: PASSWORDS.login } }

    const pair = GenerateTileTokenKeyPair()
    const signKey: TileSignKey = ParseTileSignKey(pair.signKey)
    const strangerKey: TileSignKey = ParseTileSignKey(GenerateTileTokenKeyPair().signKey)
    const sign = (layerId: string, opts: { tenant?: string | null, key?: TileSignKey, now?: number } = {}) =>
        SignTileToken({ layerId, tenant: opts.tenant ?? null, key: opts.key ?? signKey, bucketSeconds: 600, now: opts.now })
    const expOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp as number

    const strict = { sql_mode: "strict", roles }
    const keysOn = { TILE_VERIFY_KEYS: pair.verifyKey }
    const out: Record<string, unknown> = {}

    out["01 strict mode x keys set"] = await withServer(strict, keysOn, async s => {
        const created = { [PRIVATE]: await s.create(PRIVATE), [PUBLIC]: await s.create(PUBLIC), [OTHER]: await s.create(OTHER) }
        await admin.query(`UPDATE ${SCHEMA}.map_configs SET visibility = 'public' WHERE layer_id = $1`, [PUBLIC])
        const visibility = (await admin.query(`SELECT layer_id, visibility FROM ${SCHEMA}.map_configs WHERE layer_id LIKE 'golden-tac-%' ORDER BY layer_id`)).rows

        const token = sign(PRIVATE)
        const v = await cacheBusterOf(PRIVATE)
        const now = nowSeconds()
        const privateTile = {
            "no token": await s.get(tilePath(PRIVATE)),
            "?t= token (?v= is the current cache_buster, which would normally be immutable)": queryCache(await s.get(tilePath(PRIVATE, `?v=${v}&t=${token}`)), expOf(token)),
            "Bearer token": await s.get(tilePath(PRIVATE), { Authorization: `Bearer ${token}` }),
            "admin key": await s.get(tilePath(PRIVATE), { Authorization: `Bearer ${KEY}` }),
            "token for another layer": await s.get(tilePath(PRIVATE, `?t=${sign(OTHER)}`)),
            "map token (map:<id>)": await s.get(tilePath(PRIVATE, `?t=${sign(TileTokenMapSubject(PRIVATE))}`)),
            "expired": await s.get(tilePath(PRIVATE, `?t=${sign(PRIVATE, { now: now - 3 * 3600 })}`)),
            "exp too far ahead": await s.get(tilePath(PRIVATE, `?t=${sign(PRIVATE, { now: now + 3 * 3600 })}`)),
            "token for another tenant": await s.get(tilePath(PRIVATE, `?t=${sign(PRIVATE, { tenant: "city-a" })}`)),
            "signed with an unknown key": await s.get(tilePath(PRIVATE, `?t=${sign(PRIVATE, { key: strangerKey })}`)),
            "tampered signature": await s.get(tilePath(PRIVATE, `?t=${token.slice(0, -2)}${token.endsWith("AA") ? "BA" : "AA"}`)),
            "forged internal marker (?ti=)": await s.get(tilePath(PRIVATE, `?ti=${now + 3600}.${"A".repeat(43)}`)),
            "?t= is wrong and Bearer is right (?t= wins)": await s.get(tilePath(PRIVATE, `?t=${sign(OTHER)}`), { Authorization: `Bearer ${token}` }),
        }

        const exported = await s.exportPmtiles(PRIVATE)
        const pm = `/pmtiles/${PRIVATE}/${await generationOf(PRIVATE)}.pmtiles`
        const pmtiles = {
            "export": exported,
            "no token": await s.get(pm),
            "?t= token": await s.get(`${pm}?t=${token}`),
            "Bearer token": await s.get(pm, { Authorization: `Bearer ${token}` }),
            "token for another layer": await s.get(`${pm}?t=${sign(OTHER)}`),
            "latest.pmtiles (does not exist: 404 before the token check)": await s.get(`/pmtiles/${PRIVATE}/latest.pmtiles`),
        }

        // Endpoint that changes visibility. No rebuild; even without Redis it drops the process meta so the change applies from the next tile.
        const visibilityOf = (r: { status: number, body: any }) => ({ status: r.status, visibility: r.body?.rows?.[0]?.visibility ?? null, reason: r.body?.reason ?? null })
        const generationBefore = await generationOf(OTHER)
        const patchVisibility = {
            "make public": visibilityOf(await s.admin("PATCH", `/layers/${OTHER}`, { visibility: "public" })),
            "after public (no token)": await s.get(tilePath(OTHER)),
            "not rebuilt (same generation)": await generationOf(OTHER) === generationBefore,
            "back to private": visibilityOf(await s.admin("PATCH", `/layers/${OTHER}`, { visibility: "private" })),
            "after private (no token)": await s.get(tilePath(OTHER)),
            "unknown value": visibilityOf(await s.admin("PATCH", `/layers/${OTHER}`, { visibility: "open" })),
            "missing layer": visibilityOf(await s.admin("PATCH", `/layers/golden-tac-missing`, { visibility: "public" })),
            "public at creation": { "create": await s.create("golden-tac-born", { visibility: "public" }), "no token": await s.get(tilePath("golden-tac-born")) },
        }
        const rowOf = async (query: string) => {
            const r = await s.admin("GET", `/layers?ids=${OTHER}${query}`)
            const row = r.body?.rows?.[0] ?? {}
            return { status: r.status, visibility: row.visibility ?? null, pg_role_matches: "pg_role_matches" in row ? row.pg_role_matches : "(none)", pg_role: "pg_role" in row ? row.pg_role : "(none)" }
        }
        const lookup = {
            "no role asked": await rowOf(""),
            "ask with the layer's role": await rowOf(`&pg_role=${READER}`),
            "ask with another role": await rowOf(`&pg_role=${LOGIN}`),
        }

        // Attribute API: the layer endpoint uses the same token as GetTile; the map endpoint uses the map token.
        const putMap = async (uid: string, ids: string[], layerIds: string[]) => {
            const r = await s.admin("PUT", `/maps/${uid}`, { style: mapStyleOf(ids), layer_ids: layerIds })
            if (r.status !== 200) { throw new Error(`put map ${uid}: ${r.status} ${JSON.stringify(r.body)}`) }
            return r.body.rows[0].public_id as string
        }
        // A map with a private layer placed (the style also points at OTHER, which is not placed, so it is not queried), and a map with public layers only.
        const privateMap = await putMap("GTAC-MAP0-0000-0001", [PRIVATE, PUBLIC, OTHER], [PRIVATE, PUBLIC])
        const publicMap = await putMap("GTAC-MAP0-0000-0002", [PUBLIC], [PUBLIC])
        const mapToken = sign(TileTokenMapSubject(privateMap))
        const features = {
            "layer: no token": await s.get(featuresPath(`tiles/${PRIVATE}`)),
            "layer: ?t= token": queryCache(await s.get(featuresPath(`tiles/${PRIVATE}`, `?t=${token}`)), expOf(token)),
            "layer: features with ?t= token": (await s.get(featuresPath(`tiles/${PRIVATE}`, `?t=${token}`))).features,
            "layer: Bearer token": await s.get(featuresPath(`tiles/${PRIVATE}`), { Authorization: `Bearer ${token}` }),
            "layer: token for another layer": await s.get(featuresPath(`tiles/${PRIVATE}`, `?t=${sign(OTHER)}`)),
            "layer: point endpoint, no token": await s.get(`/tiles/${PRIVATE}/features?lng=139.03&lat=35&z=${Z}`),
            "layer: public (no token)": await s.get(featuresPath(`tiles/${PUBLIC}`)),
            "map (private layer placed): no token": await s.get(featuresPath(`maps/${privateMap}`)),
            "map (private layer placed): token for a layer inside": await s.get(featuresPath(`maps/${privateMap}`, `?t=${token}`)),
            "map (private layer placed): map token (OTHER, not placed, is not queried)": await s.get(featuresPath(`maps/${privateMap}`, `?t=${mapToken}`)),
            "map (private layer placed): Cache-Control of the map token": queryCache(await s.get(featuresPath(`maps/${privateMap}`, `?t=${mapToken}`)), expOf(mapToken)),
            "map (private layer placed): admin key": await s.get(featuresPath(`maps/${privateMap}`), { Authorization: `Bearer ${KEY}` }),
            "map (public layers only): no token": await s.get(featuresPath(`maps/${publicMap}`)),
        }

        return {
            "create": created,
            "visibility (private by default; only PUBLIC was made public)": visibility,
            "change visibility (PATCH)": patchVisibility,
            "visibility and pg_role_matches of GET /layers (the name is not returned)": lookup,
            "tile of a private layer": privateTile,
            "missing layer (no token: 404; existence is not hidden)": await s.get(tilePath("golden-tac-missing")),
            "public layer (no token)": await s.get(tilePath(PUBLIC)),
            "PMTiles of a private layer": pmtiles,
            "feature attribute API": features,
        }
    })

    out["02 strict mode x unreadable keys (fail closed)"] = await withServer(strict, { TILE_VERIFY_KEYS: "not-a-key" }, async s => ({
        "private layer": await s.get(tilePath(PRIVATE)),
        "private layer (admin key)": await s.get(tilePath(PRIVATE), { Authorization: `Bearer ${KEY}` }),
        "public layer": await s.get(tilePath(PUBLIC)),
    }))

    out["03 strict mode x no keys (unchanged behavior)"] = await withServer(strict, {}, async s => ({
        "private layer (no token)": await s.get(tilePath(PRIVATE)),
    }))

    out["04 simple mode x keys set (the gate is strict mode only)"] = await withServer({}, keysOn, async s => ({
        "private layer (no token)": await s.get(tilePath(PRIVATE)),
    }))

    out["05 fonts and sprites (the origin answers HTML)"] = await fontsAndSprites()

    await cleanup()
    await admin.end()
    await compareGolden(GOLDEN_PATH, out)
}

await run()
