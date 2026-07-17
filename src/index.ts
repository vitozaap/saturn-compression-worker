import { Worker, type Job } from "bullmq"
import { statSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { COMPRESSIONS_QUEUE } from "./config/constants"
import { env } from "./config/env"
import { pool, workerQeueConn, statusQeueConn } from "./db/connections"
import { claimJob, finalize, markFailed } from "./db/queries"
import { publish } from "./db/publisher"
import { downloadToFile, uploadFile } from "./db/s3"
import { PRESETS } from "./ffmpeg/presets"
import { runFfmpeg } from "./ffmpeg/spawn"
import type { JobData, ClaimedJob } from "./config/types"

async function processJob(job: Job<JobData>): Promise<void> {
    const { compressionId } = job.data

    const claimed = (await claimJob(compressionId)) as ClaimedJob | null
    if (!claimed) return
    const { sourceKey, preset, userId } = claimed

    publish(compressionId)

    const inputPath = join(tmpdir(), `${compressionId}-src`)
    const outputPath = join(tmpdir(), `${compressionId}.mp4`)

    try {
        await downloadToFile(sourceKey, inputPath)

        await runFfmpeg(inputPath, PRESETS[preset], outputPath)

        const outputKey = `compressed/${userId}/${compressionId}`
        await uploadFile(outputKey, outputPath)


        const outputSize = BigInt(statSync(outputPath).size)
        await finalize({ compressionId, outputKey, outputSize })
        publish(compressionId)
        
    } catch (err) {
        const attempts = job.opts.attempts ?? 1
        if (job.attemptsMade + 1 >= attempts) {
            // Never let a markFailed/publish error mask the real cause: log it
            // and always rethrow the original err below.
            try {
                const message = err instanceof Error ? err.message : String(err)
                await markFailed({ compressionId, message })
                publish(compressionId)
            } catch (failErr) {
                console.error(`failed to mark ${compressionId} FAILED:`, failErr)
            }
        }
        throw err
    } finally {
        // allSettled: attempt both removals regardless, and never throw out of
        // finally (which would mask the job error).
        await Promise.allSettled([
            rm(inputPath, { force: true }),
            rm(outputPath, { force: true }),
        ])
    }
}

const worker = new Worker<JobData>(COMPRESSIONS_QUEUE, processJob, {
    connection: workerQeueConn,
    concurrency: env.WORKER_CONCURRENCY,
})

worker.on("failed", (job, err) => {
    console.error(`job ${job?.id} failed: ${err.message}`)
})

worker.on("completed", (job) => {
    console.log(`job ${job.id} completed`)
})

// Graceful shutdown: on deploy, Docker sends SIGTERM. worker.close() stops
// pulling new jobs and waits for the in-flight one to finish, so we never kill
// an encode mid-flight (which would leave the row PROCESSING until BullMQ's lock
// expires). Then drain the pg pool and both redis connections (BullMQ does not
// close connections we passed in). The guard makes a second signal a no-op.
let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`${signal} received, shutting down`)
    try {
        await worker.close()
        await pool.end()
        await Promise.allSettled([workerQeueConn.quit(), statusQeueConn.quit()])
    } catch (err) {
        console.error("error during shutdown:", err)
    } finally {
        process.exit(0)
    }
}

process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))
