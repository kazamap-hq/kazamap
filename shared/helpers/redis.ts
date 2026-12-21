import redis, { Redis } from "ioredis"
import { AnyObject, RedisOptions } from "../types"
import { RedisClient } from "ioredis/built/connectors/SentinelConnector/types"
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import _ from "ansuko"
import * as yaml from "js-yaml"
import { Get as GetConfig} from "./config"

// Shared Redis client (config from redis in the app config) and small helpers on top of it.
// Every key gets REDIS_PREFIX, so several installs can share one Redis.
let config: RedisOptions | undefined = undefined
let conn: Redis | undefined = undefined

const getConfig = (force:boolean = false):void => {

    if (config && !force) { return }

    config = GetConfig("redis") || undefined
    if (!config) {
        throw new Error(_.jsonStringify({
            position: "REDIS_HELPER",
            reason: "config_not_defined",
        }))
    }
    if (!config.host) {
        config = undefined
        throw new Error(_.jsonStringify({
            position: "REDIS_HELPER",
            reason: "invalid_config"
        }))
    }
}

export const Client = async (): Promise<Redis> => {
    if (!conn) {
        getConfig()
        if (!config) {
            throw new Error(_.jsonStringify({
                position: "REDIS_HELPER",
                reason: "empty_config"
            }))
        }
        conn = new Redis({
            host: config.host,
            port: config.port ?? 6379,
            username: config.username,
            password: config.password,
            db: _.toNumber(config.db) ?? undefined,
            tls: config.tls ? {} : undefined,
        })
    }

    return conn
}

export const ValidConfig = (): boolean => {
    try {
        getConfig()
        return true
    } catch {
        return false
    }
}

// REDIS_PREFIX is added the same way to keys and to patterns (nothing when unset)
const prefix = (): string => process.env.REDIS_PREFIX ?? ""
const withPrefix = (key: string): string => prefix() + key

export const Get = async (key: string): Promise<AnyObject | null> => {
    const client = await Client()
    const context = await client.get(withPrefix(key))
    return _.parseJSON(context)
}

export const Put = async (key: string, value: object, overwrite: boolean | "merge" = true, ttlSec?:number): Promise<void> => {
    const client = await Client()
    // An overwrite does not use the current value, so it is not read (saves a GET round trip on every write)
    const context = overwrite === true ? null : await client.get(withPrefix(key))
    if (context) {
        switch (overwrite) {
            case false:
                throw new Error(_.jsonStringify({
                    position: "REDIS_HELPER",
                    reason: "key_already_exists",
                    context,
                }))
            case "merge":
                value = { ...(_.parseJSON(context)), ...value }
            default:
                break
        }
    }
    if (ttlSec) {
        await client.set(withPrefix(key), _.jsonStringify(value), "EX", ttlSec)
    } else {
        await client.set(withPrefix(key), _.jsonStringify(value))
    }
}
export const Set = (key: string, value: object, ttlSec?: number) => Put(key, value, true, ttlSec)

/** Writes only if the key does not exist (SET NX EX). true if written; false if someone else wrote first, and nothing changes */
export const SetIfAbsent = async (key: string, value: object, ttlSec: number): Promise<boolean> => {
    const client = await Client()
    return (await client.set(withPrefix(key), _.jsonStringify(value), "EX", ttlSec, "NX")) === "OK"
}

export const SetExpire = async (key: string, ttlSec?: number | undefined):Promise<void> => {
    const client = await Client()
    if (ttlSec) {
        await client.expire(withPrefix(key), ttlSec)
    } else {
        await client.persist(withPrefix(key))
    }
}
/**
 * Increments a counter and returns the new value. A missing key starts at 0 with a TTL of ttlSec.
 * The TTL is set on creation and not extended by increments (for fixed-window counting; INCR keeps the TTL).
 * SET NX and INCR are sent together in MULTI, so unlike INCR followed by EXPIRE, no key without a TTL is left behind.
 */
export const Incr = async (key: string, ttlSec: number): Promise<number> => {
    const client = await Client()
    const k = withPrefix(key)
    const results = await client.multi().set(k, 0, "EX", ttlSec, "NX").incr(k).exec()
    const [err, value] = results?.[1] ?? [new Error("EMPTY_RESULT"), null]
    if (err) {
        throw new Error(_.jsonStringify({
            position: "REDIS_HELPER",
            reason: "incr_failed",
            message: err.message,
        }))
    }
    return Number(value)
}

/**
 * Replaces the value and returns the previous one (SET ... GET). It is one command, so concurrent replacements each receive
 * a given previous value exactly once.
 * existing: true replaces only an existing key (otherwise does nothing and returns null). Without ttlSec the old TTL is kept (KEEPTTL).
 * Needs Redis 6.2 or later.
 */
export const Swap = async (key: string, value: object, options: { ttlSec?: number, existing?: boolean } = {}): Promise<AnyObject | null> => {
    const client = await Client()
    const args: (string | number)[] = options.ttlSec ? ["EX", options.ttlSec] : ["KEEPTTL"]
    if (options.existing) { args.push("XX") }
    const old = await client.call("SET", withPrefix(key), _.jsonStringify(value), ...args, "GET") as string | null
    return _.parseJSON(old)
}

/** Adds to a set and sets the set's TTL to ttlSec (extended on every add) */
export const AddMember = async (key: string, member: string, ttlSec: number): Promise<void> => {
    const client = await Client()
    const k = withPrefix(key)
    await client.multi().sadd(k, member).expire(k, ttlSec).exec()
}

/** Members of a set (empty if missing) */
export const Members = async (key: string): Promise<string[]> => {
    const client = await Client()
    return await client.smembers(withPrefix(key))
}

/** Runs a Lua script (EVAL; keys get the prefix). A script runs inside Redis without interruption */
export const Eval = async (script: string, keys: string[], args: (string | number)[]): Promise<unknown> => {
    const client = await Client()
    return await client.eval(script, keys.length, ...keys.map(withPrefix), ...args)
}

export const RemoveExpire = async (key: string) => await SetExpire(key)
export const SetTTl = SetExpire
export const RemoveTtl = RemoveExpire

type SearchFunc = {
    (pattern: string, responseKeyArray: true): Promise<string[] | null>
    (pattern: string, responseKeyArray: undefined | false): Promise<AnyObject[] | null>
}

export const Search:SearchFunc = async (pattern: string, responseKeys: boolean = false):Promise<any> => {
    const keys = await Keys(pattern)

    if (_.isEmpty(keys)) { return null }
    if (responseKeys) { return keys }
    const values = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await Get(k)]))) as AnyObject
    return values
}

/**
 * Keys matching a pattern. KEYS blocks all of Redis until it finishes, so SCAN collects them a little at a time.
 * SCAN may or may not see keys added or removed during the scan, and may return a key twice, so duplicates are removed.
 */
export const Keys = async (pattern?: string, includePrefix:boolean = false): Promise<string[]> => {
    const client = await Client()
    const keys = new globalThis.Set<string>()
    for await (const batch of client.scanStream({ match: withPrefix(pattern ?? "*"), count: 1000 })) {
        for (const k of batch as string[]) { keys.add(includePrefix ? k : k.slice(prefix().length)) }
    }
    return [...keys]
}

// Without glob special characters (* ? [ and the escaping \), the argument is a key itself, not a pattern
const isPattern = (keyOrPattern: string): boolean => /[*?[\\]/.test(keyOrPattern)

/** Keys stay as they are and patterns are expanded with SCAN; both are returned with the prefix */
const resolveKeys = async (keysOrPattern: string | string[] | undefined): Promise<string[]> =>
    _.flatten(await Promise.all(_.castArray(keysOrPattern ?? "*").map(async (p) =>
        isPattern(p) ? await Keys(p, true) : [withPrefix(p)]
    )))

export const Delete = async (keysOrPattern: string | string[]): Promise<number> => {
    const keys = await resolveKeys(keysOrPattern)
    if (_.isEmpty(keys)) { return 0 }
    const client = await Client()
    return await client.del(keys)
}

/** Same as Delete. When omitted, deletes everything (under the prefix) */
export const Clear = async (keysOrPattern?: string | string[]): Promise<number> =>
    await Delete(keysOrPattern ?? "*")

export const Exists = async (keysOrPattern: string | string[]): Promise<number> => {
    const keys = await resolveKeys(keysOrPattern)
    if (_.isEmpty(keys)) { return 0 }
    const client = await Client()
    // Keys expanded from a pattern are not counted if they vanished between SCAN and EXISTS
    return await client.exists(keys)
}

export const Close = async () => {
    if (!conn) { return }
    try {
        if (conn.status === "ready") {
            await conn.quit()
        } else {
            conn.disconnect()
        }
    } finally {
        conn = undefined
    }
}

export const Reload = async () => {
    await Close()
    getConfig(true)
}

/**
 * Calls fn after reconnecting from a lost connection (not on the first connection). Used to register BullMQ repeat jobs and
 * job schedulers again. The bundled Valkey has no volume, so recreating it loses the registrations. With registration only at
 * startup, recreating just redis-app or redis-tile (e.g. docker compose up -d after a new valkey image) would stop cleanup and
 * scheduled runs until the API and tile-server restart. Every registration overwrites the same id, so calling it on each reconnect is safe.
 */
export const OnReconnect = (connection: Redis, label: string, fn: () => Promise<unknown>): void => {
    let down = false
    connection.on("close", () => { down = true })
    connection.on("ready", () => {
        if (!down) { return }
        down = false
        void fn().catch(e => console.warn(`[${label}]`, "failed to register the repeat jobs again after Redis reconnected", e))
    })
}
