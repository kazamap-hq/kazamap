import { CheckConfigFunc, SetupFunc } from "./type";
import _ from "ansuko";
import { Redis } from "ioredis";
import { AnyObject, RedisOptions } from "kazamap-shared/types";
import type { BuiltinRedisTarget } from "kazamap-shared/types/setup";
import { ParseRedisUrl } from "kazamap-shared/setup/connection";
import { WriteConfig } from "./write_config";

// Redis section of the setup: checks the connection and writes redis.yaml.
/** Wait for the connection test (ms). Kept short so an unreachable server does not make the setup look stuck. */
const CONNECT_TIMEOUT_MS = 5000

/**
 * The shape written to redis.yaml (Client in shared/helpers/redis.ts connects with it). Used for both the connection test and the write.
 */
export const buildRedisYaml = (config: AnyObject): RedisOptions => ({
    host: config.host,
    port: _.toNumber(config.port) ?? 6379,
    username: _.valueOr(config.user, undefined),
    password: _.valueOr(config.password, undefined),
    // GET /setup/builtins passes it as database
    db: _.toNumber(config.db ?? config.database) ?? undefined,
    // Kept as written (the clients connect with TLS whenever it is truthy); off is not written
    tls: config.tls || undefined,
})

/**
 * Where the bundled Redis is, for the settings screen. Undefined when BUILTIN_REDIS_INTERNAL_URL is missing or unreadable.
 * SECURITY (secrets): the password in the URL is not returned, only whether there is one. When changing: keep it that way.
 */
export const BuiltinRedis = (): BuiltinRedisTarget | undefined => {
    const parsed = ParseRedisUrl(process.env.BUILTIN_REDIS_INTERNAL_URL)
    if (!parsed) { return undefined }
    const { password, user, tls, ...target } = parsed
    return { ...target, ...(user ? { user } : {}), ...(tls ? { tls } : {}), ...(password ? { has_password: true } : {}) }
}

/** Connects and checks that PING answers. Throws otherwise. Does not reconnect. */
export const TestRedisConnection = async (options: RedisOptions): Promise<void> => {
    const client = new Redis({
        ...options,
        tls: options.tls ? {} : undefined,
        lazyConnect: true,
        connectTimeout: CONNECT_TIMEOUT_MS,
        maxRetriesPerRequest: 0,
        enableOfflineQueue: false,
        retryStrategy: () => null,
    })
    // Failures come through the connect() rejection (without an error listener, ioredis logs an Unhandled error)
    client.on("error", () => { })
    try {
        await client.connect()
        await client.ping()
    } finally {
        client.disconnect()
    }
}

/** Checks the redis section, including that the server it is about to write is actually reachable. */
export const CheckRedisConfig: CheckConfigFunc = async (config) => {

    if (!config) { return "system_error" }
    if (!config.host) { return "invalid_parameter" }

    // Before saving, check that the server about to be written is actually reachable
    try {
        await TestRedisConnection(buildRedisYaml(config))
    } catch (e) {
        console.error("SETUP", "Check Redis Config: connect error", e)
        return "REDIS_CONNECT_ERROR"
    }

    return true
}

/** Writes redis.yaml. */
export const UpdateRedisConfig: SetupFunc = async (callback, config, options) => {

    const data = buildRedisYaml(config)

    try {
        // The connection is made at process start, so a change takes effect after a restart
        WriteConfig("redis.yaml", data, options?.overwrite, options?.encryptSecrets)
        return true
    } catch (e) {
        console.error("SETUP", "Redis Config write error", e)
        return "update_config_error"
    }
}

export const InitialRedis: SetupFunc = async (callback) => {
    // TODO: initialization, if ever needed
    return true
}

export const UpdateRedis: SetupFunc = async (callback) => {
    // TODO: update steps, if ever needed
    return true
}

export const CheckRedis: SetupFunc = async (callback) => {
    // TODO: check the connection and writes
    return true
}