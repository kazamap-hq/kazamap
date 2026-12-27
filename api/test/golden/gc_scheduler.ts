// Golden test for the periodic cleanup job of the api's queues (UpsertGcScheduler in manager/bullmq.ts).
// Uses only Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15), with a queue name of its own that is removed at the end.
//
// - registering twice leaves one registration and one next run
// - a registration in the old form (add({ repeat }) of BullMQ 5, a hash key) is removed with its next run; other schedulers of the queue are kept
//
//   cd api && npx tsx test/golden/gc_scheduler.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { Queue } from "bullmq"
import IORedis from "ioredis"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const connection = new IORedis(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15", { maxRetriesPerRequest: null })
const { UpsertGcScheduler } = await import("../../src/manager/bullmq")

const PATTERN = "*/30 * * * *"
const OLD_KEY = "c2ffccd9a00213a6cded6e80a23dc8b7"

const queue = new Queue("golden-gc-scheduler", { connection })
const view = async () => ({
    schedulers: (await queue.getJobSchedulers()).map(s => ({ key: s.key, name: s.name, pattern: s.pattern })).sort((a, b) => a.key.localeCompare(b.key)),
    next_runs: (await queue.getJobs(["delayed"])).map(j => ({ name: j.name, scheduler: j.repeatJobKey })).sort((a, b) => String(a.scheduler).localeCompare(String(b.scheduler))),
})

const result: Record<string, unknown> = {}
try {
    await queue.obliterate({ force: true })
    await UpsertGcScheduler(queue, "golden-gc", PATTERN)
    await UpsertGcScheduler(queue, "golden-gc", PATTERN)
    result["registered twice"] = await view()

    // What add("gc", {}, { repeat }) of BullMQ 5 leaves in Redis: the hash key in the set of registrations, its fields, and the next run
    await queue.upsertJobScheduler(OLD_KEY, { pattern: PATTERN }, { name: "gc", data: {} })
    await queue.upsertJobScheduler("sync:golden", { pattern: "0 3 * * *" }, { name: "sync", data: {} })
    result["with an old registration"] = await view()
    await UpsertGcScheduler(queue, "golden-gc", PATTERN)
    result["registered again"] = await view()
} finally {
    await queue.obliterate({ force: true })
    await queue.close()
    await connection.quit()
}
compareGolden(path.join(HERE, "gc_scheduler.golden.json"), result)
process.exit(process.exitCode ?? 0)
