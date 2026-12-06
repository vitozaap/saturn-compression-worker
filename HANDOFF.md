# HANDOFF — Saturn Compression Worker

> **Historical snapshot (2026-07-13), out of date.** Everything below predates the built worker. Notably, status no longer goes through an Upstash pub/sub `PUBLISH`: the API's SSE is fed by BullMQ queue events (`job.updateProgress` + `completed`/`failed`). See `CLAUDE.md` for the current state.

Snapshot to resume work in a fresh session without losing context. Last updated **2026-07-13**.
Read `CLAUDE.md` first for the project definition; this file is the *current state + plan*.

## TL;DR

The worker repo is scaffolded: config, env validation, the pg pool + Redis clients, and the 3 SQL queries are written. **Not yet built:** the S3/MinIO module, the ffmpeg module, the presets, and the actual BullMQ `Worker` wiring in `index.ts` (still a stub). There are **3 known issues** to fix (one is a real bug in `finalize`).

## Decisions locked in (don't re-litigate)

- **Runtime:** worker runs on the VPS (2 vCPU / 12 GB), **1 worker, concurrency 1**, CPU-capped so the API/MinIO survive.
- **Module system:** **CommonJS** (`type: commonjs`), extensionless imports. (ESM was considered; CJS chosen to drop the `.js` import extensions.)
- **DB access:** native **`pg`**, raw SQL, **no Prisma**. Worker never migrates.
- **Queue:** **BullMQ** on the VPS Redis (`REDIS_QUEUE_URL`); **pub/sub** on Upstash (`REDIS_URL`).
- **Contract with the API:** queue `"compressions"`, payload `{ compressionId }`, publish channel `compression:{id}`.

## What's done ✅

- `package.json` — CJS, scripts (`build`/`start`/`dev`/`typecheck`). Deps installed: `bullmq`, `ioredis`, `pg`, `@aws-sdk/client-s3`, `@aws-sdk/lib-storage`, `ffmpeg-static`, `zod`, `@sentry/node` (+ dev `tsx`, `@types/pg`, `@types/node`, `typescript`).
- `tsconfig.json` — `module: commonjs`, extensionless imports, strict, `rootDir src` / `outDir dist`.
- `src/config/env.ts` — zod-validated env: `REDIS_QUEUE_URL`, `DATABASE_URL`, `REDIS_URL`.
- `src/config/constants.ts` — `QUEUE_NAME = "compressions"`.
- `src/config/types.ts` — `FinalizeParams`, `MarkFailedParams`.
- `src/db/db.ts` — pg `Pool` (`max: 2`, `idleTimeoutMillis: 30_000`) + `ioredis` publisher client on `REDIS_URL`.
- `src/db/queries.ts` — `claimJob` (guarded, `IN ('QUEUED','PROCESSING')`, `RETURNING`), `finalize`, `markFailed`. Good SQL quoting + BigInt-as-string.

## Known issues to fix 🔴

1. **`queries.ts` `finalize()` — parameter order is wrong (real bug).**
   SQL binds `"outputKey" = $3`, `"outputSize" = $2`, `WHERE id = $1`, but the values array is `[params.outputKey, params.outputSize.toString(), params.compressionId]`. So `$1` (WHERE id) gets `outputKey` and `$3` (outputKey) gets `compressionId` → it writes the id into `outputKey` and matches **no row** (0 updates).
   **Fix:** array must match the placeholders: `[params.compressionId, params.outputSize.toString(), params.outputKey]`.

2. **`publisher.ts` `publish()` is incomplete** — `redis.publish(channel, )` is missing the message. The message content is irrelevant (the API subscriber ignores the payload and just re-reads the DB), so any non-empty string works: `redis.publish(channel, compressionId)`.

3. **Env naming mismatch** — this worker calls the BullMQ Redis `REDIS_QUEUE_URL`; the API calls the same instance `QUEUE_REDIS_URL`. Not breaking (env is per-app), but align the names to avoid confusion.

## What's left — checklist ⬜

**Modules**
- ⬜ `src/db/s3.ts` — `S3Client` (MinIO endpoint, `forcePathStyle: true`); `download(sourceKey) -> tmp`; `upload(tmp -> outputKey)` streaming via `lib-storage`. Add env: `S3_ENDPOINT`, `MINIO_USER`, `MINIO_PASSWORD`, `BUCKET`.
- ⬜ `src/config/presets.ts` — map `HIGH/MID/LOW -> ffmpeg args` (see table below).
- ⬜ `src/ffmpeg.ts` — `spawn` ffmpeg (`ffmpeg-static` path), await exit, capture stderr, timeout + kill, `nice`/`-threads`.
- ⬜ `src/index.ts` — wire the BullMQ `Worker(QUEUE_NAME, processor, { connection: new IORedis(env.REDIS_QUEUE_URL, { maxRetriesPerRequest: null }) })` and run the job flow.
- ⬜ Fix the 3 known issues above.

**Robustness**
- ⬜ temp cleanup in `finally`
- ⬜ ffmpeg timeout + kill
- ⬜ CPU limit (`nice` / `-threads`)
- ⬜ graceful shutdown: `SIGTERM -> worker.close()`
- ⬜ error path: Sentry + `markFailed` only on last attempt + rethrow (see flow)

**Deploy**
- ⬜ `Dockerfile` (node + ffmpeg — `ffmpeg-static` bundles the binary, so a slim node image works)
- ⬜ add a `worker` service to the API repo's `compose.prod.yml` (`cpus: "1.5"`, `depends_on: redis healthy`, same `.env`)

## End-to-end flow

```
BullMQ Worker receives { compressionId } from queue "compressions" (VPS Redis)
  │
  1. claimJob(id)  — UPDATE QUEUED/PROCESSING -> PROCESSING RETURNING sourceKey, preset, userId
  │      └─ null? -> return (already COMPLETED/FAILED, duplicate: skip)
  2. publish(id)   -> SSE shows PROCESSING
  3. download(sourceKey) -> /tmp/{id}-src              (MinIO)
  4. args = presets[preset];  out = /tmp/{id}.mp4
  5. spawn ffmpeg (nice, -threads, timeout)            -> non-zero exit throws
  6. outputKey = compressed/{userId}/{id}
     upload(out -> outputKey) streaming;  size = fs.stat(out).size
  7. finalize({ compressionId: id, outputKey, outputSize: BigInt(size) })
  8. publish(id)   -> SSE shows COMPLETED
  │
  finally: rm /tmp/{id}-src, /tmp/{id}.mp4
```

**Error path (any throw):**
```
catch (err):
  Sentry.captureException(err)
  if (job.attemptsMade >= job.opts.attempts)   // last attempt
       markFailed({ compressionId: id, message: err.message }); publish(id)   // SSE -> FAILED
  throw err   // let BullMQ count the attempt + backoff
```
Only mark `FAILED` on the last attempt — otherwise the SSE would flash FAILED then re-process. `claimJob` including `PROCESSING` is what lets the retry re-enter.

## Presets (ffmpeg, libx264)

| Preset | CRF | Scale | x264 preset | Audio |
|--------|-----|-------|-------------|-------|
| `HIGH` | 22 | keep | `slow` | 160k |
| `MID` (default) | 26 | ≤1080p | `medium` | 128k |
| `LOW` | 30 | ≤720p | `veryfast` | 96k |

## Contracts with the API — do NOT break

- Queue name `"compressions"`, payload `{ compressionId }`.
- Publish channel `compression:{id}` on every transition (else the API's SSE never lights up).
- Postgres `Compression` columns: quote camelCase, sizes as BigInt/string. API owns migrations.
- Claim guard uses `status IN ('QUEUED','PROCESSING')`.
