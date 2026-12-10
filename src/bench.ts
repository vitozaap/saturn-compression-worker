// Compression benchmark: every file x every preset, CSV on stdout.
//
// Encodes with the SAME args the worker uses (encodeArgs, src/ffmpeg/presets.ts)
// and records wall time, CPU time (ffmpeg -benchmark), encode fps, output size,
// and VMAF against the source scaled to the output size (when the ffmpeg build
// has libvmaf, unless --no-vmaf). It always encodes: the fast-path/fallback
// columns only say what the worker would have decided.
//
// Run it on the VPS, inside the worker image, so it gets the same ffmpeg and
// the same cpu quota (cpus: "2") — with the queue idle, or the replicas
// competing for the 4 cores skew it:
//
//   docker compose -f compose.prod.yml run --rm -v ~/corpus:/corpus worker \
//       node dist/bench.js /corpus > bench.csv
//
// Locally: npx tsx --env-file=.env src/bench.ts ~/corpus [--presets HIGH,MID] [--no-vmaf]
// (it loads the worker's env module, hence --env-file).
import { spawn } from "node:child_process"
import { mkdtemp, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { env } from "./config/env"
import { PRESET_CONFIG, type Preset, canCopyVideo, encodeArgs, encodeTimeoutMs, isAlreadyLean } from "./ffmpeg/presets"
import { displaySize, probeMedia } from "./ffmpeg/probe"

const VIDEO_EXT = /\.(mp4|mov|mkv|webm|avi|m4v)$/i

type Run = { code: number | null; stderr: string }

function ffmpeg(args: string[]): Promise<Run> {
    return new Promise((resolve) => {
        const child = spawn(env.FFMPEG_PATH, ["-hide_banner", "-nostdin", ...args], {
            stdio: ["ignore", "ignore", "pipe"],
        })
        let stderr = ""
        child.stderr.on("data", (c: Buffer) => {
            stderr = (stderr + c.toString()).slice(-64 * 1024)
        })
        child.on("error", (err) => resolve({ code: -1, stderr: String(err) }))
        child.on("close", (code) => resolve({ code, stderr }))
    })
}

async function hasVmaf(): Promise<boolean> {
    const { stderr } = await ffmpeg([
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "nullsrc",
        "-vf",
        "libvmaf",
        "-f",
        "null",
        "-",
    ])
    return !/No such filter/i.test(stderr)
}

async function vmaf(output: string, source: string): Promise<string> {
    const out = await probeMedia(output)
    if (!out?.video) return ""
    const { width, height } = out.video
    // Both inputs go through ffmpeg's autorotate, so they line up.
    const graph =
        `[1:v]scale=${width}:${height}:flags=bicubic,format=yuv420p[ref];` +
        `[0:v]format=yuv420p[dist];[dist][ref]libvmaf=n_threads=2`
    const { stderr } = await ffmpeg(["-i", output, "-i", source, "-lavfi", graph, "-f", "null", "-"])
    return stderr.match(/VMAF score[:=]\s*([\d.]+)/)?.[1] ?? ""
}

async function listInputs(paths: string[]): Promise<string[]> {
    const files: string[] = []
    for (const p of paths) {
        if ((await stat(p)).isDirectory()) {
            for (const f of (await readdir(p)).sort()) if (VIDEO_EXT.test(f)) files.push(join(p, f))
        } else {
            files.push(p)
        }
    }
    return files
}

async function main(): Promise<void> {
    let presets: Preset[] = ["HIGH", "MID", "LOW"]
    let skipVmaf = false
    const paths: string[] = []
    const argv = process.argv.slice(2)
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] ?? ""
        if (arg === "--presets") presets = (argv[++i] ?? "").split(",") as Preset[]
        else if (arg === "--no-vmaf") skipVmaf = true
        else paths.push(arg)
    }
    const inputs = await listInputs(paths)
    if (inputs.length === 0) {
        console.error("usage: bench <file|dir>... [--presets HIGH,MID,LOW] [--no-vmaf]")
        process.exit(1)
    }
    const withVmaf = !skipVmaf && (await hasVmaf())
    if (!skipVmaf && !withVmaf) console.error("libvmaf not in this ffmpeg build: VMAF column left empty")

    const version = (await ffmpeg(["-version"])).stderr
    console.error(version.split("\n")[0] ?? "")

    console.log(
        "file,preset,source_codec,source_res,source_fps,duration_s,source_bytes,output_bytes,ratio," +
            "wall_s,cpu_user_s,cpu_sys_s,encode_fps,realtime_x,vmaf,would_fast_path,copyable,timeout_min",
    )
    const workDir = await mkdtemp(join(tmpdir(), "bench-"))
    try {
        for (const input of inputs) {
            const info = await probeMedia(input)
            if (!info?.video) {
                console.error(`skip ${input}: no video stream`)
                continue
            }
            const v = info.video
            const { width, height } = displaySize(v)
            const sourceBytes = (await stat(input)).size
            for (const preset of presets) {
                const cfg = PRESET_CONFIG[preset]
                if (!cfg) throw new Error(`unknown preset ${preset}`)
                const output = join(workDir, `${preset}.mp4`)
                console.error(`${basename(input)} ${preset}...`)
                const run = await ffmpeg([
                    "-benchmark",
                    "-y",
                    "-filter_threads",
                    "2",
                    "-threads",
                    "2",
                    "-i",
                    input,
                    ...encodeArgs(cfg, info),
                    "-threads",
                    "2",
                    output,
                ])
                if (run.code !== 0) {
                    console.error(`  failed: ${run.stderr.trim().split("\n").slice(-3).join(" | ")}`)
                    continue
                }
                const bench = run.stderr.match(/utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s/)
                const wall = Number(bench?.[3] ?? Number.NaN)
                const outputBytes = (await stat(output)).size
                const frames = info.durationSeconds && v.fps ? info.durationSeconds * v.fps : null
                const timeoutMs = encodeTimeoutMs(cfg, info)
                const row = [
                    basename(input),
                    preset,
                    v.codec,
                    `${width}x${height}`,
                    v.fps?.toFixed(2) ?? "",
                    info.durationSeconds?.toFixed(1) ?? "",
                    sourceBytes,
                    outputBytes,
                    (outputBytes / sourceBytes).toFixed(3),
                    wall.toFixed(1),
                    bench?.[1] ?? "",
                    bench?.[2] ?? "",
                    frames ? (frames / wall).toFixed(1) : "",
                    info.durationSeconds ? (info.durationSeconds / wall).toFixed(2) : "",
                    withVmaf ? await vmaf(output, input) : "",
                    isAlreadyLean(cfg, info),
                    canCopyVideo(cfg, v),
                    timeoutMs ? (timeoutMs / 60_000).toFixed(0) : "",
                ]
                console.log(row.map((c) => (typeof c === "string" && c.includes(",") ? `"${c}"` : c)).join(","))
                await rm(output, { force: true })
            }
        }
    } finally {
        await rm(workDir, { recursive: true, force: true })
    }
}

main().catch((err) => {
    console.error(err)
    process.exit(1)
})
