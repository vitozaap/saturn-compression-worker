import { evenScale } from "./filters"

export type Preset = "HIGH" | "MID" | "LOW"

// ffmpeg arg fragments per preset. The ffmpeg module wraps these as
// [ "-i", input, ...args, output ]. libx264 (x265 too costly at 2 CPUs per worker).
// -pix_fmt yuv420p + -movflags +faststart => broad playback + web streaming.
type PresetConfig = {
    crf: number
    x264Preset: "slow" | "faster" | "veryfast"
    audioBitrate: string
    // undefined = keep source resolution. Otherwise cap HEIGHT, keep aspect,
    // and never upscale: 'min(cap,ih)'. -2 keeps width divisible by 2 (x264 req).
    maxHeight?: number
}

const CONFIG: Record<Preset, PresetConfig> = {
    HIGH: { crf: 22, x264Preset: "slow", audioBitrate: "160k" },
    // "faster" over "medium": ~2x encode speed for a ~5-10% bigger file.
    MID: { crf: 26, x264Preset: "faster", audioBitrate: "128k", maxHeight: 1080 },
    LOW: { crf: 30, x264Preset: "veryfast", audioBitrate: "96k", maxHeight: 720 },
}

function buildArgs(cfg: PresetConfig): string[] {
    // biome-ignore format: keep each ffmpeg flag on the same line as its value
    const args = [
        "-c:v", "libx264",
        "-preset", cfg.x264Preset,
        "-crf", String(cfg.crf),
        "-pix_fmt", "yuv420p",
    ]
    // Every preset scales, even HIGH (keeps the resolution): odd sizes exist.
    args.push("-vf", evenScale(cfg.maxHeight))
    // biome-ignore format: keep each ffmpeg flag on the same line as its value
    args.push(
        "-c:a", "aac",
        "-b:a", cfg.audioBitrate,
        "-movflags", "+faststart",
    )
    return args
}

export const PRESETS: Record<Preset, string[]> = {
    HIGH: buildArgs(CONFIG.HIGH),
    MID: buildArgs(CONFIG.MID),
    LOW: buildArgs(CONFIG.LOW),
}
