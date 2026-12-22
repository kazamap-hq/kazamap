// Golden test for the workers that are stopped before a DB switch, a reload or a restart (manager/pausable_worker.ts of the api and the tile-server).
// Uses only Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15), with queue names of its own that are removed at the end.
//
// - a worker paused with pause(true) while idle takes no job added afterwards (plain BullMQ takes the first one), and takes them after resume
// - pause(true) returns while a job is running; that job finishes and the next one waits for resume
// - a job a paused worker left alone is taken by another worker of the same queue
// - a job whose fetch was on its way at the pause goes back to the queue without running, and runs after resume (not counted as an attempt)
//
//   cd api && npx tsx test/golden/worker_pause.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { type ConnectionOptions, Queue } from "bullmq"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const connection: ConnectionOptions = {
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
    username: redisUrl.username || undefined, password: redisUrl.password || undefined, maxRetriesPerRequest: null,
}

const { PausableWorker: ApiWorker } = await import("../../src/manager/pausable_worker")
const { PausableWorker: TileWorker } = await import("../../../tile-server/src/manager/pausable_worker")

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms))
const waitFor = async (what: string, ok: () => boolean) => {
    const end = Date.now() + 15_000
    while (!ok()) {
        if (Date.now() > end) { throw new Error(`timed out: ${what}`) }
        await sleep(20)
    }
}
/** Long enough for an idle worker to be blocked waiting for a job, and for a job to be taken if it is going to be */
const SETTLE_MS = 500

const withQueue = async <T>(name: string, fn: (queue: Queue) => Promise<T>): Promise<T> => {
    const queue = new Queue(`golden-worker-pause-${name}`, { connection })
    await queue.obliterate({ force: true })
    try { return await fn(queue) } finally {
        await queue.obliterate({ force: true })
        await queue.close()
    }
}

const cases = async (label: string, WorkerClass: typeof ApiWorker) => {
    const [idle, running, other, fetching] = await Promise.all([
        withQueue(`${label}-idle`, async queue => {
            const ran: string[] = []
            const worker = new WorkerClass(queue.name, async job => { ran.push(job.name) }, { connection })
            await worker.waitUntilReady()
            await sleep(SETTLE_MS)
            await worker.pause(true)
            await queue.add("a", {})
            await sleep(SETTLE_MS)
            await queue.add("b", {})
            await sleep(SETTLE_MS)
            const whilePaused = [...ran]
            const waiting = await queue.getWaitingCount()
            worker.resume()
            await waitFor("jobs after resume", () => ran.length === 2)
            await worker.close()
            return { ran_while_paused: whilePaused, waiting_while_paused: waiting, ran_after_resume: ran }
        }),
        withQueue(`${label}-running`, async queue => {
            const done: string[] = []
            let started = false
            let finish = () => {}
            const gate = new Promise<void>(res => { finish = res })
            const worker = new WorkerClass(queue.name, async job => {
                if (job.name === "long") { started = true; await gate }
                done.push(job.name)
            }, { connection })
            await queue.add("long", {})
            await waitFor("the long job", () => started)
            await worker.pause(true)
            const doneAtPause = [...done]
            await queue.add("next", {})
            finish()
            await waitFor("the end of the long job", () => done.length > 0)
            await sleep(SETTLE_MS)
            const whilePaused = [...done]
            worker.resume()
            await waitFor("the next job", () => done.length === 2)
            await worker.close()
            return { done_when_pause_returned: doneAtPause, done_while_paused: whilePaused, done_after_resume: done }
        }),
        withQueue(`${label}-other`, async queue => {
            const ran: string[] = []
            const paused = new WorkerClass(queue.name, async () => { ran.push("paused") }, { connection })
            await paused.waitUntilReady()
            await sleep(SETTLE_MS)
            await paused.pause(true)
            const active = new WorkerClass(queue.name, async () => { ran.push("other") }, { connection })
            await active.waitUntilReady()
            await sleep(SETTLE_MS)
            await queue.add("a", {})
            await waitFor("the other worker", () => ran.length > 0)
            await Promise.all([paused.close(), active.close()])
            return { taken_by: ran }
        }),
        withQueue(`${label}-fetching`, async queue => {
            const ran: { name: string, attempts_made: number }[] = []
            const worker = new WorkerClass(queue.name, async job => { ran.push({ name: job.name, attempts_made: job.attemptsMade }) }, { connection })
            await worker.waitUntilReady()
            // Hold the reply of the fetch that takes the job until after the pause
            let fetched = false
            let reply = () => {}
            const gate = new Promise<void>(res => { reply = res })
            const scripts = (worker as unknown as { scripts: { moveToActive: (...args: unknown[]) => Promise<unknown[]> } }).scripts
            const moveToActive = scripts.moveToActive.bind(scripts)
            scripts.moveToActive = async (...args) => {
                const result = await moveToActive(...args)
                if (result[0] && !fetched) { fetched = true; await gate }
                return result
            }
            await queue.add("a", {})
            await waitFor("the fetch", () => fetched)
            await worker.pause(true)
            reply()
            await sleep(SETTLE_MS)
            const whilePaused = [...ran]
            const { active, failed } = await queue.getJobCounts("active", "failed")
            worker.resume()
            await waitFor("the job after resume", () => ran.length === 1)
            await worker.close()
            return { ran_while_paused: whilePaused, active_while_paused: active, failed_while_paused: failed, ran_after_resume: ran }
        }),
    ])
    return {
        "paused while idle": idle,
        "paused while a job is running": running,
        "another worker of the queue": other,
        "paused while a job is being fetched": fetching,
    }
}

const [api, tileServer] = await Promise.all([cases("api", ApiWorker), cases("tile", TileWorker as unknown as typeof ApiWorker)])
compareGolden(path.join(HERE, "worker_pause.golden.json"), { api, "tile-server": tileServer })
process.exit(process.exitCode ?? 0)
