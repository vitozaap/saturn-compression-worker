import type { ClaimedCompression, ClaimedConversion, FinalizeParams, MarkFailedParams } from "../config/types"
import { pool } from "./connections"

// Tables that hold a queued job. They share the columns the worker writes
// (status, "outputKey", "outputSize", "completedAt", error). Table names can't
// be bound as $n parameters, so they are interpolated — safe only because this
// is a closed union, never user input.
export type JobTable = "compression" | "conversion"

// Updates the database saying that the specific Id is being processed
// Also returns sourceKey, preset, userId. Those will be used later
export async function claimCompression(id: string): Promise<ClaimedCompression | null> {
    const command = `
    UPDATE compression
    SET   status      = 'PROCESSING'
    WHERE id          = $1
    AND   status      IN ('QUEUED', 'PROCESSING')
    RETURNING "sourceKey",
              preset,
              "userId"
    `
    const result = await pool.query<ClaimedCompression>(command, [id])
    return result.rows[0] ?? null
}

// Same guarded claim for a conversion; returns what the converter needs.
export async function claimConversion(id: string): Promise<ClaimedConversion | null> {
    const command = `
    UPDATE conversion
    SET   status      = 'PROCESSING'
    WHERE id          = $1
    AND   status      IN ('QUEUED', 'PROCESSING')
    RETURNING "sourceKey",
              "userId",
              "sourceFormat",
              "targetFormat"
    `
    const result = await pool.query<ClaimedConversion>(command, [id])
    return result.rows[0] ?? null
}

// Updates the database saying the jobs is done
export async function finalize(table: JobTable, params: FinalizeParams) {
    const command = `
    UPDATE ${table}
    SET   "outputKey"     = $3,
          "outputSize"    = $2,
          status          = 'COMPLETED',
          "completedAt"   = now()
    WHERE id              = $1
    `
    await pool.query(command, [params.id, params.outputSize.toString(), params.outputKey])
}

// Updates the database saying the job failed for some reason
export async function markFailed(table: JobTable, params: MarkFailedParams) {
    const command = `
    UPDATE ${table}
    SET   status          = 'FAILED',
          error           = $2,
          "completedAt"   = now()
    WHERE id              = $1
    `
    await pool.query(command, [params.id, params.message.slice(0, 2000)]) //Slicing err message, ffmpeg stderr can be really big
}
