import { spawn } from "node:child_process"
import os from "node:os"
import { createInterface } from "node:readline"
import ffmpegPath from "ffmpeg-static"

// Hard ceiling per encode. A stuck ffmpeg (corrupt input, weird codec) would
// otherwise hold the single worker slot forever.
const TIMEOUT_MS = 30 * 60 * 1000

// Keep only the tail of stderr. ffmpeg can print a lot; the real error is
// always at the end, and queries.markFailed slices to 2000 chars anyway.
const STDERR_CAP = 8 * 1024

// onProgress receives the encoded output time in seconds, about twice a second.
// When it's given, ffmpeg writes machine-readable progress to stdout
// (`-progress pipe:1`); otherwise stdout stays ignored — a piped stdout nobody
// reads would fill up and stall ffmpeg.
export function runFfmpeg(
    input: string,
    args: string[],
    output: string,
    onProgress?: (encodedSeconds: number) => void,
): Promise<void> {
    if (!ffmpegPath) {
        return Promise.reject(new Error("ffmpeg-static: no binary for this platform"))
    }
    // Local const so the narrowing to `string` survives into the closure below
    // (an imported binding is treated as reassignable, so it wouldn't).
    const bin = ffmpegPath

    return new Promise<void>((resolve, reject) => {
        const child = spawn(
            bin,
            // biome-ignore format: keep each ffmpeg flag on the same line as its value
            [
                "-hide_banner",
                "-nostdin",          // never block waiting on stdin
                "-loglevel", "error", // stderr carries only real errors
                // -progress is written regardless of -loglevel; -nostats drops
                // the human-readable stats line from stderr.
                ...(onProgress ? ["-nostats", "-progress", "pipe:1"] : []),
                "-y",                 // overwrite output (a retry may have left one)
                "-i", input,
                ...args,
                // Cap x264 threads to the container's cpu quota (compose cpus: "2",
                // per replica: 2 workers x 2 CPUs on the 4-vCPU VPS).
                // Without this ffmpeg spawns threads for every host core and
                // concurrent jobs thrash; a lone job still gets both cores.
                "-threads", "2",
                output,
            ],
            { stdio: ["ignore", onProgress ? "pipe" : "ignore", "pipe"] },
        )

        if (onProgress && child.stdout) {
            // Blocks of key=value lines. out_time_us is the encoded time in
            // microseconds; it is "N/A" until the first frame is written.
            createInterface({ input: child.stdout }).on("line", (line) => {
                if (!line.startsWith("out_time_us=")) return
                const micros = Number(line.slice("out_time_us=".length))
                if (Number.isFinite(micros) && micros >= 0) onProgress(micros / 1_000_000)
            })
            child.stdout.on("error", () => {})
        }

        // Run below the API/Redis so a long encode never starves them. Positive
        // niceness needs no privilege; ignore EPERM just in case.
        try {
            if (child.pid) os.setPriority(child.pid, 10)
        } catch {}

        let stderr = ""
        // stderr is always "pipe" above; the conditional stdout makes TS widen
        // the stdio types, hence the optional chaining.
        child.stderr?.on("data", (chunk: Buffer) => {
            stderr = (stderr + chunk.toString()).slice(-STDERR_CAP)
        })
        // Guard against a rare stderr stream 'error' (broken pipe / I/O) going
        // unhandled; the 'close' handler still drives the result.
        child.stderr?.on("error", () => {})

        let timedOut = false
        const timer = setTimeout(() => {
            timedOut = true
            child.kill("SIGKILL")
        }, TIMEOUT_MS)

        // spawn itself failed (e.g. ENOENT) — no exit event will follow.
        child.on("error", (err) => {
            clearTimeout(timer)
            reject(err)
        })

        child.on("close", (code, signal) => {
            clearTimeout(timer)
            if (timedOut) {
                reject(new Error(`ffmpeg timed out after ${TIMEOUT_MS}ms`))
            } else if (code === 0) {
                resolve()
            } else {
                reject(new Error(`ffmpeg exited code=${code} signal=${signal}\n${stderr.trim()}`))
            }
        })
    })
}
