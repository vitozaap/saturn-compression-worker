import { evenScale } from "./filters"
import { displaySize, type MediaInfo, type VideoStream } from "./probe"

export type Preset = "HIGH" | "MID" | "LOW"

// libx264 (x265 too costly at 2 CPUs per worker). -pix_fmt yuv420p +
// -movflags +faststart => broad playback + web streaming.
export type PresetConfig = {
    crf: number
    x264Preset: "medium" | "faster" | "veryfast"
    // Audio target, bits/s.
    audioBitrate: number
    // undefined = keep source resolution. Otherwise cap HEIGHT, keep aspect,
    // and never upscale.
    maxHeight?: number
    // Fast path: an H.264 source already under this many bits per pixel per
    // frame is only remuxed. Set below what the preset's own encode produced
    // on a screen recording (the most compressible content): there, a
    // re-encode never shrinks the file enough to be worth minutes of CPU.
    leanBpp: number
    // x264 throughput in output megapixels/s on 2 Ampere cores, deliberately
    // pessimistic. Only sizes the timeout (encodeTimeoutMs).
    mpPerSecond: number
}

export const PRESET_CONFIG: Record<Preset, PresetConfig> = {
    // "medium" over "slow": 17% less CPU (25% less wall time) for a 2.9%
    // bigger file at the same VMAF (96.77) on a 1440p60 clip.
    HIGH: { crf: 22, x264Preset: "medium", audioBitrate: 160_000, leanBpp: 0.015, mpPerSecond: 40 },
    // "faster" over "medium": ~2x encode speed for a ~5-10% bigger file.
    MID: { crf: 26, x264Preset: "faster", audioBitrate: 128_000, maxHeight: 1080, leanBpp: 0.01, mpPerSecond: 80 },
    LOW: { crf: 30, x264Preset: "veryfast", audioBitrate: 96_000, maxHeight: 720, leanBpp: 0.006, mpPerSecond: 120 },
}

// First video stream (not cover art) + first audio stream if any. Explicit
// maps keep the output to what MP4 carries: iPhone timecode/metadata tracks
// and MKV subtitles are dropped.
// biome-ignore format: keep each ffmpeg flag on the same line as its value
const MAPS = [
    "-map", "0:V:0",
    "-map", "0:a:0?",
    "-sn", "-dn",
]

// AAC already at or under the preset's bitrate is copied: re-encoding would
// only lose quality, and save nothing.
function audioArgs(cfg: PresetConfig, info: MediaInfo): string[] {
    const a = info.audio
    if (a && a.codec === "aac" && a.bitRate !== null && a.bitRate <= cfg.audioBitrate) return ["-c:a", "copy"]
    return ["-c:a", "aac", "-b:a", String(cfg.audioBitrate)]
}

// Full re-encode. runFfmpeg wraps it as [ ..., "-i", input, ...args, output ].
export function encodeArgs(cfg: PresetConfig, info: MediaInfo): string[] {
    // biome-ignore format: keep each ffmpeg flag on the same line as its value
    return [
        ...MAPS,
        "-c:v", "libx264",
        "-preset", cfg.x264Preset,
        "-crf", String(cfg.crf),
        "-pix_fmt", "yuv420p",
        // Every preset scales, even HIGH (keeps the resolution): odd sizes exist.
        "-vf", evenScale(cfg.maxHeight),
        ...audioArgs(cfg, info),
        "-movflags", "+faststart",
    ]
}

// Video copied as is (seconds instead of minutes), audio per audioArgs.
export function copyArgs(cfg: PresetConfig, info: MediaInfo): string[] {
    // biome-ignore format: keep each ffmpeg flag on the same line as its value
    return [
        ...MAPS,
        "-c:v", "copy",
        ...audioArgs(cfg, info),
        "-movflags", "+faststart",
    ]
}

// Whether the source video can go out untouched and still honor the preset:
// H.264 8-bit 4:2:0 SDR progressive (what every player takes, the same thing
// an encode produces), within the preset's height cap.
export function canCopyVideo(cfg: PresetConfig, v: VideoStream): boolean {
    if (v.codec !== "h264") return false
    if (v.pixFmt !== "yuv420p" && v.pixFmt !== "yuvj420p") return false
    if (v.colorTransfer === "smpte2084" || v.colorTransfer === "arib-std-b67") return false
    if (v.fieldOrder !== null && v.fieldOrder !== "progressive" && v.fieldOrder !== "unknown") return false
    return cfg.maxHeight === undefined || displaySize(v).height <= cfg.maxHeight
}

// Fast path: copyable AND already lean, so an encode would barely shrink it.
// Unknown bitrate/fps -> encode (the output >= source fallback still applies).
export function isAlreadyLean(cfg: PresetConfig, info: MediaInfo): boolean {
    const v = info.video
    if (!v || !canCopyVideo(cfg, v) || !v.fps) return false
    // The container rate counts audio too: an overestimate, so it only errs
    // toward encoding.
    const bitRate = v.bitRate ?? info.bitRate
    if (!bitRate) return false
    return bitRate / (v.width * v.height * v.fps) <= cfg.leanBpp
}

const MIN_TIMEOUT_MS = 15 * 60 * 1000
const MAX_TIMEOUT_MS = 4 * 60 * 60 * 1000
// Headroom over the (already pessimistic) estimate: HEVC 10-bit decode, a
// busy neighbour replica, a noisy source.
const TIMEOUT_HEADROOM = 3

// Encode timeout sized to the work: frames x output pixels / throughput, x3,
// clamped to [15 min, 4 h]. Unknown duration/fps -> the old fixed 30 min.
export function encodeTimeoutMs(cfg: PresetConfig, info: MediaInfo): number | undefined {
    const v = info.video
    if (!v?.fps || !info.durationSeconds) return undefined
    const { width, height } = displaySize(v)
    const outHeight = cfg.maxHeight === undefined ? height : Math.min(height, cfg.maxHeight)
    const outMegapixels = (width * (outHeight / height) * outHeight) / 1e6
    const estimateMs = ((info.durationSeconds * v.fps * outMegapixels) / cfg.mpPerSecond) * 1000
    return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, estimateMs * TIMEOUT_HEADROOM))
}
