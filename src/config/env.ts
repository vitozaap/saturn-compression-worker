import z from "zod";


const envSchema = z.object({
    WORKER_QUEUE_URL: z.url().nonempty(),
    DATABASE_URL: z.url().nonempty(),
    STATUS_QUEUE_URL: z.url().nonempty(),
    // S3 / MinIO. S3_ENDPOINT is the internal Docker DNS name (http://minio:9000).
    S3_ENDPOINT: z.url().nonempty(),
    MINIO_USER: z.string().nonempty(),
    MINIO_PASSWORD: z.string().nonempty(),
    BUCKET: z.string().nonempty(),
})

export const env = envSchema.parse(process.env)