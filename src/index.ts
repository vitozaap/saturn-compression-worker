import { Worker } from "bullmq"

import { COMPRESSIONS_QUEUE } from "./config/constants"
import { env } from "./config/env"
import type { CompressionJobData } from "./config/types"
import { pool, workerQeueConn } from "./db/connections"
import { compressProcessor } from "./jobs/compress/processor"
import { runJob } from "./jobs/run-job"

const worker = new Worker<CompressionJobData>(
    COMPRESSIONS_QUEUE,
    (job) => runJob(job, job.data.compressionId, compressProcessor),
    {
        connection: workerQeueConn,
        concurrency: env.WORKER_CONCURRENCY,
    },
)

worker.on("failed", (job, err) => {
    console.error(`job ${job?.id} failed: ${err.message}`)
})

worker.on("completed", (job) => {
    console.log(`job ${job.id} completed`)
})

// Graceful shutdown: on deploy, Docker sends SIGTERM. worker.close() stops
// pulling new jobs and waits for the in-flight one to finish, so we never kill
// an encode mid-flight (which would leave the row PROCESSING until BullMQ's lock
// expires). Then drain the pg pool and the redis connection (BullMQ does not
// close connections we passed in). The guard makes a second signal a no-op.
let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`${signal} received, shutting down`)
    try {
        await worker.close()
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
