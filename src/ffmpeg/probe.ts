import { spawn } from "node:child_process"
import ffmpegPath from "ffmpeg-static"

// The probe only reads the container header, so it is quick even for big files.
const PROBE_TIMEOUT_MS = 30_000
const PROBE_STDERR_CAP = 64 * 1024

// Source duration in seconds, or null when unknown (no duration in the header,
// probe failure). Needed to turn ffmpeg's encoded time into a percentage.
//
// ffmpeg-static ships no ffprobe. `ffmpeg -i <input>` with no output prints the
// input header (including "Duration: HH:MM:SS.xx") to stderr and exits with an
// error ("At least one output file must be specified") — the exit code is
// expected and ignored.
export function probeDurationSeconds(input: string): Promise<number | null> {
    if (!ffmpegPath) return Promise.resolve(null)
    const bin = ffmpegPath

    return new Promise((resolve) => {
        const child = spawn(bin, ["-hide_banner", "-nostdin", "-i", input], {
            stdio: ["ignore", "ignore", "pipe"],
        })

        let stderr = ""
        child.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length < PROBE_STDERR_CAP) stderr += chunk.toString()
        })
        child.stderr.on("error", () => {})

        const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_TIMEOUT_MS)
        child.on("error", () => {
            clearTimeout(timer)
            resolve(null)
        })
        child.on("close", () => {
            clearTimeout(timer)
            resolve(parseDuration(stderr))
        })
    })
}

// "Duration: 00:01:23.45" -> 83.45. "Duration: N/A" (some streams/webm) -> null.
export function parseDuration(text: string): number | null {
    const match = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text)
    if (!match) return null
    const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    return seconds > 0 ? seconds : null
}
