import type { Preset } from "../ffmpeg/presets"

// BullMQ job payload of the "compressions" queue (contract with the API).
export type CompressionJobData = {
    compressionId: string
}

// BullMQ job payload of the "conversions" queue (contract with the API).
export type ConversionJobData = {
    conversionId: string
}

// The API's MediaFormat enum (Prisma); pg returns enum values as text.
export type MediaFormat =
    | "MP4"
    | "MOV"
    | "WEBM"
    | "MKV"
    | "AVI"
    | "GIF"
    | "JPG"
    | "PNG"
    | "WEBP"
    | "HEIC"
    | "AVIF"
    | "MP3"
    | "M4A"
    | "WAV"

// Columns every claimed row hands to the job runner (src/jobs/run-job.ts).
export type ClaimedRow = {
    sourceKey: string
    userId: string
}

// Row returned by claimCompression (columns SELECTed in the guarded UPDATE).
export type ClaimedCompression = ClaimedRow & {
    preset: Preset
}

// Row returned by claimConversion. The API validated the pair against its
// conversion matrix before enqueueing.
export type ClaimedConversion = ClaimedRow & {
    sourceFormat: MediaFormat
    targetFormat: MediaFormat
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
