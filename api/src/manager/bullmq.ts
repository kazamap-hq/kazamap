import { Queue } from "bullmq"
import IORedis from "ioredis"
import _ from "ansuko"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { RedisOptions } from "kazamap-shared/types"

/**
 * Opens a new connection for BullMQ. It is separate from shared/helpers/redis.ts because BullMQ needs maxRetriesPerRequest: null.
 * redis.yaml is the API Redis (redis-app). It does not exist before setup, so callers must check RedisValidConfig() first.
 * One connection per queue; it is closed by that queue's Close (the owner manages the connection lifecycle).
 */
export const NewBullMQConnection = (position: string): IORedis => {
    const config = ConfigGet<RedisOptions>("redis")
    if (!config) {
        throw new Error(_.jsonStringify({
            position,
            reason: "redis_config_not_defined",
        }))
    }
    return new IORedis({
        host: config.host,
        port: config.port ?? 6379,
        username: config.username,
        password: config.password,
        db: _.toNumber(config.db) ?? undefined,
        tls: config.tls ? {} : undefined,
        maxRetriesPerRequest: null,
    })
}

/** Key of a registration made with `add({ repeat })` (BullMQ 5): a hash, whereas a job scheduler's key is its id */
const REPEAT_HASH_KEY_RE = /^[0-9a-f]{32}$/

/**
 * Registers a queue's periodic cleanup job ("gc") as a job scheduler. The same id overwrites, so restarting the process does not register it twice.
 * Registrations in the old form (`add({ repeat })`) would keep running next to it, so they are removed.
 */
export const UpsertGcScheduler = async (queue: Queue, id: string, pattern: string): Promise<void> => {
    await queue.upsertJobScheduler(id, { pattern }, { name: "gc", data: {}, opts: { removeOnComplete: true, removeOnFail: 50 } })
    for (const s of await queue.getJobSchedulers()) {
        if (s.name === "gc" && REPEAT_HASH_KEY_RE.test(s.key)) { await queue.removeJobScheduler(s.key) }
    }
}
