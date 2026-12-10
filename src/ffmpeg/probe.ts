import { spawn } from "node:child_process"
import { env } from "../config/env"

// The probe only reads the container header, so it is quick even for big files.
const PROBE_TIMEOUT_MS = 30_000
// The JSON is tiny (a HEIC tile grid lists ~50 streams); anything bigger is junk.
const PROBE_STDOUT_CAP = 1024 * 1024

export type MediaInfo = {
    // null when the container has no duration (still images, "N/A" streams).
    durationSeconds: number | null
    hasVideo: boolean
    hasAudio: boolean
}

type FfprobeOutput = {
    format?: { duration?: string }
    streams?: { codec_type?: string }[]
}

// What ffprobe sees in the file, or null when it can't read it at all (not a
// media file, truncated, probe timeout) — the converter turns that into an
// "invalid file" error.
export function probeMedia(input: string): Promise<MediaInfo | null> {
    return new Promise((resolve) => {
        const child = spawn(
            env.FFPROBE_PATH,
            // biome-ignore format: keep each ffprobe flag on the same line as its value
            [
                "-v", "error",
                "-print_format", "json",
                "-show_entries", "format=duration:stream=codec_type",
                input,
            ],
            { stdio: ["ignore", "pipe", "ignore"] },
        )

        let stdout = ""
        child.stdout.on("data", (chunk: Buffer) => {
            if (stdout.length < PROBE_STDOUT_CAP) stdout += chunk.toString()
        })
        child.stdout.on("error", () => {})

        const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_TIMEOUT_MS)
        child.on("error", () => {
            clearTimeout(timer)
            resolve(null)
        })
        child.on("close", (code) => {
            clearTimeout(timer)
            resolve(code === 0 ? parseProbe(stdout) : null)
        })
    })
}

export function parseProbe(json: string): MediaInfo | null {
    let out: FfprobeOutput
    try {
        out = JSON.parse(json)
    } catch {
        return null
    }
    const types = new Set((out.streams ?? []).map((s) => s.codec_type))
    const duration = Number(out.format?.duration)
    return {
        durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
        hasVideo: types.has("video"),
        hasAudio: types.has("audio"),
    }
}

// Source duration in seconds, or null when unknown (no duration in the header,
// probe failure). Needed to turn ffmpeg's encoded time into a percentage.
export async function probeDurationSeconds(input: string): Promise<number | null> {
    return (await probeMedia(input))?.durationSeconds ?? null
}
