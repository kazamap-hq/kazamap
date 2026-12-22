// Parses connection strings for setup. Kept in shared so the API (builtins, connection test, handing over to tile-server) and
// the web UI (pasting a connection string) read them the same way. Must not depend on Node APIs (the web UI reads it too).
// Also generates passwords and checks new passwords for setup.

import { parse } from "pg-connection-string"
import type { DBOptions } from "../types"

export interface DbUrlParts {
    host: string
    port: number
    user?: string
    password?: string
    database: string
    /** From sslmode or ssl. Absent when neither is written */
    ssl?: DBOptions["ssl"]
}

export interface RedisUrlParts {
    host: string
    port: number
    user?: string
    password?: string
    database: number
    /** true for rediss://. Absent for redis:// */
    tls?: true
}

const DB_PROTOCOLS = ["postgres:", "postgresql:"]
const REDIS_PROTOCOLS = ["redis:", "rediss:"]

/**
 * SECURITY (local file read): parameters that make the server read files (pg-connection-string reads the sslcert, sslkey and
 * sslrootcert paths with fs). Connection strings come from the user, so they are stripped before parsing; otherwise parsing on
 * the API could read any file on the server. pg-connection-string decodes parameter names (`ssl%63ert` is sslcert), so names are
 * compared after the same decoding, and ParseDbUrl gives up if parse() would still see one of them.
 * When changing: keep them stripped before parse(), compared by decoded name, with the fail-closed check in ParseDbUrl.
 * sslmode is stripped too because SSL_MODES below maps it (pg's own reading verifies certificates even for require).
 */
const STRIPPED_PARAMS = ["sslcert", "sslkey", "sslrootcert", "sslmode"]

/**
 * sslmode -> ssl, with the same meaning as libpq.
 * require only encrypts and does not verify the certificate (the RDS CA is not in Node's default CAs, so verifying would fail on RDS).
 * To verify, use verify-ca or verify-full and pass the CA with ssl.ca in the YAML.
 * allow and prefer write nothing (plain text is tried), because pg cannot fall back to plain text.
 */
const SSL_MODES: Record<string, DBOptions["ssl"] | undefined> = {
    disable: false,
    allow: undefined,
    prefer: undefined,
    require: { rejectUnauthorized: false },
    "no-verify": { rejectUnauthorized: false },
    "verify-ca": true,
    "verify-full": true,
}

const protocolOf = (raw: string) => raw.match(/^([a-z][a-z0-9+.-]*:)\/\//i)?.[1].toLowerCase()

const toPort = (raw: unknown, fallback: number) => {
    const port = Number(raw)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback
}

/**
 * Name and value of one `name=value` piece of a query, decoded the way URLSearchParams decodes them (which is how
 * pg-connection-string reads parameters: `ssl%63ert` and `sslcert` are the same name to it).
 */
const decodeParam = (piece: string): [string, string] => [...new URLSearchParams(piece)][0] ?? ["", ""]

/** Value of a query parameter (the last one). Read as a string, because some connection strings are not valid URLs */
const queryParam = (raw: string, name: string) => {
    const query = raw.split("?")[1]?.split("#")[0] ?? ""
    return query.split("&").map(decodeParam).filter(([key]) => key === name).at(-1)?.[1]
}

const stripParams = (raw: string, names: string[]) => {
    const [head, ...rest] = raw.split("?")
    if (!rest.length) { return raw }
    const query = rest.join("?").split("&").filter(p => p && !names.includes(decodeParam(p)[0]))
    return query.length ? `${head}?${query.join("&")}` : head
}

/**
 * Query parameter names as pg-connection-string's parse() will see them (the same space fix-up and URL parsing, including the
 * retry with a dummy host). Undefined if the URL cannot be read (parse() would throw too).
 */
const parsedParamNames = (str: string): string[] | undefined => {
    const text = / |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(str) ? encodeURI(str).replace(/%25(\d\d)/g, "%$1") : str
    for (const candidate of [text, text.replace("@/", "@___DUMMY___/")]) {
        try {
            return [...new URL(candidate, "postgres://base").searchParams.keys()]
        } catch { /* try the next form */ }
    }
    return undefined
}

/**
 * Splits a PostgreSQL connection string (postgres://user:pass@host:5432/db?sslmode=require). Returns undefined if unreadable.
 * Parsing is the same as pg (pg-connection-string), except that sslmode is mapped to ssl with libpq's meaning.
 */
export const ParseDbUrl = (raw: string | undefined | null): DbUrlParts | undefined => {
    const text = raw?.trim()
    if (!text || !DB_PROTOCOLS.includes(protocolOf(text) ?? "")) { return undefined }
    const stripped = stripParams(text, STRIPPED_PARAMS)
    // Fail closed: if any stripped name would still reach parse() (an encoding stripParams did not foresee), do not parse at all
    const names = parsedParamNames(stripped)
    if (!names || names.some(n => STRIPPED_PARAMS.includes(n))) { return undefined }
    let parsed: ReturnType<typeof parse>
    try {
        parsed = parse(stripped)
    } catch {
        return undefined
    }
    if (!parsed.host || !parsed.database) { return undefined }

    const sslmode = queryParam(text, "sslmode")
    const ssl = sslmode !== undefined && sslmode in SSL_MODES ? SSL_MODES[sslmode] : parsed.ssl
    return {
        host: parsed.host,
        port: toPort(parsed.port, 5432),
        user: parsed.user || undefined,
        password: parsed.password || undefined,
        database: parsed.database,
        ...(ssl === undefined ? {} : { ssl: ssl as DBOptions["ssl"] }),
    }
}

/** Splits a Redis connection string (redis://user:pass@host:6379/0, or rediss:// for TLS). Returns undefined if unreadable */
export const ParseRedisUrl = (raw: string | undefined | null): RedisUrlParts | undefined => {
    const text = raw?.trim()
    const protocol = text ? protocolOf(text) : undefined
    if (!text || !protocol || !REDIS_PROTOCOLS.includes(protocol)) { return undefined }
    let url: URL
    let user: string
    let password: string
    try {
        url = new URL(text)
        // Throws when a "%" is not percent-encoded (e.g. a password written as it is), which new URL accepts
        user = decodeURIComponent(url.username)
        password = decodeURIComponent(url.password)
    } catch {
        return undefined
    }
    if (!url.hostname) { return undefined }
    const database = Number(url.pathname.slice(1) || 0)
    return {
        host: url.hostname,
        port: toPort(url.port, 6379),
        user: user || undefined,
        password: password || undefined,
        database: Number.isInteger(database) && database >= 0 ? database : 0,
        ...(protocol === "rediss:" ? { tls: true } : {}),
    }
}

/** Whether the host is RDS (including Aurora). RDS has rds.force_ssl on by default since PG15, so SSL is on by default */
export const IsRdsHost = (host: string | undefined | null) => !!host && /\.rds\.amazonaws\.com$/i.test(host.trim())

/**
 * Whether the host is an RDS Proxy endpoint (<name>.proxy-<id>.<region>.rds.amazonaws.com). RDS Proxy certificates are issued by
 * Amazon Trust Services (ACM) and cannot be verified with the RDS CA bundle (Node's built-in CAs verify them).
 */
export const IsRdsProxyHost = (host: string | undefined | null) => !!host && /\.proxy-[a-z0-9]+\.[a-z0-9-]+\.rds\.amazonaws\.com$/i.test(host.trim())

/** ssl set for RDS (encryption only; to verify, write the RDS CA in ssl.ca in the YAML) */
export const RDS_DEFAULT_SSL: DBOptions["ssl"] = { rejectUnauthorized: false }

/** Characters for generated passwords (letters and digits; no escaping needed in connection strings) */
const PASSWORD_CHARSET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

/**
 * Random password (PASSWORD_CHARSET only). Used by the API (initial password of the bundled database) and the web UI
 * (generating the app user's password). Uses Web Crypto (globalThis.crypto on Node 19+). Bytes beyond the last multiple of the
 * charset size are discarded so that characters are not biased.
 */
export const GeneratePassword = (length = 24): string => {
    const limit = 256 - (256 % PASSWORD_CHARSET.length)
    let out = ""
    while (out.length < length) {
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(length * 2))
        for (const b of bytes) {
            if (b < limit && out.length < length) { out += PASSWORD_CHARSET[b % PASSWORD_CHARSET.length] }
        }
    }
    return out
}

/**
 * Placeholder meaning "the API generates it when running" (put in db's su_new_password). GET /setup/builtins returns it and POST /setup
 * replaces it with a GeneratePassword value. GeneratePassword never produces `<` or `>`, so it cannot be mistaken for a generated value.
 * POST /setup/check checks with the placeholder as is (assuming it will be generated).
 */
export const GENERATE_PASSWORD = "<generate>"

/** Minimum length of the admin user's new password (bundled database; 12, same as the API's DEFAULT_MIN_LENGTH) */
export const ADMIN_PASSWORD_MIN_LENGTH = 12

/**
 * SECURITY (secrets): whether the value can be the bundled database admin user's new password. Printable ASCII without spaces only:
 * the API turns it into a SCRAM verifier (ScramVerifier in shared/helpers/owner_role.ts) for ALTER ROLE. Other characters cannot be
 * made into a verifier and would send the plain password to the server, so they are rejected.
 */
export const IsValidAdminPassword = (password: unknown): boolean =>
    typeof password === "string" && password.length >= ADMIN_PASSWORD_MIN_LENGTH && /^[\x21-\x7e]+$/.test(password)

/**
 * SECURITY (secrets): whether the value can be the password of the app user created by setup (CREATE ROLE ... LOGIN PASSWORD).
 * Like the admin user's new password, printable ASCII without spaces only (it is sent as a verifier; other characters would send
 * the plain password to the server). Length is not checked.
 */
export const IsValidNewUserPassword = (password: unknown): boolean =>
    typeof password === "string" && /^[\x21-\x7e]+$/.test(password)
