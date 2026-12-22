// Golden test for splitting the setup connection strings (shared/setup/connection.ts).
//
// - ParseDbUrl: splitting is the same as pg-connection-string. sslmode maps to ssl with libpq meaning (require does not verify).
//   sslcert, sslkey and sslrootcert are dropped because they would make the server read files (also when percent-encoded;
//   the run fails if any case reads a file). undefined for non-postgres:// or without host or database
// - ParseRedisUrl: only redis:// (rediss:// is out of scope and gives undefined). database is 0 when absent
// - BuildSsl (api/src/manager/setup/db.ts): the certificate is verified unless rejectUnauthorized is explicitly false (a CA alone verifies)
// - IsRdsHost, GeneratePassword (only the character set and length)
//
//   cd api && npx tsx test/golden/setup_connection.ts

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { BuildSsl } from "@src/manager/setup/db"
import { GeneratePassword, IsRdsHost, ParseDbUrl, ParseRedisUrl } from "kazamap-shared/setup/connection"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_connection.golden.json")

const dbCases = [
    "postgres://kazamap:kazamap_init@db:5432/kazamap",
    "postgresql://u%40x:p%3Ass@mydb.abc.ap-northeast-1.rds.amazonaws.com:6543/my%20db?sslmode=require",
    "postgres://u:p@h/d?sslmode=disable&application_name=a",
    "postgres://u:p@h/d?sslmode=prefer",
    "postgres://u:p@h/d?sslmode=verify-full",
    "postgres://u:p@h/d?sslmode=no-verify",
    "postgres://u:p@h/d?sslrootcert=/etc/passwd&sslkey=/etc/shadow&sslmode=verify-ca",
    // Percent-encoded names are the same parameters to pg-connection-string, so they are dropped too
    "postgres://u:p@h/d?ssl%63ert=/etc/passwd&ssl%72ootcert=/etc/passwd&%73slkey=/etc/shadow",
    "postgres://u:p@h/d?a=1&ssl%63ert=/etc/passwd#x",
    "postgres://u:p@h/d?ssl%6dode=verify-full",
    "postgres://u:p@h:5432/d?ssl=true",
    "postgres://u:p@h:99999/d",
    "  postgres://h/d  ",
    "postgres://u@h",
    "mysql://u:p@h/d",
    "/var/run/postgresql kazamap",
    "not a url",
    "",
]

const redisCases = [
    "redis://redis-app:6379",
    "redis://:p%40w@r:6380/3",
    "redis://user:pass@r/x",
    "rediss://r:6380",
    "http://r",
]

const CA = "-----BEGIN CERTIFICATE-----"
const sslCases: unknown[] = [
    undefined, null, true, false,
    { ca: CA },
    { rejectUnauthorized: null, ca: CA },
    { rejectUnauthorized: true, ca: CA },
    { rejectUnauthorized: false, ca: CA },
    { rejectUnauthorized: "false", ca: CA },
    {},
]
/** What pg does with it (Node verifies unless rejectUnauthorized is false) */
const sslMode = (ssl: ReturnType<typeof BuildSsl>) =>
    !ssl ? "no TLS" : typeof ssl === "object" && ssl.rejectUnauthorized === false ? "TLS without verification" : "TLS with verification"

const run = async () => {
    // Any file read while parsing means a certificate path got through to pg-connection-string
    const reads: string[] = []
    const readFileSync = fs.readFileSync
    ;(fs as { readFileSync: unknown }).readFileSync = (file: unknown, ...rest: unknown[]) => {
        reads.push(String(file))
        return (readFileSync as (...a: unknown[]) => unknown)(file, ...rest)
    }
    const db = dbCases.map(input => ({ input, result: ParseDbUrl(input) ?? null }))
    fs.readFileSync = readFileSync
    if (reads.length) { throw new Error(`ParseDbUrl read files: ${reads.join(", ")}`) }

    const passwords = [GeneratePassword(), GeneratePassword(8), GeneratePassword(64)]
    compareGolden(GOLDEN_PATH, {
        db,
        ssl: sslCases.map(input => { const ssl = BuildSsl(input); return { input: input === undefined ? "undefined" : input, mode: sslMode(ssl), result: ssl ?? null } }),
        redis: redisCases.map(input => ({ input, result: ParseRedisUrl(input) ?? null })),
        rds: ["mydb.abc.ap-northeast-1.rds.amazonaws.com", "cluster.cluster-abc.us-east-1.rds.amazonaws.com", "db", "rds.amazonaws.com.example.jp"]
            .map(host => ({ host, rds: IsRdsHost(host) })),
        password: passwords.map(p => ({ length: p.length, alnum: /^[A-Za-z0-9]+$/.test(p) })),
    })
}

run().catch(e => { console.error(e); process.exit(1) })
