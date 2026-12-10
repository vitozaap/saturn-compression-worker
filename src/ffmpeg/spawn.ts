import { spawn } from "node:child_process"
import os from "node:os"
import { createInterface } from "node:readline"
import { env } from "../config/env"

// Default ceiling per run. A stuck ffmpeg (corrupt input, weird codec) would
// otherwise hold the single worker slot forever. Compressions pass their own,
// sized to the video (src/ffmpeg/presets.ts encodeTimeoutMs).
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000

// Threads per ffmpeg component, matching the container's cpu quota (compose
// cpus: "2" per replica: 2 workers x 2 CPUs on the 4-vCPU VPS). ffmpeg's
// "auto" counts the HOST's cores, not the quota, so it would oversubscribe.
const THREADS = "2"

// Keep only the tail of stderr. ffmpeg can print a lot; the real error is
// always at the end, and queries.markFailed slices to 2000 chars anyway.
const STDERR_CAP = 8 * 1024

export type RunOptions = {
    // Receives the encoded output time in seconds, about twice a second.
    // When it's given, ffmpeg writes machine-readable progress to stdout
    // (`-progress pipe:1`); otherwise stdout stays ignored — a piped stdout
    // nobody reads would fill up and stall ffmpeg.
    onProgress?: (encodedSeconds: number) => void
    timeoutMs?: number
}

export function runFfmpeg(input: string, args: string[], output: string, opts: RunOptions = {}): Promise<void> {
    // A missing binary surfaces as a spawn ENOENT through the 'error' handler.
    const bin = env.FFMPEG_PATH
    const { onProgress, timeoutMs = DEFAULT_TIMEOUT_MS } = opts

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
                "-filter_threads", THREADS,
                // Before -i: the DECODER's threads (HEVC 4K decode is heavy).
                "-threads", THREADS,
                "-i", input,
                ...args,
                // After the args: the ENCODER's threads (x264, vp9...).
                "-threads", THREADS,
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
        }, timeoutMs)

        // spawn itself failed (e.g. ENOENT) — no exit event will follow.
        child.on("error", (err) => {
            clearTimeout(timer)
            reject(err)
        })

        child.on("close", (code, signal) => {
            clearTimeout(timer)
            if (timedOut) {
                reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`))
            } else if (code === 0) {
                resolve()
            } else {
                reject(new Error(`ffmpeg exited code=${code} signal=${signal}\n${stderr.trim()}`))
            }
        })
    })
}
