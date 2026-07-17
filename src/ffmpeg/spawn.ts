import { spawn } from "node:child_process"
import os from "node:os"
import ffmpegPath from "ffmpeg-static"

// Hard ceiling per encode. A stuck ffmpeg (corrupt input, weird codec) would
// otherwise hold the single worker slot forever.
const TIMEOUT_MS = 30 * 60 * 1000

// Keep only the tail of stderr. ffmpeg can print a lot; the real error is
// always at the end, and queries.markFailed slices to 2000 chars anyway.
const STDERR_CAP = 8 * 1024

export function runFfmpeg(input: string, args: string[], output: string): Promise<void> {
    if (!ffmpegPath) {
        return Promise.reject(new Error("ffmpeg-static: no binary for this platform"))
    }
    // Local const so the narrowing to `string` survives into the closure below
    // (an imported binding is treated as reassignable, so it wouldn't).
    const bin = ffmpegPath

    return new Promise<void>((resolve, reject) => {
        const child = spawn(
            bin,
            [
                "-hide_banner",
                "-nostdin",          // never block waiting on stdin
                "-loglevel", "error", // stderr carries only real errors
                "-y",                 // overwrite output (a retry may have left one)
                "-i", input,
                ...args,
                // Cap x264 threads to the container's cpu quota (compose cpus: "2").
                // Without this ffmpeg spawns threads for every host core and
                // concurrent jobs thrash; a lone job still gets both cores.
                "-threads", "2",
                output,
            ],
            { stdio: ["ignore", "ignore", "pipe"] },
        )

        // Run below the API/MinIO so a long encode never starves them. Positive
        // niceness needs no privilege; ignore EPERM just in case.
        try {
            if (child.pid) os.setPriority(child.pid, 10)
        } catch {}

        let stderr = ""
        child.stderr.on("data", (chunk: Buffer) => {
            stderr = (stderr + chunk.toString()).slice(-STDERR_CAP)
        })
        // Guard against a rare stderr stream 'error' (broken pipe / I/O) going
        // unhandled; the 'close' handler still drives the result.
        child.stderr.on("error", () => {})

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
