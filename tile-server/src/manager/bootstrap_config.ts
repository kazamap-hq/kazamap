import _ from "ansuko"
import { ConfigKeyStartupProblem, ConfigSecretEncryption, Get as ConfigGet, Put as ConfigPut, SetPlainSecretHint } from "kazamap-shared/helpers/config"
import { IsPublicSchema, IsReservedSchemaName } from "kazamap-shared/helpers/owner_role"
import { TileSystemSchemaTooLong } from "kazamap-shared/helpers/schema_acl"
import { ParseRedisUrl } from "kazamap-shared/setup/connection"
import { DBOptions } from "kazamap-shared/types"

// Builds CONFIG_DIR/{db,redis}.yaml from DATABASE_URL / REDIS_URL at startup (tile-server has no interactive setup screen).
// Also checks the config encryption key and the system schema name before anything connects.
//
// tile-server's own schema name, independent of the API's system_schema/system_prefix.
// TILE_SERVER_SYSTEM_SCHEMA overrides it from the stack; this default is used when it is not set.
const DEFAULT_SYSTEM_SCHEMA = "kazamap_tile"

/**
 * With DATABASE_SSL_CA (the CA PEM text; on ECS passed from SSM secrets), TLS verified against that CA.
 * Otherwise DATABASE_SSL=true gives TLS verified against Node's default CAs (the RDS CA is not in the image, so pass it for RDS).
 * A one-line PEM with newlines written as the two characters \n (.env and the like) is turned back into newlines
 * (a PEM body never contains a backslash).
 */
const databaseSsl = (): DBOptions["ssl"] => {
    const ca = _.trim(process.env.DATABASE_SSL_CA).replace(/\\n/g, "\n")
    if (ca) { return { ca } }
    return process.env.DATABASE_SSL === "true" || undefined
}

/** Normalizes ssl for comparison (ignores whitespace and newlines around ca) */
const normalizeSsl = (ssl: unknown) => _.isPlainObject(ssl) ? { ...(ssl as object), ca: _.trim((ssl as { ca?: string }).ca) } : ssl === true || ssl === "true"

/**
 * Existing db.yaml / redis.yaml are not rebuilt from env (BootstrapConfig below), so warn when the TLS settings in env differ
 * from the yaml. Otherwise, with a kept config directory, adding DATABASE_SSL_CA later, swapping the CA or switching to
 * rediss:// would silently have no effect.
 */
const warnTlsMismatch = (db: unknown, redis: unknown) => {
    const envSsl = databaseSsl()
    if (db && !_.isNil(envSsl) && !_.isEqual(normalizeSsl(envSsl), normalizeSsl((db as { ssl?: unknown }).ssl))) {
        console.warn("[CONFIG]", "DATABASE_SSL_CA / DATABASE_SSL differ from ssl in the existing db.yaml, which is used as is; delete db.yaml to recreate it from the environment, or edit its ssl")
    }
    const envRedis = ParseRedisUrl(process.env.REDIS_URL)
    if (redis && process.env.REDIS_URL && !envRedis) {
        console.warn("[CONFIG]", `${REDIS_URL_UNREADABLE}; the existing redis.yaml is used as is`)
    }
    if (redis && envRedis && Boolean(envRedis.tls) !== Boolean((redis as { tls?: unknown }).tls)) {
        console.warn("[CONFIG]", "REDIS_URL (redis:// or rediss://) differs from tls in the existing redis.yaml, which is used as is; delete redis.yaml to recreate it from the environment, or edit its tls")
    }
}

const parseDatabaseUrl = (raw: string) => {
    const url = new URL(raw)
    return {
        host: url.hostname,
        port: url.port ? Number(url.port) : 5432,
        user: decodeURIComponent(url.username),
        password: url.password ? decodeURIComponent(url.password) : undefined,
        database: url.pathname.replace(/^\//, ""),
        ssl: databaseSsl(),
    }
}

/** Names the variable, never the value (it can hold a password) */
const REDIS_URL_UNREADABLE = "REDIS_URL cannot be read as redis://user:password@host:port/db (percent-encode special characters in the password, e.g. % as %25)"

/** redis.yaml from REDIS_URL. Throws when it cannot be read */
const redisConfigOf = (raw: string) => {
    const url = ParseRedisUrl(raw)
    if (!url) { throw new Error(REDIS_URL_UNREADABLE) }
    return {
        host: url.host,
        port: url.port,
        username: url.user,
        password: url.password,
        db: url.database || undefined,
        // rediss:// means TLS (ElastiCache in-transit encryption; its certificate is from a public CA, so Node's default CAs verify it)
        tls: url.tls,
    }
}

// The fix shown with the warning about plain secrets in config files. tile-server has no system settings screen, so db.yaml and
// redis.yaml are encrypted with config rekey --resume (which creates the key if missing). There is no way to write servers.yaml
// encrypted, so for it only ${KZ_ENV_...} is suggested.
SetPlainSecretHint(key => key === "servers"
    ? "Write ${KZ_ENV_...} instead (the tile-server does not encrypt servers.yaml)."
    : "Run `kazamap-tile config rekey --resume --yes` to encrypt them, or write ${KZ_ENV_...} instead.")

/**
 * Creates CONFIG_DIR/{db,redis}.yaml from DATABASE_URL / REDIS_URL.
 *
 * The API builds db.yaml interactively on its setup screen, but tile-server is meant to start on its own with docker compose
 * and has no interactive step, so env is turned into yaml at every start and shared/helpers/db and redis work unchanged.
 * Existing db.yaml / redis.yaml are never overwritten (manual settings win).
 *
 * Without DATABASE_URL it returns without doing anything (no throw), so tile-server can start without connection details
 * and get db.yaml later from `POST /setup`. SetupGateway decides whether setup is still needed.
 *
 * `redis: false` skips redis.yaml (for migrate.ts, which does not use Redis; app.ts creates redis.yaml at startup).
 */
export const BootstrapConfig = ({ redis = true }: { redis?: boolean } = {}): void => {
    // SECURITY (config secrets): when secrets are encrypted (db.yaml says so, or TILE_SERVER_ENCRYPT_SECRETS asks to write it
    // encrypted from DATABASE_URL), refuse to start if the key is missing (KZ_CONFIG_KEY_AUTOGEN=off) or unreadable.
    // The app, migrate and CLI entry points all pass through here.
    const keyProblem = ConfigKeyStartupProblem(process.env.TILE_SERVER_ENCRYPT_SECRETS === "true" || ConfigSecretEncryption())
    if (keyProblem) {
        console.error("[CONFIG]", keyProblem)
        process.exit(1)
    }
    const systemSchema = _.trim(process.env.TILE_SERVER_SYSTEM_SCHEMA) || DEFAULT_SYSTEM_SCHEMA
    warnTlsMismatch(ConfigGet("db"), redis && ConfigGet("redis"))
    if (!ConfigGet("db") && process.env.DATABASE_URL) {
        // SECURITY (identifiers): public and reserved names are not allowed, as in POST /setup. db.yaml is not created and
        // tile-server starts unconfigured. When changing: keep this check in step with POST /setup.
        if (IsPublicSchema(systemSchema) || IsReservedSchemaName(systemSchema)) {
            console.error("[SECURITY]", "TILE_SERVER_SYSTEM_SCHEMA must not be public, $user, information_schema or a pg_ name, and must not contain quotes, $, %, backslash, backquote or control characters; db.yaml was not created from DATABASE_URL")
        } else if (TileSystemSchemaTooLong(systemSchema)) {
            // The cache table schema (name + _cache) must fit the identifier length limit, as in POST /setup
            console.error("[CONFIG]", `TILE_SERVER_SYSTEM_SCHEMA: ${TileSystemSchemaTooLong(systemSchema)}; db.yaml was not created from DATABASE_URL`)
        } else {
            ConfigPut("db", {
                ...parseDatabaseUrl(process.env.DATABASE_URL),
                system_schema: systemSchema,
                system_prefix: "",
                // Secret encryption when running standalone. Once written to db.yaml, later Puts encrypt as well
                ...(process.env.TILE_SERVER_ENCRYPT_SECRETS === "true" ? { encrypt_secrets: true } : {}),
            })
        }
    }

    if (redis && !ConfigGet("redis") && process.env.REDIS_URL) {
        ConfigPut("redis", redisConfigOf(process.env.REDIS_URL))
    }
}
