import type { MediaFormat } from "../../config/types"
import { evenScale, FLATTEN_ON_WHITE } from "../../ffmpeg/filters"

// How to produce each target format. runFfmpeg wraps args as
// [ "-threads", "2", "-i", input, ...args, "-threads", "2", output ]; the output file gets the
// target's extension, which is what makes ffmpeg pick the muxer.
export type Recipe = {
    // Output extension: the API's FORMAT_EXTENSION, also used in the R2 key.
    ext: string
    // Content-Type of the uploaded object.
    mime: string
    // Stream the source must have, checked by the probe before encoding.
    needs: "video" | "audio"
    args: string[]
    // false for still images: one frame, no live progress.
    progress: boolean
    // Output is cut to this many seconds (progress is relative to it).
    maxSeconds?: number
}

// Video: first video stream + first audio stream if any. Explicit maps drop
// subtitle/data/extra tracks (iPhone MOV metadata, MKV subtitles) that the
// target container may not accept.
// biome-ignore format: keep each ffmpeg flag on the same line as its value
const VIDEO_MAPS = [
    "-map", "0:v:0",
    "-map", "0:a:0?",
    "-sn", "-dn",
]

// H.264 + AAC (MP4/MOV/MKV). Keeps the source resolution; CRF 23 is x264's
// default quality, "faster" as in the MID compression preset.
// biome-ignore format: keep each ffmpeg flag on the same line as its value
const H264_AAC = [
    ...VIDEO_MAPS,
    "-c:v", "libx264",
    "-preset", "faster",
    "-crf", "23",
    "-pix_fmt", "yuv420p",
    "-vf", evenScale(),
    "-c:a", "aac",
    "-b:a", "160k",
]

// VP9 "realtime" at cpu-used 8: measured on a 20 s 1080p noisy clip with 2
// CPUs, 24 s vs 130 s for "good"/cpu-used 5 at the same SSIM (~0.71), for a
// ~60% bigger file. "good" made a short video take minutes.
// biome-ignore format: keep each ffmpeg flag on the same line as its value
const VP9_OPUS = [
    ...VIDEO_MAPS,
    "-c:v", "libvpx-vp9",
    "-crf", "33",
    "-b:v", "0",
    "-deadline", "realtime",
    "-cpu-used", "8",
    "-row-mt", "1",
    "-pix_fmt", "yuv420p",
    "-vf", evenScale(),
    "-c:a", "libopus",
    "-b:a", "128k",
]

// GIF: 12 fps, at most 480 px wide, no sound, first 15 s (the UI says "Sem
// som, até 15 s"). One palette for the whole clip (palettegen) instead of the
// generic 256-color one.
const GIF_FILTER = "fps=12,scale='min(480,iw)':-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse"

// Audio: first audio stream only.
// biome-ignore format: keep each ffmpeg flag on the same line as its value
const AUDIO_MAP = [
    "-map", "0:a:0",
    "-vn", "-sn", "-dn",
]

// Still images. No -map: for HEIC the default selection is the assembled tile
// grid, while 0:v:0 would be a single 512x512 tile. ffmpeg applies the EXIF
// orientation on decode.
const ONE_FRAME = ["-frames:v", "1"]

const RECIPES: Partial<Record<MediaFormat, Recipe>> = {
    MP4: {
        ext: "mp4",
        mime: "video/mp4",
        needs: "video",
        progress: true,
        args: [...H264_AAC, "-movflags", "+faststart"],
    },
    MOV: {
        ext: "mov",
        mime: "video/quicktime",
        needs: "video",
        progress: true,
        args: [...H264_AAC, "-movflags", "+faststart"],
    },
    MKV: {
        ext: "mkv",
        mime: "video/x-matroska",
        needs: "video",
        progress: true,
        args: H264_AAC,
    },
    WEBM: {
        ext: "webm",
        mime: "video/webm",
        needs: "video",
        progress: true,
        args: VP9_OPUS,
    },
    GIF: {
        ext: "gif",
        mime: "image/gif",
        needs: "video",
        progress: true,
        maxSeconds: 15,
        // biome-ignore format: keep each ffmpeg flag on the same line as its value
        args: [
            "-map", "0:v:0",
            "-t", "15",
            "-an", "-sn", "-dn",
            "-vf", GIF_FILTER,
            "-loop", "0",
        ],
    },
    MP3: {
        ext: "mp3",
        mime: "audio/mpeg",
        needs: "audio",
        progress: true,
        // VBR ~190 kbps
        args: [...AUDIO_MAP, "-c:a", "libmp3lame", "-q:a", "2"],
    },
    M4A: {
        ext: "m4a",
        mime: "audio/mp4",
        needs: "audio",
        progress: true,
        args: [...AUDIO_MAP, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"],
    },
    WAV: {
        ext: "wav",
        mime: "audio/wav",
        needs: "audio",
        progress: true,
        args: [...AUDIO_MAP, "-c:a", "pcm_s16le"],
    },
    JPG: {
        ext: "jpg",
        mime: "image/jpeg",
        needs: "video",
        progress: false,
        // -update 1: a single image, not an image2 sequence pattern.
        args: [...ONE_FRAME, "-update", "1", "-vf", FLATTEN_ON_WHITE, "-c:v", "mjpeg", "-q:v", "2"],
    },
    PNG: {
        ext: "png",
        mime: "image/png",
        needs: "video",
        progress: false,
        args: [...ONE_FRAME, "-update", "1", "-c:v", "png"],
    },
    WEBP: {
        ext: "webp",
        mime: "image/webp",
        needs: "video",
        progress: false,
        // Keeps transparency (yuva420p).
        args: [...ONE_FRAME, "-c:v", "libwebp", "-quality", "85"],
    },
    AVIF: {
        ext: "avif",
        mime: "image/avif",
        needs: "video",
        progress: false,
        // libaom over libsvtav1: 173 KB vs 276 KB on a 12 MP photo, both ~1 s.
        // It drops alpha (encodes RGB), hence the flatten.
        // biome-ignore format: keep each ffmpeg flag on the same line as its value
        args: [
            ...ONE_FRAME,
            "-vf", FLATTEN_ON_WHITE,
            "-c:v", "libaom-av1",
            "-still-picture", "1",
            "-crf", "30",
            "-cpu-used", "6",
            "-pix_fmt", "yuv420p",
        ],
    },
}

// null = no recipe: the API's matrix never sends such a target.
export function recipeFor(target: MediaFormat): Recipe | null {
    return RECIPES[target] ?? null
}
