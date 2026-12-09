import { type Job, UnrecoverableError } from "bullmq"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ClaimedRow } from "../config/types"
import { downloadToFile, uploadFile } from "../db/s3"
import { createProgressReporter } from "../progress"
import type { JobProcessor } from "./types"

// Status reaches the API's SSE through BullMQ's own queue events — no pub/sub.
// The contract that makes that work:
//   - progress: job.updateProgress(n) right after the claim (that is what flips
//     the client to PROCESSING), then during the encode.
//   - completed/failed: BullMQ emits them when this function returns/throws, so
//     the row must already hold the final state by then (finalize/markFailed
//     run BEFORE returning/rethrowing).
export async function runJob<C extends ClaimedRow>(job: Job, id: string, processor: JobProcessor<C>): Promise<void> {
    const claimed = await processor.claim(id)
    if (!claimed) return

    const reportProgress = createProgressReporter(job)
    reportProgress(0)

    let workDir: string | undefined
    try {
        // One dir per job: the processor picks the output name (extension
        // included) and the cleanup below removes everything in one go.
        workDir = await mkdtemp(join(tmpdir(), `${id}-`))
        const inputPath = join(workDir, "src")

        await downloadToFile(claimed.sourceKey, inputPath)

        const { outputPath, outputKey, contentType } = await processor.process({
            id,
            claimed,
            inputPath,
            workDir,
            reportProgress,
        })

        await uploadFile(outputKey, outputPath, contentType)

        const outputSize = BigInt((await stat(outputPath)).size)
        await processor.finalize({ id, outputKey, outputSize })
    } catch (err) {
        if (isFinalAttempt(job, err)) {
            // Never let a markFailed error mask the real cause: log it and
            // always rethrow the original err below.
            try {
                await processor.markFailed({ id, message: processor.errorMessage(err) })
            } catch (failErr) {
                console.error(`failed to mark ${id} FAILED:`, failErr)
            }
        }
        throw err
    } finally {
        // Never throw out of finally (which would mask the job error).
        if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
}

// BullMQ won't retry after this attempt: either it was the last one, or the
// error is an UnrecoverableError (moved straight to failed, attempts ignored).
function isFinalAttempt(job: Job, err: unknown): boolean {
    if (err instanceof UnrecoverableError) return true
    const attempts = job.opts.attempts ?? 1
    return job.attemptsMade + 1 >= attempts
}
