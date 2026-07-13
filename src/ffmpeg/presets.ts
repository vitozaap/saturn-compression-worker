export type Preset = "HIGH" | "MID" | "LOW"

// ffmpeg arg fragments per preset. The ffmpeg module wraps these as
// [ "-i", input, ...args, output ]. libx264 (x265 too costly on 2-vCPU VPS).
// -pix_fmt yuv420p + -movflags +faststart => broad playback + web streaming.
type PresetConfig = {
    crf: number
    x264Preset: "slow" | "medium" | "veryfast"
    audioBitrate: string
    // undefined = keep source resolution. Otherwise cap HEIGHT, keep aspect,
    // and never upscale: 'min(cap,ih)'. -2 keeps width divisible by 2 (x264 req).
    maxHeight?: number
}

const CONFIG: Record<Preset, PresetConfig> = {
    HIGH: { crf: 22, x264Preset: "slow", audioBitrate: "160k" },
    MID: { crf: 26, x264Preset: "medium", audioBitrate: "128k", maxHeight: 1080 },
    LOW: { crf: 30, x264Preset: "veryfast", audioBitrate: "96k", maxHeight: 720 },
}

function buildArgs(cfg: PresetConfig): string[] {
    const args = [
        "-c:v", "libx264",
        "-preset", cfg.x264Preset,
        "-crf", String(cfg.crf),
        "-pix_fmt", "yuv420p",
    ]
    if (cfg.maxHeight !== undefined) {
        args.push("-vf", `scale=-2:'min(${cfg.maxHeight},ih)'`)
    }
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
