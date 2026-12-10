import { join } from "node:path"

import type { ClaimedCompression } from "../../config/types"
import { claimCompression, finalize, markFailed } from "../../db/queries"
import { PRESETS } from "../../ffmpeg/presets"
import { probeDurationSeconds } from "../../ffmpeg/probe"
import { runFfmpeg } from "../../ffmpeg/spawn"
import type { JobProcessor } from "../types"

// "compressions" queue: re-encode the source with the row's preset to H.264 MP4.
export const compressProcessor: JobProcessor<ClaimedCompression> = {
    claim: claimCompression,

    async process({ id, claimed, inputPath, workDir, reportProgress }) {
        // Unknown duration (probe failed, "Duration: N/A") -> no live progress,
        // the client just sees PROCESSING until COMPLETED.
        const durationSeconds = await probeDurationSeconds(inputPath)
        const onEncoded = durationSeconds
            ? (encodedSeconds: number) => reportProgress((encodedSeconds / durationSeconds) * 100)
            : undefined

        const outputPath = join(workDir, "out.mp4")
        await runFfmpeg(inputPath, PRESETS[claimed.preset], outputPath, onEncoded)

        return {
            outputPath,
            outputKey: `compressed/${claimed.userId}/${id}`,
            contentType: "video/mp4",
        }
    },

    finalize: (params) => finalize("compression", params),
    markFailed: (params) => markFailed("compression", params),
    errorMessage: (err) => (err instanceof Error ? err.message : String(err)),
}
