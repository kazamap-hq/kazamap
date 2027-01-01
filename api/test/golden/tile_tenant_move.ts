// Golden test for kazamap-tile tenant move (switching a tenant's connection).
// Runs the real cli.ts as a child process (same shape as tile_tenant_setup.ts; Redis is not used, so reload is --no-reload).
//
// Fixtures (names start with golden_tm_; removed before and after)
// - DB golden_tm_a (the current destination) and golden_tm_b (the destination to move to; one of the render_select tables, golden_tm_data.extra, does not exist).
// - servers.yaml: city-m (split setup + render user + render_select), followed by a comment and city-n (which must survive the rewrite).
//
// What it checks
// - Argument errors (no destination, --ca with --ca-fingerprint, the same destination as now, an unknown tenant).
// - A different database on the same server (a server without SSL, so no TLS as before):
// - With the same system_role, it stops because the owner role also owns the schema in the old database, and points to --system-role. After that --system-role is used.
// - Missing render_select: when it is not a terminal and there is no --allow-missing-select, it stops and leaves nothing in the destination (schema and role changes roll back with the transaction).
// - Connection and render users that were NOLOGIN get LOGIN and a password again.
// - With --allow-missing-select it continues, and only that block of servers.yaml is rewritten (other tenants and comments stay; .bak is made). tenant list is ok on the new destination.
// - A different server (a local TLS relay; a self-signed certificate, connected by IP):
// - When it is not a terminal and there is no --ca-fingerprint, it prints the fingerprint and stops (the certificate is not trusted even with --yes).
// - A different fingerprint, or a different CA (--ca), stops.
// - Even with a matching CA (--ca), a certificate that does not name the IP and has no --servername stops (the certificate's name is used only when the self-signed certificate itself is trusted).
// - With a matching fingerprint, the certificate CN becomes servername and the PEM is written directly into ca. tenant list is ok over TLS.
// - Moving to a destination that can be verified with the current ssl.ca does not ask.
// - A certificate that names the IP is verified against the IP: no servername is needed or written. One that names another IP is refused.
// - When servers.yaml is an SSM hierarchy (a fake SSM is pointed to with AWS_ENDPOINT_URL_SSM, so nothing reaches AWS):
// - If the value after writing exceeds the tier limit (standard 4 KB), it stops before preparing.
// - After preparing, the version is read again just before writing, and nothing is written if it changed from the version read.
// - Only the parameter that holds the tenant is rewritten, keeping its type, KMS key, tier and description (other tenants' rows and other parameters are untouched). The version to revert to is printed, and the version goes in the audit log.
// - If the written version is not "version read + 1" (someone else wrote in between), it says so and does not reload.
// - Passwords are not printed.
//
//   cd api && npx tsx test/golden/tile_tenant_move.ts

import { execFileSync, spawn } from "node:child_process"
import { X509Certificate } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { connect as netConnect, createServer, type Server, type Socket } from "node:net"
import { TLSSocket } from "node:tls"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { VerifyPgTls } from "../../../tile-server/src/manager/pg_tls"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_tenant_move.golden.json")

const P = "golden_tm_"
const SCHEMA = `${P}tile`
const DATA = `${P}data`

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname === "localhost" ? "127.0.0.1" : su.hostname, port: Number(su.port || 5432) }

const DB_A = `${P}a`
const DB_B = `${P}b`
const ROLES = {
    app: { name: `${P}app`, password: "golden-tm-pass-app-1" },
    owner: { name: `${P}owner` },
    // The owner when moving to a different database on the same server (an owner that holds the schema in the old database cannot be used).
    owner2: { name: `${P}owner2` },
    render: { name: `${P}render`, password: "golden-tm-pass-render-2" },
    nApp: { name: `${P}n_app`, password: "golden-tm-pass-n-3" },
}

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tm-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
const yamlPath = path.join(configDir, "servers.yaml")
const pgpass = path.join(tmp, "pgpass")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()

const withDb = async <T>(database: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const url = new URL(SUPERUSER_URL)
    url.pathname = `/${database}`
    const c = new pg.Client({ connectionString: url.toString() })
    await c.connect()
    try { return await fn(c) } finally { await c.end() }
}

const cleanup = async () => {
    for (const db of [DB_A, DB_B]) { await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(db)} WITH (FORCE)`) }
    for (const role of Object.values(ROLES).map(r => r.name)) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** env added to the cli (only for SSM). */
let extraEnv: Record<string, string> = {}
const env = (): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1", ...extraEnv }
    delete e.PGPASSWORD
    // The fake SSM uses only the golden key (the local AWS_PROFILE is not used).
    if (extraEnv.AWS_ENDPOINT_URL_SSM) { delete e.AWS_PROFILE }
    return e
}

let relayPort = 0
/** The latest tile-server v0 version (normalized to <latest> so the golden need not be rewritten each time a version is added). */
const LATEST = readdirSync(path.join(TILE_DIR, "migrate", "v0")).map(n => n.match(/^v(\d+\.\d+\.\d+)$/)?.[1]).filter(Boolean)
    .sort((a, b) => a!.localeCompare(b!, "en", { numeric: true })).at(-1)!
/** The YAML port value (the relay port changes every time). */
const ports = (text: string): string => text
    .replace(new RegExp(`port: ${conn.port}\\b`, "g"), "port: <port>")
    .replace(new RegExp(`port: ${relayPort}\\b`, "g"), "port: <relay-port>")
/** Normalizes destinations, fingerprints, dates and colors in the output. */
const normalize = (text: string): string[] => ports(text.replace(/\x1b\[[0-9;]*m/g, ""))
    .replaceAll(LATEST, "<latest>")
    .replaceAll(`${conn.host}:${conn.port}`, "<host>:<port>")
    .replaceAll(`127.0.0.1:${relayPort}`, "<relay>")
    .replace(/[0-9A-F]{2}(?::[0-9A-F]{2}){31}/g, "<sha256>")
    .replace(/[0-9a-f]{64}/g, "<sha256>")
    .replace(/[0-9a-f]{16}…/g, "<sha256>…")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<time>")
    .replace(new RegExp(`(?<![\\w/.-])${SU_USER}(?![\\w/.-])`, "g"), "<su>")
    // The size includes the certificate in ssl.ca, which differs between OpenSSL and LibreSSL
    .replace(/would be \d+ bytes/g, "would be <bytes> bytes")
    // Drop the hint that changes with the Node version ("; if the root CA is installed locally, ...").
    .replace(/; if the root CA [^)]*\)/g, ")")
    .split("\n").map(l => l.trimEnd()).filter(l => l.trim())
    .filter(l => !/^◇ injected env|^\[(Version|Execute)\]|^Progress:/.test(l))

let allOutput = ""

/** Runs cli.ts. stdin is closed (not a terminal, so --yes does not skip the certificate and render_select questions). */
const cli = async (...args: string[]) => {
    let stdout = ""
    let stderr = ""
    const code = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/cli.ts", ...args], { cwd: TILE_DIR, env: env(), stdio: ["ignore", "pipe", "pipe"] })
        child.stdout.on("data", c => { stdout += c })
        child.stderr.on("data", c => { stderr += c })
        child.on("exit", resolve)
    })
    allOutput += stdout + stderr
    if (process.env.GOLDEN_TM_LOG) { console.log(`--- ${args.join(" ")} (${code})\n${stdout}\n${stderr}`) }
    return { code, stdout: normalize(stdout), stderr: normalize(stderr) }
}

const schemaExists = (database: string, schema: string) => withDb(database, async c =>
    !!(await c.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1", [schema])).rowCount)
const canLogin = (role: string) => admin.query("SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname = $1", [role]).then(r => r.rows[0]?.rolcanlogin ?? null)
const loginOk = async (user: string, password: string, database: string, port = conn.port) => {
    const c = new pg.Client({ ...conn, port, user, password, database })
    try { await c.connect(); return "ok" } catch (e) { return (e as { code?: string }).code ?? (e as Error).message } finally { await c.end().catch(() => {}) }
}
const dbOf = () => (yaml.load(readFileSync(yamlPath, "utf-8")) as Record<string, { db: Record<string, unknown> }>)["city-m"].db

/** A hand-written servers.yaml (city-m, then a comment and city-n). */
const SERVERS_TEXT = (db: { host: string, port: number, database: string }) => [
    "# servers.yaml (golden tenant move)",
    "city-m:",
    "  auth: none",
    "  db:",
    `    host: ${db.host}`,
    `    port: ${db.port}`,
    `    database: ${db.database}`,
    "    # this comment is inside the block of city-m",
    `    user: ${ROLES.app.name}`,
    `    password: ${ROLES.app.password}`,
    `    system_schema: ${SCHEMA}`,
    `    system_role: ${ROLES.owner.name}`,
    "    render:",
    `      user: ${ROLES.render.name}`,
    `      password: ${ROLES.render.password}`,
    "  render_select:",
    `    - ${DATA}.pts`,
    `    - ${DATA}.extra`,
    "",
    "# city-n stays as it is",
    "city-n:",
    "  auth: none",
    "  db: { host: " + conn.host + ", port: " + conn.port + ", database: " + DB_A + ", user: " + ROLES.nApp.name + ", password: " + ROLES.nApp.password + ", system_schema: golden_tm_n }",
    "",
].join("\n")

const run = async () => {
    await cleanup()
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, "*", "*", SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    await admin.query(`CREATE ROLE ${pg.escapeIdentifier(ROLES.nApp.name)} LOGIN PASSWORD ${pg.escapeLiteral(ROLES.nApp.password)}`)
    for (const db of [DB_A, DB_B]) {
        await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(db)}`)
        await withDb(db, c => c.query(`
            CREATE EXTENSION IF NOT EXISTS postgis;
            CREATE SCHEMA ${DATA};
            CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
            ${db === DB_A ? `CREATE TABLE ${DATA}.extra (id int PRIMARY KEY);` : ""}
        `))
    }
    writeFileSync(yamlPath, SERVERS_TEXT({ host: conn.host, port: conn.port, database: DB_A }))

    const out: Record<string, unknown> = {}

    // 01 Prepare the current destination (DB_A) with tenant setup.
    const setup = await cli("tenant", "setup", "city-m", "--su-user", SU_USER)
    if (setup.code !== 0) { throw new Error(`tenant setup city-m: ${[...setup.stdout, ...setup.stderr].join("\n")}`) }

    // 02 Argument errors.
    const pick = (r: Awaited<ReturnType<typeof cli>>) => ({ code: r.code, stderr: r.stderr.filter(l => l.startsWith("[kazamap-tile]") || l.startsWith("[tenant move]")) })
    out["02 argument errors"] = {
        "no destination given": pick(await cli("tenant", "move", "city-m", "--su-user", SU_USER)),
        "--ca with --ca-fingerprint": pick(await cli("tenant", "move", "city-m", "--database", DB_B, "--ca", "x.pem", "--ca-fingerprint", "00")),
        "same destination as now": pick(await cli("tenant", "move", "city-m", "--database", DB_A, "--su-user", SU_USER, "--yes")),
        "unknown tenant": pick(await cli("tenant", "move", "city-q", "--database", DB_B, "--su-user", SU_USER, "--yes")),
        "default": pick(await cli("tenant", "move", "default", "--database", DB_B)),
    }

    // 03 A different database on the same server with the same system_role (the owner role also owns the schema in the old database).
    const sameOwner = await cli("tenant", "move", "city-m", "--database", DB_B, "--su-user", SU_USER, "--yes", "--no-reload", "--allow-missing-select")
    out["03 same system_role on the same server"] = { code: sameOwner.code, "error": sameOwner.stderr, "no schema left at the destination": !await schemaExists(DB_B, SCHEMA) }

    // 03 A different database on the same server (DB_B; the golden DB does not accept SSL). The connection user and render user are made NOLOGIN beforehand.
    await admin.query(`ALTER ROLE ${pg.escapeIdentifier(ROLES.app.name)} NOLOGIN`)
    await admin.query(`ALTER ROLE ${pg.escapeIdentifier(ROLES.render.name)} NOLOGIN`)
    const before = readFileSync(yamlPath, "utf-8")
    const stopped = await cli("tenant", "move", "city-m", "--database", DB_B, "--system-role", ROLES.owner2.name, "--su-user", SU_USER, "--yes", "--no-reload")
    out["03b missing render_select (not a terminal and no --allow-missing-select)"] = {
        code: stopped.code,
        "output": stopped.stdout.filter(l => l.startsWith("[tenant move]")),
        "error": stopped.stderr,
        "servers.yaml unchanged": readFileSync(yamlPath, "utf-8") === before,
        "no schema left at the destination": !await schemaExists(DB_B, SCHEMA),
        "still NOLOGIN, owner2 not created (rolled back with the transaction)": { app: await canLogin(ROLES.app.name), render: await canLogin(ROLES.render.name), owner2: await canLogin(ROLES.owner2.name) },
    }

    const moved = await cli("tenant", "move", "city-m", "--database", DB_B, "--system-role", ROLES.owner2.name, "--su-user", SU_USER, "--yes", "--no-reload", "--allow-missing-select")
    const afterText = readFileSync(yamlPath, "utf-8")
    out["04 another database on the same server (--allow-missing-select)"] = {
        code: moved.code,
        "output": moved.stdout.filter(l => !l.startsWith("[Migrate]")),
        "error": moved.stderr,
        "servers.yaml": ports(afterText).split("\n"),
        ".bak is the previous file": readFileSync(`${yamlPath}.bak`, "utf-8") === before,
        "login (new destination)": { app: await loginOk(ROLES.app.name, ROLES.app.password, DB_B), render: await loginOk(ROLES.render.name, ROLES.render.password, DB_B) },
        "render user's SELECT": await withDb(DB_B, async c => (await c.query(
            `SELECT has_table_privilege($1, $2, 'SELECT') AS pts`, [ROLES.render.name, `${DATA}.pts`])).rows[0]),
        "old destination is kept": await schemaExists(DB_A, SCHEMA),
        "tenant list": (await cli("tenant", "list")).stdout,
    }

    // 05 A different server (a TLS relay that forwards to the golden DB). A self-signed certificate (CN is a name; connected by IP).
    const certDir = path.join(tmp, "certs")
    mkdirSync(certDir)
    const CN = "golden-pg.local"
    const makeCert = (name: string, cn: string, san?: string) => {
        execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${cn}`,
            ...(san ? ["-addext", `subjectAltName=${san}`] : []),
            "-keyout", path.join(certDir, `${name}.key`), "-out", path.join(certDir, `${name}.pem`)], { stdio: "ignore" })
        return { key: readFileSync(path.join(certDir, `${name}.key`)), cert: readFileSync(path.join(certDir, `${name}.pem`), "utf-8"), path: path.join(certDir, `${name}.pem`) }
    }
    const server = makeCert("server", CN)
    const other = makeCert("other", "golden-other.local")
    // The certificate the relay presents
    let presented = server
    const fingerprint = new X509Certificate(server.cert).fingerprint256
    let tlsSessions = 0
    const sockets = new Set<Socket>()
    const relay: Server = createServer(sock => {
        sockets.add(sock)
        sock.on("close", () => sockets.delete(sock))
        sock.on("error", () => {})
        sock.once("data", (head: Buffer) => {
            if (head.length !== 8 || head.readInt32BE(4) !== 80877103) { sock.destroy(); return }
            sock.write("S")
            const secure = new TLSSocket(sock, { isServer: true, key: presented.key, cert: presented.cert })
            secure.on("error", () => {})
            secure.once("secure", () => {
                tlsSessions++
                const up = netConnect(conn.port, conn.host)
                sockets.add(up)
                up.on("close", () => { sockets.delete(up); secure.destroy() })
                up.on("error", () => secure.destroy())
                secure.on("close", () => up.destroy())
                secure.pipe(up).pipe(secure)
            })
        })
    })
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", () => resolve()))
    relayPort = (relay.address() as { port: number }).port
    try {
        const toRelay = ["tenant", "move", "city-m", "--host", "127.0.0.1", "--port", String(relayPort), "--database", DB_A, "--su-user", SU_USER, "--yes", "--no-reload"]
        const unchanged = () => readFileSync(yamlPath, "utf-8") === afterText
        const noTty = await cli(...toRelay)
        const wrongFp = await cli(...toRelay, "--ca-fingerprint", "00".repeat(32))
        const otherCa = await cli(...toRelay, "--ca", other.path, "--servername", CN)
        // With --ca (a CA that could sign certificates for other names too), the name the certificate claims is not used as servername.
        const caNoName = await cli(...toRelay, "--ca", server.path)
        out["05 stops on another server (self-signed)"] = {
            "not a terminal and no fingerprint (not trusted even with --yes)": { code: noTty.code, "output": noTty.stdout, "error": noTty.stderr, "servers.yaml unchanged": unchanged() },
            "wrong fingerprint": { code: wrongFp.code, "error": wrongFp.stderr, "servers.yaml unchanged": unchanged() },
            "another CA (--ca)": { code: otherCa.code, "error": otherCa.stderr, "servers.yaml unchanged": unchanged() },
            "matching CA (--ca) but the certificate does not claim the IP and --servername is missing": { code: caNoName.code, "error": caNoName.stderr, "servers.yaml unchanged": unchanged() },
        }

        const sessions = tlsSessions
        // The relay target is the same golden DB, so return the owner to the one that owns only that database's schema.
        const pinned = await cli(...toRelay, "--system-role", ROLES.owner.name, "--ca-fingerprint", fingerprint)
        const db = dbOf()
        const list = await cli("tenant", "list")
        out["06 to another server with a matching fingerprint"] = {
            code: pinned.code,
            "output": pinned.stdout.filter(l => !l.startsWith("[Migrate]")),
            "error": pinned.stderr,
            "written db": { ...db, port: db.port === relayPort ? "<relay-port>" : db.port, ssl: { ...(db.ssl as Record<string, unknown>), ca: (db.ssl as { ca?: string }).ca === server.cert ? "(as in server.pem)" : (db.ssl as { ca?: string }).ca } },
            "connected over TLS": tlsSessions > sessions,
            "tenant list": list.stdout,
        }

        // 07 Move without asking to a destination that can be verified with the current ssl.ca (another database through the same relay).
        const keep = await cli("tenant", "move", "city-m", "--database", DB_B, "--system-role", ROLES.owner2.name, "--su-user", SU_USER, "--yes", "--no-reload", "--allow-missing-select")
        out["07 destination verifiable with the current ssl.ca"] = {
            code: keep.code,
            "output": keep.stdout.filter(l => /^\[tenant move\] (done|.*TLS verified)/.test(l) || l.startsWith("[tenant move] done")),
            "ca unchanged": (dbOf().ssl as { ca?: string }).ca === server.cert,
        }

        // 10 servers.yaml is an SSM hierarchy (/golden/tm/tenants/). Split the current file into two parameters, city-m and city-n.
        const [mPart, nPart] = readFileSync(yamlPath, "utf-8").split("\n# city-n stays as it is\n")
        type Stored = { type: string, keyId: string, tier: string, description: string, versions: string[] }
        const M = "/golden/tm/tenants/10-m"
        const N = "/golden/tm/tenants/20-n"
        const store: Record<string, Stored> = {
            [M]: { type: "SecureString", keyId: "alias/golden-key", tier: "Standard", description: "city-m", versions: ["old value", `${mPart}\n`] },
            [N]: { type: "SecureString", keyId: "alias/golden-key", tier: "Standard", description: "city-n", versions: [`# city-n stays as it is\n${nPart}`] },
        }
        const calls: { target: string, Name?: string, [k: string]: unknown }[] = []
        // With the fake SSM, the place where another person's write is inserted (the n-th GetParameterHistory, before PutParameter).
        let onHistory: ((count: number) => void) | null = null
        let beforePut: (() => void) | null = null
        const latest = (n: string) => ({ Name: n, Type: store[n].type, Value: store[n].versions.at(-1), Version: store[n].versions.length })
        const ssm = createHttpServer((req, res) => {
            let body = ""
            req.on("data", c => { body += c })
            req.on("end", () => {
                const parsed = JSON.parse(body || "{}")
                const target = String(req.headers["x-amz-target"]).replace("AmazonSSM.", "")
                calls.push({ target, ...parsed })
                res.setHeader("Content-Type", "application/x-amz-json-1.1")
                if (target === "GetParametersByPath") {
                    res.end(JSON.stringify({ Parameters: Object.keys(store).filter(n => n.startsWith(`${parsed.Path}/`)).sort().map(latest) }))
                    return
                }
                const st = store[parsed.Name]
                if (!st) { res.statusCode = 400; res.end(JSON.stringify({ __type: "ParameterNotFound", message: "not found" })); return }
                if (target === "GetParameterHistory") {
                    onHistory?.(calls.filter(c => c.target === "GetParameterHistory").length)
                    res.end(JSON.stringify({ Parameters: st.versions.map((v, i) => ({
                        Name: parsed.Name, Type: st.type, KeyId: st.keyId, Tier: st.tier, Description: st.description, Version: i + 1, Value: parsed.WithDecryption ? v : "(encrypted)",
                    })) }))
                    return
                }
                if (target === "PutParameter") {
                    beforePut?.()
                    st.versions.push(parsed.Value)
                    res.end(JSON.stringify({ Version: st.versions.length, Tier: st.tier }))
                    return
                }
                res.end(JSON.stringify({ Parameter: latest(parsed.Name) }))
            })
        })
        await new Promise<void>(resolve => ssm.listen(0, "127.0.0.1", () => resolve()))
        extraEnv = {
            TILE_SERVER_SERVERS_SSM: "/golden/tm/tenants/", AWS_ENDPOINT_URL_SSM: `http://127.0.0.1:${(ssm.address() as { port: number }).port}`,
            AWS_REGION: "ap-northeast-1", AWS_ACCESS_KEY_ID: "golden", AWS_SECRET_ACCESS_KEY: "golden", AWS_SESSION_TOKEN: "",
        }
        try {
            const toA = ["tenant", "move", "city-m", "--database", DB_A, "--system-role", ROLES.owner.name, "--su-user", SU_USER, "--yes", "--no-reload", "--allow-missing-select"]
            const puts = () => calls.filter(c => c.target === "PutParameter")
            const ownerOfA = () => withDb(DB_A, async c => (await c.query("SELECT pg_catalog.pg_get_userbyid(nspowner) AS owner FROM pg_catalog.pg_namespace WHERE nspname = $1", [SCHEMA])).rows[0]?.owner ?? null)

            // 10a The value after writing exceeds 4 KB (a long comment after the current value). Stops before preparing.
            store[M].versions.push(`${mPart}\n# ${"x".repeat(4100)}\n`)
            const ownerBefore = await ownerOfA()
            const tooLarge = await cli(...toA)
            const largeOut = { code: tooLarge.code, "error": tooLarge.stderr, "nothing written": puts().length === 0, "destination unchanged": await ownerOfA() === ownerBefore }
            store[M].versions.push(`${mPart}\n`)

            // 10b After preparing, the version read again just before writing has changed (someone else wrote).
            const historyBase = calls.filter(c => c.target === "GetParameterHistory").length
            onHistory = n => { if (n === historyBase + 2) { store[M].versions.push(store[M].versions.at(-1)!) } }
            const changed = await cli(...toA)
            onHistory = null
            const changedOut = { code: changed.code, "error": changed.stderr, "nothing written": puts().length === 0 }

            // 10c Rewrite.
            const readVersion = store[M].versions.length
            const nBefore = [...store[N].versions]
            const ok = await cli(...toA)
            const put = puts()[0]
            const listed = await cli("tenant", "list")
            out["10 servers.yaml is an SSM hierarchy"] = {
                "10a exceeds 4 KB": largeOut,
                "10b the version changed just before writing": changedOut,
                "10c rewrite": {
                    code: ok.code,
                    "output": ok.stdout.filter(l => /^\[tenant move\] (done|cancelled)|^\[CLI_AUDIT\]/.test(l)).map(l => l.replace(/"to":"[^"]*"/, '"to":"…"').replace(/"from":"[^"]*"/, '"from":"…"')),
                    "error": ok.stderr,
                    "written once, only city-m's parameter": puts().map(c => c.Name),
                    "type, key, tier, description, overwrite": { Type: put?.Type, KeyId: put?.KeyId, Tier: put?.Tier, Description: put?.Description, Overwrite: put?.Overwrite },
                    "version": `${readVersion} → ${store[M].versions.length}`,
                    "written value": ports(String(put?.Value ?? "")).replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, "(server.pem)").split("\n"),
                    "city-n's parameter unchanged": JSON.stringify(store[N].versions) === JSON.stringify(nBefore),
                    "this task's servers.yaml was reloaded too": readFileSync(yamlPath, "utf-8") === `# ${M}\n${store[M].versions.at(-1)}# ${N}\n${store[N].versions.at(-1)}`,
                    "tenant list": listed.stdout,
                },
            }

            // 10d The written version is not +1 (someone else also wrote between the re-read and the write).
            beforePut = () => { store[M].versions.push(store[M].versions.at(-1)!) }
            const overlap = await cli("tenant", "move", "city-m", "--database", DB_B, "--system-role", ROLES.owner2.name, "--su-user", SU_USER, "--yes", "--allow-missing-select")
            beforePut = null
            ;(out["10 servers.yaml is an SSM hierarchy"] as Record<string, unknown>)["10d written version is not +1 (no reload)"] = {
                code: overlap.code, "error": overlap.stderr, "reload not run": !overlap.stdout.some(l => l.startsWith("[reload]")),
            }
        } finally {
            extraEnv = {}
            await new Promise(resolve => ssm.close(resolve))
        }

        // 11 The certificate names the IP (subjectAltName). The current ssl.servername is dropped, because the IP itself is checked.
        const toB = ["tenant", "move", "city-m", "--database", DB_B, "--system-role", ROLES.owner2.name, "--su-user", SU_USER, "--yes", "--no-reload", "--allow-missing-select"]
        presented = makeCert("other-ip", CN, "IP:127.0.0.2")
        const otherIp = await VerifyPgTls("127.0.0.1", relayPort, { ca: presented.cert })
        presented = makeCert("ip", CN, "IP:127.0.0.1")
        const byIp = await cli(...toB, "--ca", presented.path)
        const { ca: ipCa, ...ipSsl } = dbOf().ssl as { ca?: string }
        out["11 certificate that names the IP"] = {
            "names another IP (no servername)": otherIp,
            "names the IP": {
                code: byIp.code,
                "output": byIp.stdout.filter(l => /TLS verified/.test(l) || l.startsWith("[tenant move] done")),
                "error": byIp.stderr,
                "written ssl": { ...ipSsl, ca: ipCa === presented.cert ? "(as in ip.pem)" : ipCa },
                "tenant list": (await cli("tenant", "list")).stdout,
            },
        }
    } finally {
        for (const s of sockets) { s.destroy() }
        await new Promise<void>(resolve => relay.close(() => resolve()))
    }

    out["08 no password printed"] = [ROLES.app.password, ROLES.render.password, ROLES.nApp.password, decodeURIComponent(su.password)]
        .filter(v => allOutput.includes(v)).length
    out["09 no lock left behind"] = !existsSync(`${yamlPath}.lock`)
    return out
}

let result: unknown
try {
    result = await run()
} finally {
    try { await cleanup() } catch (e) { console.error("[GOLDEN] cleanup", e) }
    await admin.end()
}
compareGolden(GOLDEN_PATH, result)
process.exit(0)
