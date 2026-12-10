import { spawn } from "node:child_process"
import { env } from "../config/env"

// The probe only reads the container header, so it is quick even for big files.
const PROBE_TIMEOUT_MS = 30_000
// The JSON is small (a HEIC tile grid lists ~50 streams); anything bigger is junk.
const PROBE_STDOUT_CAP = 1024 * 1024

// The first video stream that isn't cover art (attached_pic) — the one
// `-map 0:V:0` picks.
export type VideoStream = {
    codec: string
    // As decoded, before the rotation is applied.
    width: number
    height: number
    // Display Matrix rotation in degrees (iPhone portrait videos: -90 / 90).
    rotation: number
    fps: number | null
    // bits/s; null when the container doesn't say (MKV/WebM).
    bitRate: number | null
    pixFmt: string | null
    // "bt709", "smpte2084" (HDR10/PQ), "arib-std-b67" (HLG)...
    colorTransfer: string | null
    // "progressive", "tt", "bb"...; null when unknown.
    fieldOrder: string | null
}

// The first audio stream — the one `-map 0:a:0?` picks.
export type AudioStream = {
    codec: string
    bitRate: number | null
}

export type MediaInfo = {
    // null when the container has no duration (still images, "N/A" streams).
    durationSeconds: number | null
    // Container bit rate (all streams), bits/s.
    bitRate: number | null
    hasVideo: boolean
    hasAudio: boolean
    video: VideoStream | null
    audio: AudioStream | null
}

type FfprobeStream = {
    codec_type?: string
    codec_name?: string
    width?: number
    height?: number
    avg_frame_rate?: string
    r_frame_rate?: string
    bit_rate?: string
    pix_fmt?: string
    color_transfer?: string
    field_order?: string
    disposition?: { attached_pic?: number }
    side_data_list?: { side_data_type?: string; rotation?: number }[]
}

type FfprobeOutput = {
    format?: { duration?: string; bit_rate?: string }
    streams?: FfprobeStream[]
}

// What ffprobe sees in the file, or null when it can't read it at all (not a
// media file, truncated, probe timeout) — the processors turn that into an
// "invalid file" error.
export function probeMedia(input: string): Promise<MediaInfo | null> {
    return new Promise((resolve) => {
        const child = spawn(
            env.FFPROBE_PATH,
            // biome-ignore format: keep each ffprobe flag on the same line as its value
            [
                "-v", "error",
                "-print_format", "json",
                "-show_format",
                "-show_streams",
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
    const streams = out.streams ?? []
    const types = new Set(streams.map((s) => s.codec_type))
    const video = streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1)
    const audio = streams.find((s) => s.codec_type === "audio")
    return {
        durationSeconds: positive(out.format?.duration),
        bitRate: positive(out.format?.bit_rate),
        hasVideo: types.has("video"),
        hasAudio: types.has("audio"),
        video: video ? parseVideo(video) : null,
        audio: audio ? { codec: audio.codec_name ?? "", bitRate: positive(audio.bit_rate) } : null,
    }
}

function parseVideo(s: FfprobeStream): VideoStream | null {
    if (!s.width || !s.height) return null
    const rotation = s.side_data_list?.find((d) => d.side_data_type === "Display Matrix")?.rotation ?? 0
    return {
        codec: s.codec_name ?? "",
        width: s.width,
        height: s.height,
        rotation,
        fps: frameRate(s.avg_frame_rate) ?? frameRate(s.r_frame_rate),
        bitRate: positive(s.bit_rate),
        pixFmt: s.pix_fmt ?? null,
        colorTransfer: s.color_transfer ?? null,
        fieldOrder: s.field_order ?? null,
    }
}

// Width/height as shown, after ffmpeg applies the rotation (it autorotates on
// decode, so the scale filter sees these).
export function displaySize(v: VideoStream): { width: number; height: number } {
    const quarterTurn = Math.abs(v.rotation) % 180 === 90
    return quarterTurn ? { width: v.height, height: v.width } : { width: v.width, height: v.height }
}

// "30000/1001" -> 29.97; "0/0" (unknown) -> null.
function frameRate(value: string | undefined): number | null {
    if (!value) return null
    const [num, den] = value.split("/").map(Number)
    if (!num || !den) return null
    const fps = num / den
    return Number.isFinite(fps) && fps > 0 ? fps : null
}

function positive(value: string | undefined): number | null {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : null
}
