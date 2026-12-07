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
    // yuv420p subsamples chroma 2x2, so libx264 rejects an odd width or height
    // ("width not divisible by 2"). Every preset scales, even the ones that keep
    // the source resolution, because odd-sized sources do exist.
    if (cfg.maxHeight !== undefined) {
        // trunc(.../2)*2 on the height as well: min() returns the source height
        // untouched when it is already under the cap, odd value included.
        args.push("-vf", `scale=-2:'trunc(min(${cfg.maxHeight},ih)/2)*2'`)
    } else {
        args.push("-vf", "scale='trunc(iw/2)*2':'trunc(ih/2)*2'")
    }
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
