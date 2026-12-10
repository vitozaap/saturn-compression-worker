import { stat } from "node:fs/promises"
import { join } from "node:path"

import type { ClaimedCompression } from "../../config/types"
import { claimCompression, finalize, markFailed } from "../../db/queries"
import { PRESET_CONFIG, canCopyVideo, copyArgs, encodeArgs, encodeTimeoutMs, isAlreadyLean } from "../../ffmpeg/presets"
import { probeMedia } from "../../ffmpeg/probe"
import { type RunOptions, runFfmpeg } from "../../ffmpeg/spawn"
import { INVALID_MEDIA, MediaError } from "../errors"
import type { JobProcessor } from "../types"

// "compressions" queue: the source -> H.264 MP4 with the row's preset.
//
// Three outcomes, cheapest first:
//   1. fast path: the source is already lean H.264 within the preset's caps ->
//      remux only (video copied), seconds instead of minutes;
//   2. encode with the preset;
//   3. the encode came out >= the source and the source video is copyable ->
//      remux the source instead and deliver whichever file is smaller.
export const compressProcessor: JobProcessor<ClaimedCompression> = {
    claim: claimCompression,

    async process({ id, claimed, inputPath, workDir, reportProgress }) {
        const result = (outputPath: string) => ({
            outputPath,
            outputKey: `compressed/${claimed.userId}/${id}`,
            contentType: "video/mp4",
        })

        // The API only checked the extension; this is the real content check.
        const info = await probeMedia(inputPath)
        if (!info?.video) throw new MediaError(INVALID_MEDIA)

        const cfg = PRESET_CONFIG[claimed.preset]
        // Unknown duration -> no live progress, the client just sees
        // PROCESSING until COMPLETED.
        const durationSeconds = info.durationSeconds
        const progress: RunOptions = durationSeconds
            ? { onProgress: (encoded) => reportProgress((encoded / durationSeconds) * 100) }
            : {}

        const copyPath = join(workDir, "copy.mp4")
        if (isAlreadyLean(cfg, info)) {
            await runFfmpeg(inputPath, copyArgs(cfg, info), copyPath, progress)
            console.log(`compression ${id}: source already lean, remuxed`)
            return result(copyPath)
        }

        const encodedPath = join(workDir, "out.mp4")
        const timeoutMs = encodeTimeoutMs(cfg, info)
        await runFfmpeg(inputPath, encodeArgs(cfg, info), encodedPath, {
            ...progress,
            ...(timeoutMs ? { timeoutMs } : {}),
        })

        const sourceSize = (await stat(inputPath)).size
        const encodedSize = (await stat(encodedPath)).size
        if (encodedSize < sourceSize || !canCopyVideo(cfg, info.video)) return result(encodedPath)

        // The encode didn't shrink it (an already compressed source): remuxing
        // the source is a few seconds more and gives the smaller file.
        await runFfmpeg(inputPath, copyArgs(cfg, info), copyPath)
        const copySize = (await stat(copyPath)).size
        console.log(
            `compression ${id}: encode not smaller than source (${encodedSize} >= ${sourceSize}), remux = ${copySize}`,
        )
        return result(copySize < encodedSize ? copyPath : encodedPath)
    },

    finalize: (params) => finalize("compression", params),
    markFailed: (params) => markFailed("compression", params),
    errorMessage: (err) => (err instanceof Error ? err.message : String(err)),
}
