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
    // How many jobs this worker runs at once. Keep <= the compose cpus limit.
    WORKER_CONCURRENCY: z.coerce.number().int().positive().default(1),
})

export const env = envSchema.parse(process.env)
