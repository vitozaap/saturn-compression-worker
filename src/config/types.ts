import type { Preset } from "../ffmpeg/presets"

// BullMQ job payload (contract with the API).
export type JobData = {
    compressionId: string
}

// Row returned by claimJob (columns SELECTed in the guarded UPDATE).
export type ClaimedJob = {
    sourceKey: string
    preset: Preset
    userId: string
}

export type FinalizeParams = {
    compressionId: string
    outputKey: string
    outputSize: bigint
}

export type MarkFailedParams = {
    compressionId: string
    message: string
}
