import { join } from "node:path"
import { UnrecoverableError } from "bullmq"

import type { ClaimedConversion } from "../../config/types"
import { claimConversion, finalize, markFailed } from "../../db/queries"
import { probeMedia } from "../../ffmpeg/probe"
import { runFfmpeg } from "../../ffmpeg/spawn"
import type { JobProcessor } from "../types"
import { recipeFor } from "./recipes"

// Problems with the file itself: retrying can't help, so it is an
// UnrecoverableError (BullMQ skips the remaining attempts and the runner marks
// the row FAILED right away). The message is shown to the user as is.
export class MediaError extends UnrecoverableError {}

const INVALID_MEDIA = "O arquivo não é uma mídia válida."
const NO_AUDIO = "O vídeo não tem áudio."
// Anything else (ffmpeg crash, R2, timeout): the user gets this, the real
// error (ffmpeg stderr included) goes to the logs.
const GENERIC_FAILURE = "Falha ao converter o arquivo."

// "conversions" queue: source -> targetFormat, one file per job.
export const convertProcessor: JobProcessor<ClaimedConversion> = {
    claim: claimConversion,

    async process({ id, claimed, inputPath, workDir, reportProgress }) {
        const recipe = recipeFor(claimed.targetFormat)
        if (!recipe) {
            throw new UnrecoverableError(`no recipe for ${claimed.sourceFormat} -> ${claimed.targetFormat}`)
        }

        // The API only checked the extension; this is the real content check.
        const info = await probeMedia(inputPath)
        if (!info || (!info.hasVideo && !info.hasAudio)) throw new MediaError(INVALID_MEDIA)
        if (recipe.needs === "video" && !info.hasVideo) throw new MediaError(INVALID_MEDIA)
        if (recipe.needs === "audio" && !info.hasAudio) throw new MediaError(NO_AUDIO)

        // Unknown duration or still image -> no live progress, the client just
        // sees PROCESSING until COMPLETED.
        const duration =
            info.durationSeconds && recipe.maxSeconds
                ? Math.min(info.durationSeconds, recipe.maxSeconds)
                : info.durationSeconds
        const onEncoded =
            recipe.progress && duration
                ? (encodedSeconds: number) => reportProgress((encodedSeconds / duration) * 100)
                : undefined

        // A HEIC photo is a grid of tiles that ffmpeg stitches back together
        // with an internal complex filtergraph, and a -vf can't be added to a
        // stream fed by one ("Simple and complex filtering cannot be used
        // together"). Decode it to a plain PNG first (~0.2 s for 12 MP; the
        // orientation is applied there), then run the normal recipe on it.
        let source = inputPath
        if (claimed.sourceFormat === "HEIC") {
            source = join(workDir, "heic.png")
            await runFfmpeg(inputPath, ["-frames:v", "1", "-update", "1", "-c:v", "png"], source)
        }

        const outputPath = join(workDir, `out.${recipe.ext}`)
        await runFfmpeg(source, recipe.args, outputPath, onEncoded)

        return {
            outputPath,
            outputKey: `converted/${claimed.userId}/${id}.${recipe.ext}`,
            contentType: recipe.mime,
        }
    },

    finalize: (params) => finalize("conversion", params),
    markFailed: (params) => markFailed("conversion", params),
    errorMessage: (err) => (err instanceof MediaError ? err.message : GENERIC_FAILURE),
}
