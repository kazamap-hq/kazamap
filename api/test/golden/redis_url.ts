// Golden test for the Redis URLs passed by environment variables. Touches neither a DB nor Redis.
//
// - tile-server's BootstrapConfig: redis.yaml built from REDIS_URL (user and password decoded, TLS, DB number); a URL that cannot be read stops with an error
//   that names the variable and not the value; with an existing redis.yaml it is only a warning, and the file is left as it is
// - The api's startup warning in strict mode (WarnRedisWithoutPassword): a tile Redis without a password, and a TILE_SERVER_REDIS_URL that cannot be read
//
//   cd api && npx tsx test/golden/redis_url.ts

import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import { compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHILD = "--bootstrap-case"
const isChild = process.argv.includes(CHILD)
if (!isChild) { setupConfig({}, { sql_mode: "strict" }) }
for (const k of ["DATABASE_URL", "DATABASE_SSL", "DATABASE_SSL_CA", "TILE_SERVER_ENCRYPT_SECRETS"]) { delete process.env[k] }

const { Get: ConfigGet } = await import("kazamap-shared/helpers/config")
const { BootstrapConfig } = await import("../../../tile-server/src/manager/bootstrap_config")
const { WarnRedisWithoutPassword } = await import("../../src/manager/redis_password_warning")

/** Runs fn and returns what it warned (without colors) and threw */
const captured = (fn: () => void) => {
    const warned: string[] = []
    const { warn } = console
    console.warn = (...args: unknown[]) => { warned.push(args.join(" ").replace(/\x1b\[[0-9;]*m/g, "")) }
    try {
        fn()
        return { warned }
    } catch (e) {
        return { warned, thrown: (e as Error).message }
    } finally { console.warn = warn }
}

if (isChild) {
    console.log(CHILD + JSON.stringify(captured(() => BootstrapConfig())))
    process.exit(0)
}

/** Each case runs in its own process (this file with the case as an argument): the config cache keeps the last value when a file is missing */
const bootstrap = (url: string, existing?: object) => {
    const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-redis-url-"))
    const file = path.join(dir, "redis.yaml")
    if (existing) { writeFileSync(file, yaml.dump(existing)) }
    const run = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), CHILD], {
        // The parent holds the golden lock while it waits here, so the child must not wait for it
        env: { ...process.env, GOLDEN_NO_LOCK: "1", CONFIG_DIR: dir, REDIS_URL: url }, encoding: "utf-8", timeout: 60_000,
    })
    const line = run.stdout.split("\n").find(l => l.startsWith(CHILD))
    if (!line) { throw new Error(`the case printed no result: ${run.error?.message ?? ""} ${run.stderr}`) }
    return { ...JSON.parse(line.slice(CHILD.length)), redis_yaml: existsSync(file) ? yaml.load(readFileSync(file, "utf-8")) : null }
}

const warning = (url: string | undefined) => {
    if (url === undefined) { delete process.env.TILE_SERVER_REDIS_URL } else { process.env.TILE_SERVER_REDIS_URL = url }
    for (const k of ["db", "redis"]) { ConfigGet(k, true) }
    return captured(() => WarnRedisWithoutPassword())
}

compareGolden(path.join(HERE, "redis_url.golden.json"), {
    "tile-server: redis.yaml from REDIS_URL": {
        "host only": bootstrap("redis://redis-tile"),
        "encoded user and password, TLS, DB number": bootstrap("rediss://us%40er:p%25%40ss@cache.example:6380/3"),
        "a % that is not percent-encoded": bootstrap("redis://:50%off@redis-tile:6379/0"),
        "not a Redis URL": bootstrap("redis-tile:6379"),
        "cannot be read, with an existing redis.yaml": bootstrap("redis://:50%off@redis-tile:6379/0", { host: "kept", port: 6379 }),
        "TLS differs from the existing redis.yaml": bootstrap("rediss://redis-tile", { host: "kept", port: 6379 }),
    },
    "api: warning in strict mode": {
        "not set": warning(undefined),
        "with a password": warning("redis://:secret@redis-tile:6379/0"),
        "without a password": warning("redis://redis-tile:6379/0"),
        "a % that is not percent-encoded": warning("redis://:50%off@redis-tile:6379/0"),
    },
})
process.exit(process.exitCode ?? 0)
