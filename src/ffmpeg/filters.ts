// -vf scale expression that makes both dimensions even, optionally capping the
// HEIGHT (keeps aspect, never upscales).
//
// yuv420p subsamples chroma 2x2, so libx264 rejects an odd width or height
// ("width not divisible by 2"). Odd-sized sources do exist, so every H.264/VP9
// output goes through this, even the ones that keep the source resolution.
//
// flags=bicubic is ffmpeg's default, spelled out because it was measured: on a
// 1440p60 -> 1080p downscale (x264 faster CRF 26), bilinear/area save ~5% CPU
// but drop VMAF from 92.0 to 85.1/87.2 (softer picture).
export function evenScale(maxHeight?: number): string {
    if (maxHeight === undefined) return "scale='trunc(iw/2)*2':'trunc(ih/2)*2':flags=bicubic"
    // -2 keeps the width even and the aspect; trunc(.../2)*2 on the height as
    // well: min() returns the source height untouched when it is already under
    // the cap, odd value included.
    return `scale=-2:'trunc(min(${maxHeight},ih)/2)*2':flags=bicubic`
}

// Paints the image over a white background: for targets that can't keep
// transparency (JPG, AVIF here). Without it, transparent pixels show whatever
// RGB they happen to carry. Opaque images come out unchanged.
export const FLATTEN_ON_WHITE = "split[fg][bg];[bg]drawbox=c=white:t=fill[white];[white][fg]overlay=format=auto"
