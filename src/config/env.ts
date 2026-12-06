import z from "zod";


const envSchema = z.object({
    // Local Redis on the VPS: BullMQ (jobs, progress, completed/failed events).
    WORKER_QUEUE_URL: z.url().nonempty(),
    DATABASE_URL: z.url().nonempty(),
    // S3 / MinIO. S3_ENDPOINT is the internal Docker DNS name (http://minio:9000).
    S3_ENDPOINT: z.url().nonempty(),
    MINIO_USER: z.string().nonempty(),
    MINIO_PASSWORD: z.string().nonempty(),
    BUCKET: z.string().nonempty(),
    // How many jobs this worker runs at once. Keep <= the compose cpus limit.
    WORKER_CONCURRENCY: z.coerce.number().int().positive().default(1),
})

export const env = envSchema.parse(process.env)