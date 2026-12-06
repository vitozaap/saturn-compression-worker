import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3"
import { Upload } from "@aws-sdk/lib-storage"
import { createReadStream, createWriteStream } from "node:fs"
import { pipeline } from "node:stream/promises"
import type { Readable } from "node:stream"
import { env } from "../config/env"

// Cloudflare R2 through its S3 API (https://<ACCOUNT_ID>.r2.cloudflarestorage.com).
export const s3 = new S3Client({
    endpoint: env.S3_ENDPOINT,
    // Required by the SDK, ignored by R2.
    region: "auto",
    forcePathStyle: true,
    credentials: {
        accessKeyId: env.S3_ACCESS_KEY_ID,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    },
    // Recent SDKs add CRC32 checksums to every upload by default; R2's checksum
    // support differs from S3's (e.g. CRC32 only as a composite multipart
    // checksum), so only send/validate them when an operation requires it.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
})

// Stream an object straight to disk. We never buffer the whole video in memory
// (sources can be gigabytes) -> pipe the response body into a write stream.
// pipeline() wires backpressure and rejects if either side errors.
export async function downloadToFile(key: string, destPath: string) {
    const command = new GetObjectCommand({ Bucket: env.BUCKET, Key: key })
    const res = await s3.send(command)
    if (!res.Body) throw new Error(`s3: empty body for key "${key}"`)
    //Notes for me: This will loads chuncks of the video into RAM, and write these chunks using createWriteStream at destPath
    await pipeline(res.Body as Readable, createWriteStream(destPath))
}

// Upload a local file back to the bucket. lib-storage's Upload does a
// multipart, streaming upload (again no full-file buffering) and handles
// files larger than the 5 GB single-PUT limit transparently. (The current app limit will be 500/600mb, did that just in case.)
export async function uploadFile(key: string, srcPath: string, contentType = "video/mp4") {
    const upload = new Upload({
        client: s3,
        params: {
            Bucket: env.BUCKET,
            Key: key,
            Body: createReadStream(srcPath),
            ContentType: contentType,
        },
    })
    await upload.done()
}
