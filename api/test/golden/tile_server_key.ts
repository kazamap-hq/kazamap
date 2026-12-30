// Golden test for the key shared between the api and tile-server when TILE_SERVER_API_KEY is empty (TILE_SERVER_API_KEY_FILE).
// Touches neither a DB nor Redis. The key itself is random, so only its shape and who agrees with whom are compared.
//
// - Without a key file (ECS, standalone), nothing is created and only the env counts; the env always wins over the file
// - tile-server creates the file once (64 hex characters, readable by the owner only) and keeps it on later starts; an empty file is replaced
// - Several tile-servers starting at once end up with one key
// - A directory that cannot be written throws and leaves no key
// - A real tile-server (without a DB or Redis): POST /setup needs the key in effect, also with TILE_SERVER_AUTH=none; serve-only creates no key
//
//   cd api && npx tsx test/golden/tile_server_key.ts

import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { AddressInfo, createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { EnsureTileServerApiKeyFile, IsWeakTileServerApiKey, TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"

// A child creates the key at the given time and prints the key it sees. Before common is imported, so it does not wait for the golden lock
const CHILD = "--create-at"
if (process.argv.includes(CHILD)) {
    const at = Number(process.argv[process.argv.indexOf(CHILD) + 1])
    while (Date.now() < at) { /* all children start together */ }
    const created = !!EnsureTileServerApiKeyFile()
    console.log(CHILD + JSON.stringify({ created, key: TileServerApiKey() }))
    process.exit(0)
}

const { compareGolden } = await import("./common")

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TILE_DIR = path.resolve(HERE, "../../../tile-server")
const ENV_KEY = "e".repeat(64)

const setEnv = (key: string | undefined, file: string | undefined) => {
    for (const [name, value] of [["TILE_SERVER_API_KEY", key], ["TILE_SERVER_API_KEY_FILE", file]] as const) {
        if (value === undefined) { delete process.env[name] } else { process.env[name] = value }
    }
}
const newFile = (content?: string) => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "kazamap-golden-tile-key-")), "api.key")
    if (content !== undefined) { writeFileSync(file, content) }
    return file
}
const shape = (key: string | undefined) => key === undefined ? "none" : key === ENV_KEY ? "env" : /^[0-9a-f]{64}$/.test(key) ? "random" : `other: ${key}`

const start = (key: string | undefined, file: string | undefined) => {
    setEnv(key, file)
    const before = TileServerApiKey()
    let created: boolean | string
    try { created = !!EnsureTileServerApiKeyFile() } catch (e) { created = `throws ${(e as NodeJS.ErrnoException).code}` }
    return {
        before: shape(before), created, after: shape(TileServerApiKey()),
        files: file ? readdirSync(path.dirname(file)) : null,
        mode: file && existsSync(file) ? (statSync(file).mode & 0o777).toString(8) : null,
    }
}

const file = newFile()
const first = start(undefined, file)
const firstKey = readFileSync(file, "utf-8")
const second = start("  ", file)
const kept = readFileSync(file, "utf-8") === firstKey

/** Starts tile-server with the file and returns the status of POST /setup (with an empty body) for each bearer. 401: refused; 422: let in, the body is refused */
const serve = async (file: string, env: Record<string, string>) => {
    const port = await new Promise<number>(resolve => {
        const probe = createServer().listen(0, "127.0.0.1", () => {
            const { port } = probe.address() as AddressInfo
            probe.close(() => resolve(port))
        })
    })
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR, stdio: ["ignore", "pipe", "pipe"], detached: true,
        env: {
            PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, CONFIG_DIR: mkdtempSync(path.join(tmpdir(), "kazamap-golden-tile-config-")),
            TILE_PORT: String(port), TILE_SERVER_API_KEY: "", TILE_SERVER_API_KEY_FILE: file, ...env,
        },
    })
    let log = ""
    child.stdout.on("data", d => { log += d })
    child.stderr.on("data", d => { log += d })
    try {
        for (let i = 0; !log.includes("Tile server started"); i++) {
            if (i > 300 || child.exitCode !== null) { throw new Error(`tile-server did not start: ${log}`) }
            await new Promise(r => setTimeout(r, 100))
        }
        const key = existsSync(file) ? readFileSync(file, "utf-8").trim() : ""
        const setup = async (bearer?: string) => (await fetch(`http://127.0.0.1:${port}/setup`, {
            method: "POST", body: "{}", headers: { "Content-Type": "application/json", ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }) },
        })).status
        return {
            key: shape(key || undefined), "the key in the file": key ? await setup(key) : null, "the env key": await setup(ENV_KEY),
            "no key": await setup(), "an empty key": await setup(""), "undefined as text": await setup("undefined"),
            logs_creation: log.includes("created a random key"), logs_key: !!key && log.includes(key), warns_no_key: log.includes("TILE_SERVER_API_KEY is not set. "),
        }
    } finally {
        process.kill(-child.pid!, "SIGKILL")
    }
}

const readOnly = newFile()
chmodSync(path.dirname(readOnly), 0o500)

/** Children that create the key in the same file at the same moment */
const race = async (count: number) => {
    const target = newFile()
    setEnv(undefined, target)
    const at = Date.now() + 5_000
    const results = await Promise.all(Array.from({ length: count }, () => new Promise<{ created: boolean, key: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), CHILD, String(at)], { env: process.env, timeout: 60_000 })
        let out = ""
        let err = ""
        child.stdout.on("data", d => { out += d })
        child.stderr.on("data", d => { err += d })
        child.on("close", () => {
            const line = out.split("\n").find(l => l.startsWith(CHILD))
            if (line) { resolve(JSON.parse(line.slice(CHILD.length))) } else { reject(new Error(`the child printed no result: ${err}`)) }
        })
    })))
    return { created_by: results.filter(r => r.created).length, keys: new Set(results.map(r => r.key)).size, shape: shape(results[0].key), files: readdirSync(path.dirname(target)) }
}

compareGolden(path.join(HERE, "tile_server_key.golden.json"), {
    "no key file": start(undefined, undefined),
    "env set": start(ENV_KEY, newFile()),
    "first start": first,
    "second start": { ...second, kept },
    "empty file": start(undefined, newFile("\n")),
    // root ignores the directory mode, so this case only means something as a normal user
    "directory not writable": process.getuid?.() === 0 ? "skipped as root" : start(undefined, readOnly),
    "the created key is weak": IsWeakTileServerApiKey(firstKey),
    "several at once": await race(4),
    "tile-server, POST /setup": {
        "without a key": await serve(newFile(), {}),
        "without a key, TILE_SERVER_AUTH=none": await serve(newFile(), { TILE_SERVER_AUTH: "none" }),
        "env set, with a file": await serve(file, { TILE_SERVER_API_KEY: ENV_KEY }),
        "serve-only": await serve(newFile(), { TILE_SERVER_MODE: "serve" }),
        "without a key, directory not writable": process.getuid?.() === 0 ? "skipped as root" : await serve(readOnly, {}),
    },
})
process.exit(process.exitCode ?? 0)
