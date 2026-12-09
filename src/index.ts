import type { Job } from "bullmq"

import { COMPRESSIONS_QUEUE, CONVERSIONS_QUEUE } from "./config/constants"
import { env } from "./config/env"
import type { CompressionJobData, ConversionJobData } from "./config/types"
import { pool, workerQeueConn } from "./db/connections"
import { compressProcessor } from "./jobs/compress/processor"
import { convertProcessor } from "./jobs/convert/processor"
import { runJob } from "./jobs/run-job"
import { createScheduler } from "./scheduler"

// Every queue this replica consumes; the scheduler runs one job at a time
// across all of them (env.WORKER_CONCURRENCY slots).
const scheduler = createScheduler(
    [
        {
            queue: COMPRESSIONS_QUEUE,
            handle: (job: Job<CompressionJobData>) => runJob(job, job.data.compressionId, compressProcessor),
        },
        {
            queue: CONVERSIONS_QUEUE,
            handle: (job: Job<ConversionJobData>) => runJob(job, job.data.conversionId, convertProcessor),
        },
    ],
    { connection: workerQeueConn, slots: env.WORKER_CONCURRENCY },
)

scheduler.start().catch((err) => {
    console.error("failed to start the scheduler:", err)
    process.exit(1)
})

// Graceful shutdown: on deploy, Docker sends SIGTERM. scheduler.stop() stops
// fetching new jobs and waits for the in-flight one to finish, so we never kill
// an encode mid-flight (which would leave the row PROCESSING until BullMQ's lock
// expires). Then drain the pg pool and the redis connection (BullMQ does not
// close connections we passed in). The guard makes a second signal a no-op.
let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`${signal} received, shutting down`)
    try {
        await scheduler.stop()
        await pool.end()
        await workerQeueConn.quit().catch(() => {})
    } catch (err) {
        console.error("error during shutdown:", err)
    } finally {
        process.exit(0)
    }
}

process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))
