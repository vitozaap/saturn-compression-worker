import z from "zod"

const envSchema = z.object({
    // Local Redis on the VPS: BullMQ (jobs, progress, completed/failed events).
    WORKER_QUEUE_URL: z.url().nonempty(),
    DATABASE_URL: z.url().nonempty(),
    // Cloudflare R2 (S3 API): https://<ACCOUNT_ID>.r2.cloudflarestorage.com and
    // the access key pair of an R2 API token scoped to BUCKET.
    S3_ENDPOINT: z.url().nonempty(),
    S3_ACCESS_KEY_ID: z.string().nonempty(),
    S3_SECRET_ACCESS_KEY: z.string().nonempty(),
    BUCKET: z.string().nonempty(),
    // Slots: jobs this worker runs at once, across ALL queues (src/scheduler.ts).
    // Keep 1: the single worker gives all its CPUs to one encode (FFMPEG_THREADS),
    // so a second encode would only contend for them.
    WORKER_CONCURRENCY: z.coerce.number().int().positive().default(1),
    // ffmpeg threads for the decoder, the filters and the encoder
    // (src/ffmpeg/spawn.ts). Match the container's cpu quota (compose `cpus`):
    // ffmpeg's "auto" counts the HOST's cores, not the quota, so it would
    // oversubscribe.
    FFMPEG_THREADS: z.coerce.number().int().positive().default(4),
    // ffmpeg/ffprobe binaries. Default: the one on PATH — the image copies the static
    // build to /usr/local/bin (Dockerfile); locally, `brew install ffmpeg`.
    FFMPEG_PATH: z.string().nonempty().default("ffmpeg"),
    FFPROBE_PATH: z.string().nonempty().default("ffprobe"),
})

export const env = envSchema.parse(process.env)
