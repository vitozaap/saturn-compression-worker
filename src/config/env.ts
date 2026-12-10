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
    // Slots: jobs this replica runs at once, across ALL queues (src/scheduler.ts).
    // Keep 1: two encodes on the container's 2 CPUs just contend.
    WORKER_CONCURRENCY: z.coerce.number().int().positive().default(1),
    // ffmpeg/ffprobe binaries. Default: the one on PATH — the image copies the static
    // build to /usr/local/bin (Dockerfile); locally, `brew install ffmpeg`.
    FFMPEG_PATH: z.string().nonempty().default("ffmpeg"),
    FFPROBE_PATH: z.string().nonempty().default("ffprobe"),
})

export const env = envSchema.parse(process.env)
