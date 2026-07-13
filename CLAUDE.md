# CLAUDE.md

Guidance for working in this repository (the **worker** of the Saturn Video Compressor project).

## What this is

The **compression worker** (data plane) of the Saturn video compressor. It consumes a **BullMQ** queue, downloads the source video from object storage, runs **ffmpeg** to compress it, uploads the result back, and updates the compression row in Postgres.

It is a **separate repo** from the control-plane API (`saturn-api`). This worker runs on the same VPS as the API, MinIO, and the queue Redis.

## Relationship to the API (`saturn-api`)

- **API** = control plane: authenticates users, issues presigned upload URLs, tracks `Compression` rows, and — on `confirm-upload` — **enqueues** a job to BullMQ.
- **This worker** = data plane: consumes the queue, runs ffmpeg, and finalizes the row.
- The two communicate only through shared **contracts** (never import each other's code):
  - **Queue:** BullMQ queue name `"compressions"`, job payload `{ compressionId: string }`.
  - **Database:** the Postgres `Compression` table. The **API owns the schema and migrations** — this worker only reads/updates rows, and **never runs migrations**.
  - **SSE wake:** the worker `PUBLISH`es to Redis channel `compression:{id}` on each status transition so the API's SSE stream updates.

## Tech stack

- **Runtime/language:** Node.js + TypeScript, **CommonJS** (`"type": "commonjs"`). Relative imports are **extensionless** (`"./db"`, not `"./db.js"`).
- **Queue:** `bullmq` (consume) + `ioredis`.
- **Database:** **`pg`** (native driver, raw SQL — no Prisma). The DB surface is tiny (3 queries), so a generated client / schema duplication isn't worth it.
- **Object storage:** `@aws-sdk/client-s3` + `@aws-sdk/lib-storage` (MinIO is S3-compatible; streaming up/download for large files).
- **ffmpeg:** `ffmpeg-static` binary, spawned via `child_process` (no wrapper lib).
- **Validation:** `zod` (env). **Errors:** `@sentry/node`.

## Two Redis instances

- **`REDIS_QUEUE_URL`** — self-hosted Redis on the VPS, for **BullMQ**. (Note: the API calls this same instance `QUEUE_REDIS_URL` — keep in mind when wiring env.) BullMQ is chatty, so it must run on free local Redis, not a per-command billed one.
- **`REDIS_URL`** — **Upstash**, used only for **pub/sub**. The worker `PUBLISH`es status changes here; the API subscribes for its SSE stream. Low command volume.

## Data model (owned by the API)

Single `Compression` table. This worker only touches these columns:

- reads: `sourceKey`, `preset`, `userId`
- writes: `status`, `outputKey`, `outputSize`, `completedAt`, `error`

Conventions when writing raw SQL against it:

- **camelCase columns must be double-quoted** (`"sourceKey"`, `"userId"`, `"outputKey"`, `"outputSize"`, `"completedAt"`). Postgres folds unquoted identifiers to lowercase, so `SELECT sourceKey` → `sourcekey` → "column does not exist". All-lowercase columns (`id`, `status`, `preset`, `error`, `filename`) need no quotes.
- **Single quotes = string literal** (`'PROCESSING'`), double quotes = identifier/column. Easy to mix up.
- **Sizes are `BigInt` (`int8`).** `pg` returns them as **strings**; pass them back as strings. Never `Number()` a large size — precision loss beyond 2^53.
- Keep all column names / SQL centralized in `src/db/queries.ts` so a schema change from the API is a one-file update.

## Status lifecycle (the worker's part)

`QUEUED → PROCESSING → COMPLETED` (or `FAILED` from `PROCESSING`).

- **Claim (idempotency guard):** the transition to `PROCESSING` is a guarded `UPDATE ... WHERE id = $1 AND status IN ('QUEUED','PROCESSING') RETURNING ...`. Rows returned = this worker owns the job; `null` = it's already `COMPLETED`/`FAILED`, so the job is a duplicate and is skipped. `PROCESSING` is included so a BullMQ **retry** can re-enter the same job (BullMQ locks the job, so only one worker is ever active on it).

## Compression presets

Three presets, chosen at request time on the API and stored on the row (`preset`). Named by **output quality** (libx264, not x265 — x265 is too CPU-costly on a 2-vCPU VPS):

| Preset | CRF | Scale | x264 preset | Audio |
|--------|-----|-------|-------------|-------|
| `HIGH` (best quality) | 22 | keep | `slow` | 160k |
| `MID` (default) | 26 | ≤1080p | `medium` | 128k |
| `LOW` (smallest file) | 30 | ≤720p | `veryfast` | 96k |

## Job flow (per job)

1. BullMQ `Worker` receives `{ compressionId }` from the `compressions` queue.
2. `claimJob(id)` → guarded `QUEUED/PROCESSING → PROCESSING`, returns `{ sourceKey, preset, userId }` or `null` (skip duplicate).
3. `publish(id)` → SSE shows `PROCESSING`.
4. Download `sourceKey` from MinIO to a temp file.
5. Pick ffmpeg args by `preset`; run `ffmpeg` (with CPU limit, timeout/kill).
6. Upload the output to `compressed/{userId}/{compressionId}` (streaming); read its size.
7. `finalize({ compressionId, outputKey, outputSize })` → `COMPLETED`.
8. `publish(id)` → SSE shows `COMPLETED`.
9. `finally`: delete temp files.

On any error: `Sentry.captureException`; on the **last** BullMQ attempt, `markFailed(id, message)` + `publish(id)`; rethrow so BullMQ handles retry/backoff.

## Runtime sizing (VPS)

The VPS has **2 vCPU / 12 GB**. Run **1 worker, concurrency 1** — concurrent ffmpeg on 2 cores just contend. Cap the worker's CPU (`cpus: "1.5"` in compose + `nice`, and/or ffmpeg `-threads`) so the API and MinIO stay responsive. Clean temp files always; watch `/tmp` disk for large sources.

## Project structure

- `src/config/` — `env.ts` (zod), `constants.ts` (queue name), `types.ts`
- `src/db/` — `db.ts` (pg `Pool` + ioredis pub client), `queries.ts` (`claimJob`/`finalize`/`markFailed`), `publisher.ts`
- `src/index.ts` — BullMQ `Worker` wiring

## Common commands

```bash
npm run dev        # node --watch + tsx, loads .env
npm run build      # tsc -> dist/
npm run start      # node dist/index.js
npm run typecheck  # tsc --noEmit
```

## Environment variables

```
REDIS_QUEUE_URL   # VPS Redis for BullMQ
REDIS_URL         # Upstash, pub/sub
DATABASE_URL      # same Postgres as the API (SSL for Neon: sslmode=require)
# S3/MinIO (to add): S3_ENDPOINT, MINIO_USER, MINIO_PASSWORD, BUCKET
```

## Git workflow

- Conventional Commits, English (matches the API repo).
- Branch off the default branch; open PRs for review.

## Current status

Work in progress — see **`HANDOFF.md`** for exactly what's built, known bugs, and the remaining checklist before starting a session.
