import type { FinalizeParams, MarkFailedParams } from "../config/types"
import { pool } from "./connections"

// Updates the database saying that the specific Id is being processed
// Also returns sourceKey, preset, userId. Those will be used later  
export async function claimJob(compressionId: string) {
    const command = `
    UPDATE compression 
    SET   status      = 'PROCESSING' 
    WHERE id          = $1 
    AND   status      IN ('QUEUED', 'PROCESSING') 
    RETURNING "sourceKey",
              preset,
              "userId"
    `
    const result = await pool.query(command, [compressionId])
    return result.rows[0] ?? null
}


// Updates the database saying the jobs is done
export async function finalize(params: FinalizeParams) {
    const command = `
    UPDATE compression
    SET   "outputKey"     = $3,
          "outputSize"    = $2,
          status          = 'COMPLETED',
          "completedAt"   = now()
    WHERE id              = $1
    `
    await pool.query(command, [params.compressionId, params.outputSize.toString(), params.outputKey])
}

// Updates the database saying the job failed for some reason
export async function markFailed(params: MarkFailedParams) {
    const command = `
    UPDATE compression
    SET   status          = 'FAILED',
          error           = $2,
          "completedAt"   = now()
    WHERE id              = $1
    `
    await pool.query(command, [params.compressionId, params.message.slice(0, 2000)]) //Slicing err message, ffmpeg stderr can be really big
}