// Golden test for splitting the setup connection strings (shared/setup/connection.ts).
//
// - ParseDbUrl: splitting is the same as pg-connection-string. sslmode maps to ssl with libpq meaning (require does not verify).
//   sslcert, sslkey and sslrootcert are dropped because they would make the server read files (also when percent-encoded;
//   the run fails if any case reads a file). undefined for non-postgres:// or without host or database
// - ParseRedisUrl: redis:// and rediss:// (tls: true; no tls key for redis://). database is 0 when absent.
//   undefined when unreadable, a "%" that is not percent-encoded included
// - buildRedisYaml (api/src/manager/setup/redis.ts): keeps tls when it is on and does not write it when off
// - TestRedisConnection: TLS connects only when the certificate verifies; a TLS server without tls and a plain server with tls both fail
// - BuildSsl (api/src/manager/setup/db.ts): the certificate is verified unless rejectUnauthorized is explicitly false (a CA alone verifies)
// - IsRdsHost, GeneratePassword (only the character set and length)
//
//   cd api && npx tsx test/golden/setup_connection.ts

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import tls from "node:tls"
import { fileURLToPath } from "node:url"
import _ from "ansuko"
import { compareGolden } from "./common"
import { BuildSsl } from "@src/manager/setup/db"
import { TestRedisConnection, buildRedisYaml } from "@src/manager/setup/redis"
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
    "REDISS://user:p%40w@r/2",
    "redisss://r",
    // A "%" that is not percent-encoded
    "redis://:50%off@r",
    "redis://50%off:p@r",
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

/** Settings screen values -> redis.yaml */
const redisYamlCases = [
    { host: "r", port: 6379, database: 0 },
    { host: "r", port: 6380, user: "u", password: "p", database: 2, tls: true },
    { host: "r", port: 6380, database: 0, tls: false },
]

/** Answers just enough of the Redis protocol for connect and PING */
const redisReplies = (socket: net.Socket) => {
    socket.on("error", () => {})
    socket.on("data", data => {
        for (const [, command] of data.toString("latin1").matchAll(/\*\d+\r\n\$\d+\r\n(\w+)/g)) {
            const info = "redis_version:8.0.0\r\nloading:0"
            const name = command.toLowerCase()
            socket.write(name === "info" ? `$${info.length}\r\n${info}\r\n` : name === "ping" ? "+PONG\r\n" : "+OK\r\n")
        }
    })
}

/** TestRedisConnection against a TLS server (self-signed certificate for localhost only) and a plain server */
const checkRedisTls = async () => {
    const certDir = fs.mkdtempSync(path.join(tmpdir(), "kz-golden-setup-connection-"))
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
        "-keyout", path.join(certDir, "key.pem"), "-out", path.join(certDir, "cert.pem")], { stdio: "ignore" })
    const cert = fs.readFileSync(path.join(certDir, "cert.pem"), "utf-8")
    const secure = tls.createServer({ cert, key: fs.readFileSync(path.join(certDir, "key.pem")) }, redisReplies)
    secure.on("tlsClientError", () => {})
    const plain = net.createServer(redisReplies)
    const listen = (server: net.Server) => new Promise<number>(resolve => server.listen(0, () => resolve((server.address() as net.AddressInfo).port)))
    const [securePort, plainPort] = [await listen(secure), await listen(plain)]
    const connect = (config: Record<string, unknown>) => TestRedisConnection(buildRedisYaml({ database: 0, ...config })).then(() => "connected", () => "failed")
    const defaults = tls.getCACertificates("default")
    try {
        const result: Record<string, string> = {
            "plain server, tls off": await connect({ host: "localhost", port: plainPort }),
            "plain server, tls on": await connect({ host: "localhost", port: plainPort, tls: true }),
            "TLS server, tls off": await connect({ host: "localhost", port: securePort }),
            "TLS server, tls on, untrusted certificate": await connect({ host: "localhost", port: securePort, tls: true }),
        }
        tls.setDefaultCACertificates([...defaults, cert])
        result["TLS server, tls on, trusted certificate"] = await connect({ host: "localhost", port: securePort, tls: true })
        result["TLS server, tls on, trusted certificate for another host name"] = await connect({ host: "127.0.0.1", port: securePort, tls: true })
        return result
    } finally {
        tls.setDefaultCACertificates(defaults)
        secure.close()
        plain.close()
    }
}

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
        redis_yaml: redisYamlCases.map(input => ({ input, result: _.omitBy(buildRedisYaml(input), _.isUndefined) })),
        redis_tls: await checkRedisTls(),
        rds: ["mydb.abc.ap-northeast-1.rds.amazonaws.com", "cluster.cluster-abc.us-east-1.rds.amazonaws.com", "db", "rds.amazonaws.com.example.jp"]
            .map(host => ({ host, rds: IsRdsHost(host) })),
        password: passwords.map(p => ({ length: p.length, alnum: /^[A-Za-z0-9]+$/.test(p) })),
    })
}

run().catch(e => { console.error(e); process.exit(1) })
