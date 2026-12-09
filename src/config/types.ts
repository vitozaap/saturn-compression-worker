import type { Preset } from "../ffmpeg/presets"

// BullMQ job payload of the "compressions" queue (contract with the API).
export type CompressionJobData = {
    compressionId: string
}

// Columns every claimed row hands to the job runner (src/jobs/run-job.ts).
export type ClaimedRow = {
    sourceKey: string
    userId: string
}

// Row returned by claimCompression (columns SELECTed in the guarded UPDATE).
export type ClaimedCompression = ClaimedRow & {
    preset: Preset
}

export type FinalizeParams = {
    id: string
    outputKey: string
    outputSize: bigint
}

export type MarkFailedParams = {
    id: string
    message: string
}
