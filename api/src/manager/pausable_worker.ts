import { DelayedError, Job, RedisClient, Worker } from "bullmq"

/**
 * A BullMQ worker that takes no job once it is paused. Use it for workers stopped with pause(true).
 * BullMQ checks `paused` before it blocks waiting for a job but not after, so an idle worker paused with pause(true) still takes the
 * first job added afterwards. pause() without true avoids it but waits for running jobs, which the callers do themselves (with a limit and a cancel).
 * A pause can also fall between asking Redis for a job and its reply, when the callers do not see the job as running yet. Such a job goes back to the queue.
 * The job stays in the queue. The wake-up signal is used up, so this or another worker takes it within BullMQ's drainDelay (5 seconds).
 * Same as tile-server/src/manager/pausable_worker.ts.
 */
export class PausableWorker<D = unknown, R = unknown, N extends string = string> extends Worker<D, R, N> {
    protected async moveToActive(client: RedisClient, token: string, name?: string): Promise<Job<D, R, N>> {
        // BullMQ treats undefined as "no job" (the type does not say so)
        if (this.paused) { return undefined as never }
        return super.moveToActive(client, token, name)
    }

    protected async callProcessJob(job: Job<D, R, N>, token: string, signal?: AbortSignal): Promise<R> {
        if (this.paused) {
            await job.moveToDelayed(Date.now(), token)
            throw new DelayedError()
        }
        return super.callProcessJob(job, token, signal)
    }
}
