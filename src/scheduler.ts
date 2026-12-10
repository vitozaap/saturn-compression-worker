import { randomUUID } from "node:crypto"
import { type Job, Worker } from "bullmq"
import type { Redis } from "ioredis"

// One encode per replica, whichever queue it comes from.
//
// Two regular BullMQ Workers (one per queue) would each fetch on their own, so
// a replica could run a compression and a conversion at once on its 2 CPUs.
// Neither in-process workaround holds:
//   - a semaphore inside the processor: the job is already fetched and locked,
//     so it sits "active" behind the local encode while the other replica idles;
//   - pausing the other Worker: a fetch already in flight still moves a job to
//     active after pause() (BullMQ 5.80 doesn't re-check `paused` after the
//     blocking pop), and pause() also stops the stalled checker.
// So jobs are fetched manually (https://docs.bullmq.io/patterns/manually-fetching-jobs):
// each slot asks the queues in turn for a job and only fetches again once the
// current one is done. The Workers are created without a processor; they only
// provide getNextJob and the stalled checker.
//
// What BullMQ still does for us: Job.moveToFailed applies attempts/backoff and
// UnrecoverableError, and the progress/completed/failed/delayed queue events
// the API's SSE listens to are emitted by its Lua scripts, as before.

// Lock TTL set when a job is fetched, renewed every LOCK_MS / 2 while it runs.
// BullMQ's default; the stalled checker moves a job whose lock expired (crashed
// or SIGKILLed replica) back to wait.
const LOCK_MS = 30_000
// Idle wait between rounds when every queue is empty: at most ~1 s of pickup
// latency, one non-blocking fetch per queue per second.
const POLL_MS = 1_000
// Back-off after a Redis error while fetching.
const ERROR_BACKOFF_MS = 5_000

export type QueueHandler = {
    queue: string
    // Runs the job; resolve = completed, throw = failed (BullMQ retries).
    handle: (job: Job) => Promise<void>
}

type Entry = QueueHandler & { worker: Worker }

export type SchedulerOptions = {
    connection: Redis
    // Jobs this replica runs at once, across all queues.
    slots: number
}

export function createScheduler(handlers: QueueHandler[], opts: SchedulerOptions) {
    const entries: Entry[] = handlers.map((h) => {
        const worker = new Worker(h.queue, null, { connection: opts.connection, lockDuration: LOCK_MS })
        // An EventEmitter 'error' without a listener would crash the process.
        worker.on("error", (err) => console.error(`queue ${h.queue} error:`, err))
        return { ...h, worker }
    })

    let stopping = false
    let loops: Promise<void>[] = []
    // Wakes the idle waits up on stop(), so shutdown doesn't wait out a poll.
    const wakers = new Set<() => void>()

    function sleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const wake = () => {
                clearTimeout(timer)
                wakers.delete(wake)
                resolve()
            }
            const timer = setTimeout(wake, ms)
            wakers.add(wake)
        })
    }

    // Round-robin: start each round at the queue after the one that gave the
    // last job, so a busy queue can't starve the other.
    async function fetchNext(start: number): Promise<{ entry: Entry; job: Job; token: string; index: number } | null> {
        for (let i = 0; i < entries.length; i++) {
            const index = (start + i) % entries.length
            const entry = entries[index]
            if (!entry) continue
            const token = randomUUID()
            const job = await entry.worker.getNextJob(token, { block: false })
            if (job) return { entry, job, token, index }
        }
        return null
    }

    async function runOne(entry: Entry, job: Job, token: string): Promise<void> {
        const renew = setInterval(() => {
            job.extendLock(token, LOCK_MS)
                .then((ok) => {
                    if (!ok) console.error(`job ${job.id}: lock lost (stalled?)`)
                })
                .catch((err) => console.error(`job ${job.id}: extendLock failed:`, err))
        }, LOCK_MS / 2)

        try {
            await entry.handle(job)
            await job.moveToCompleted(undefined, token, false)
            console.log(`job ${job.id} completed`)
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err))
            console.error(`job ${job.id} failed: ${error.message}`)
            // Retry/backoff or final failure is decided here by BullMQ.
            await job.moveToFailed(error, token, false)
        } finally {
            clearInterval(renew)
        }
    }

    async function slot(): Promise<void> {
        let start = 0
        while (!stopping) {
            try {
                const next = await fetchNext(start)
                if (!next) {
                    await sleep(POLL_MS)
                    continue
                }
                start = (next.index + 1) % entries.length
                await runOne(next.entry, next.job, next.token)
            } catch (err) {
                // Redis hiccup while fetching, or moveToFinished refused (lock
                // lost). Keep the slot alive; the stalled checker recovers the job.
                console.error("scheduler error:", err)
                if (!stopping) await sleep(ERROR_BACKOFF_MS)
            }
        }
    }

    return {
        async start(): Promise<void> {
            await Promise.all(entries.map((e) => e.worker.startStalledCheckTimer()))
            loops = Array.from({ length: opts.slots }, () => slot())
        },

        // Stops fetching, waits for the jobs in flight, then closes the Workers
        // (which do not close the connection we passed in).
        async stop(): Promise<void> {
            stopping = true
            for (const wake of wakers) wake()
            await Promise.all(loops)
            await Promise.all(entries.map((e) => e.worker.close()))
        },
    }
}
