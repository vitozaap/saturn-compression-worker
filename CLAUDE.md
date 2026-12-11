# CLAUDE.md

Guidance for working in this repository (the **worker** of Squish/Proteu — video compressor and media converter; the repo keeps the legacy `saturn` name).

## What this is

The **worker** (data plane) of the compressor and the converter. It consumes two **BullMQ** queues (`compressions`, `conversions`), downloads the source from object storage, runs **ffmpeg** (compress, or convert to another format), uploads the result back, and updates the row in Postgres.

It is a **separate repo** from the control-plane API (`saturn-api`). This worker and the queue Redis run on the VPS (Oracle); the API runs on Railway; object storage is Cloudflare R2.

## Relationship to the API (`saturn-api`)

- **API** = control plane: authenticates users, issues presigned upload URLs, tracks `Compression`/`Conversion` rows, and — on `confirm-upload` — **enqueues** a job to BullMQ.
- **This worker** = data plane: consumes the queue, runs ffmpeg, and finalizes the row.
- The two communicate only through shared **contracts** (never import each other's code):
  - **Queues:** `"compressions"` (job `compress`, payload `{ compressionId: string }`) and `"conversions"` (job `convert`, payload `{ conversionId: string }`); `jobId` = the row id, 3 attempts with exponential backoff.
  - **Database:** the Postgres `compression` and `conversion` tables. The **API owns the schema and migrations** — this worker only reads/updates rows, and **never runs migrations**.
  - **Queue events (SSE):** the API listens to the queue's BullMQ `QueueEvents` to feed its SSE stream — there is **no pub/sub**. The worker's side of that contract:
    - `job.updateProgress(n)`, `n` an integer in 0–100, **right after the claim** (that is what flips the client to `PROCESSING`) and during the encode (`src/progress.ts`).
    - The row must hold the final state **before** the processor returns/throws: BullMQ emits `completed`/`failed` at that moment and the API reads the row on those events. `finalize`/`markFailed` therefore always run before returning/rethrowing.

## Tech stack

- **Runtime/language:** Node.js + TypeScript, **CommonJS** (`"type": "commonjs"`). Relative imports are **extensionless** (`"./db"`, not `"./db.js"`).
- **Queue:** `bullmq` (consume) + `ioredis`.
- **Database:** **`pg`** (native driver, raw SQL — no Prisma). The DB surface is tiny (4 queries), so a generated client / schema duplication isn't worth it.
- **Object storage:** Cloudflare R2 through its S3 API — `@aws-sdk/client-s3` + `@aws-sdk/lib-storage` (streaming up/download for large files). Client in `src/db/s3.ts`: `region: "auto"`, path-style, checksums only `WHEN_REQUIRED` (R2's checksum support differs from S3's).
- **ffmpeg:** **9.1**, static `ffmpeg` + `ffprobe` copied into the image from `mwader/static-ffmpeg` (pinned by digest in the `Dockerfile`; fully static, libc included, so they run on alpine). Spawned via `child_process` (no wrapper lib), binaries from `FFMPEG_PATH`/`FFPROBE_PATH` (default: `ffmpeg`/`ffprobe` on `PATH`). 7.1+ is required to read HEIC (HEIF tile grids). Locally, `brew install ffmpeg` — but brew's build has **no `libwebp`**, so WEBP output only works in the image (`npm run dev:infra`).
- **Validation:** `zod` (env). **Errors:** `@sentry/node`.
- **Lint/format:** Biome (`biome.jsonc`) — 4 spaces, no semicolons, double quotes, 120 cols; only TS/JS/JSON formatted (Markdown/YAML off, JSON at 2 spaces); organize-imports off. ffmpeg argument arrays carry `// biome-ignore format` so each flag stays next to its value — keep that when adding args.

## Redis

A single self-hosted Redis on the VPS, **owned and deployed by this repo** (`compose.queue.yml`, `redis/`). It carries the jobs, the progress and the `completed`/`failed` events. There is no Upstash / pub/sub anymore.

- **Two listeners** (`redis/redis.conf`): `6379` plaintext, **only on the `saturn-net` Docker network** (not published) — the worker uses it (`WORKER_QUEUE_URL=redis://worker:<pass>@redis:6379`); `6380` **TLS**, published on the host — the API (Railway) uses it (`rediss://api:<pass>@<host>:6380`, the API's `REDIS_QUEUE_URL` + `REDIS_TLS_CA`).
- **TLS with a private CA** (`scripts/redis-tls.sh`): the server cert is signed by our own CA; the API trusts that CA (`REDIS_TLS_CA`), no Let's Encrypt/port 80/renewal involved. Server cert valid 825 days — regenerate with the same script (it reuses `ca.key`) before it expires. `ca.key` stays **offline**; only `ca.crt`, `redis.crt`, `redis.key` go to `~/saturn-queue/tls/` on the VPS.
- **ACL** (`redis/entrypoint.sh`, generated at start from `REDIS_API_PASSWORD` / `REDIS_WORKER_PASSWORD`): users `api` and `worker`, keys `~bull:*`, `+@all -@dangerous +info` (BullMQ reads `INFO` on connect). The `default` user is **off** — no unauthenticated access on either port. Verified with BullMQ (producer, `QueueEvents`, worker, progress, retries) over TLS.
- `maxmemory-policy noeviction` + AOF: an evicted lock/job key corrupts the queue.
- **Deploy:** the workflow copies the queue files to `~/saturn-queue` (same directory as before — the data volume is `saturn-queue_redis`), writes `.env` from the `QUEUE_ENV` secret (see `.env.queue.example`), and runs `docker compose -f compose.queue.yml up -d --wait` before the worker. A hash of config + entrypoint + `.env` is set as a label, so any change to them recreates the container; otherwise it keeps running untouched.
- **BullMQ events, as observed on 5.80:** a failed attempt that will be retried emits `delayed` (with backoff), not `failed`; `failed` comes only on the last attempt, followed by `retries-exhausted`.

## Data model (owned by the API)

Two tables, `compression` and `conversion`. This worker only touches these columns:

- reads: `sourceKey`, `userId`, plus `preset` (compression) or `sourceFormat`/`targetFormat` (conversion — `MediaFormat` enum, arrives as text: `'HEIC'`, `'JPG'`…)
- writes (both): `status`, `outputKey`, `outputSize`, `completedAt`, `error`

Conventions when writing raw SQL against it:

- **camelCase columns must be double-quoted** (`"sourceKey"`, `"userId"`, `"sourceFormat"`, `"targetFormat"`, `"outputKey"`, `"outputSize"`, `"completedAt"`). Postgres folds unquoted identifiers to lowercase, so `SELECT sourceKey` → `sourcekey` → "column does not exist". All-lowercase columns (`id`, `status`, `preset`, `error`, `filename`) need no quotes.
- **Single quotes = string literal** (`'PROCESSING'`), double quotes = identifier/column. Easy to mix up.
- **Sizes are `BigInt` (`int8`).** `pg` returns them as **strings**; pass them back as strings. Never `Number()` a large size — precision loss beyond 2^53.
- Keep all column names / SQL centralized in `src/db/queries.ts` so a schema change from the API is a one-file update.

## Status lifecycle (the worker's part)

`QUEUED → PROCESSING → COMPLETED` (or `FAILED` from `PROCESSING`).

- **Claim (idempotency guard):** the transition to `PROCESSING` is a guarded `UPDATE ... WHERE id = $1 AND status IN ('QUEUED','PROCESSING') RETURNING ...`. Rows returned = this worker owns the job; `null` = it's already `COMPLETED`/`FAILED`, so the job is a duplicate and is skipped. `PROCESSING` is included so a BullMQ **retry** can re-enter the same job (BullMQ locks the job, so only one worker is ever active on it).

## Compression presets

Three presets, chosen at request time on the API and stored on the row (`preset`). Named by **output quality** (libx264, not x265 — x265 is too CPU-costly on the VPS's 4 CPUs):

| Preset | CRF | Scale | x264 preset | Audio |
|--------|-----|-------|-------------|-------|
| `HIGH` (best quality) | 22 | keep | `medium` | 160k |
| `MID` (default) | 26 | ≤1080p | `faster` | 128k |
| `LOW` (smallest file) | 30 | ≤720p | `veryfast` | 96k |

Config and args in `src/ffmpeg/presets.ts` (`PRESET_CONFIG`); the decisions per job in `src/jobs/compress/processor.ts`:

- **No fps cap** (product decision): the source frame rate is kept on every preset.
- **HIGH is `medium`, not `slow`:** measured on a 1440p60 clip, 17% less CPU / 25% less wall time for a 2.9% bigger file at the same VMAF (96.77).
- **Scale is `flags=bicubic`** (ffmpeg's default, spelled out): `bilinear`/`area` saved ~5% CPU but dropped VMAF 92.0 → 85.1/87.2.
- **Maps:** `-map 0:V:0 -map 0:a:0? -sn -dn` — first non-cover-art video, first audio; timecode/data/subtitle tracks dropped.
- **Audio copy:** source AAC at or under the preset's bitrate → `-c:a copy`.
- **Fast path (remux):** the source video is "copyable" (H.264, yuv420p/yuvj420p, SDR, progressive, displayed height within the cap) **and** lean (video bits per pixel per frame ≤ `leanBpp`: HIGH 0.015, MID 0.01, LOW 0.006) → `-c:v copy` only, seconds instead of minutes. The thresholds sit below what each preset's own encode produced on a screen recording (most compressible content).
- **Output ≥ source fallback:** if the encode is not smaller than the source and the source video is copyable, remux the source too and deliver the smaller file. A non-copyable source (HEVC, 10-bit, over the cap) keeps the encode even when bigger — it still buys H.264 compatibility.
- **Content check:** no readable video stream → `MediaError` "O arquivo não é uma mídia válida." (no retries). Other compression errors still store the raw message.
- **Timeout:** `encodeTimeoutMs` = frames × output megapixels / `mpPerSecond` (pessimistic x264 throughput on 2 Ampere cores) × 3, clamped to 15 min–4 h; unknown duration/fps → the 30 min default. Remuxes and conversions use the 30 min default.

## Conversion recipes

One file per job; the API validated the pair against its matrix (`conversion.formats.ts` in the API) before enqueueing. Recipes live in `src/jobs/convert/recipes.ts`; the output file gets the target's extension (that picks the muxer) and goes to `converted/{userId}/{conversionId}.{ext}` with the target's `Content-Type`.

| Target | Encode | Notes |
|--------|--------|-------|
| `MP4`, `MOV`, `MKV` | libx264 `faster` CRF 23, yuv420p, even dims + AAC 160k | `+faststart` on MP4/MOV; keeps resolution |
| `WEBM` | libvpx-vp9 CRF 33, **`-deadline realtime -cpu-used 8`** + Opus 128k | "good"/cpu-used 5 was ~5x slower at the same SSIM (~60% smaller file) |
| `GIF` | 12 fps, ≤480 px wide, palettegen/paletteuse, no audio | **first 15 s** only |
| `MP3` / `M4A` / `WAV` | libmp3lame `-q:a 2` / AAC 192k / pcm_s16le | first audio stream; no audio → `MediaError` |
| `JPG` | mjpeg `-q:v 2` | flattened on white (alpha would show garbage RGB) |
| `PNG` | png | keeps alpha |
| `WEBP` | libwebp quality 85 | keeps alpha |
| `AVIF` | libaom-av1 still picture, CRF 30, cpu-used 6 | smaller than libsvtav1 at the same speed; drops alpha → flattened on white |

- **Video maps:** `-map 0:v:0 -map 0:a:0? -sn -dn` — subtitle/data/extra tracks are dropped (the target may not accept them). **Images take no `-map`:** for HEIC the default selection is the stitched tile grid; `0:v:0` would be one 512×512 tile.
- **HEIC** is decoded to `heic.png` in the job's temp dir first: ffmpeg stitches the tile grid with an internal complex filtergraph, and a `-vf` (the flatten) can't be added to such a stream. EXIF/HEIF orientation is applied on decode.
- **Content check:** `probeMedia` (ffprobe) runs before encoding. Unreadable file / no streams → "O arquivo não é uma mídia válida."; audio target without audio → "O vídeo não tem áudio.". Both are `MediaError` (an `UnrecoverableError`): no retries, the row goes `FAILED` on the first attempt. Any other error is stored as "Falha ao converter o arquivo." (the real error, ffmpeg stderr included, goes to the logs). Compressions still store the raw error message.
- Images have no live progress (0 → `COMPLETED`); video/audio progress is relative to `min(duration, 15 s)` for GIF.

## Job flow (per job)

1. The scheduler (`src/scheduler.ts`) fetches `{ compressionId }` from the `compressions` queue and hands it to `runJob` (`src/jobs/run-job.ts`) with the compression processor (`src/jobs/compress/processor.ts`).
2. `claimCompression(id)` → guarded `QUEUED/PROCESSING → PROCESSING`, returns `{ sourceKey, preset, userId }` or `null` (skip duplicate).
3. `job.updateProgress(0)` → SSE shows `PROCESSING`.
4. Download `sourceKey` from R2 to a temp file.
5. Probe the source (`src/ffmpeg/probe.ts`: duration, codec, size, fps, bitrate, pix_fmt, transfer, rotation, audio codec/bitrate); no video → `MediaError`.
6. Already lean → remux; otherwise encode with the preset's args (CPU limit, dynamic timeout/kill), then fall back to a remux if the encode isn't smaller (see *Compression presets*). ffmpeg's `-progress pipe:1` gives the encoded time → `job.updateProgress(encoded / duration)`.
7. Upload the output to `compressed/{userId}/{compressionId}` (streaming); read its size.
8. `finalize({ compressionId, outputKey, outputSize })` → `COMPLETED`. Returning makes BullMQ emit `completed` → SSE shows `COMPLETED`.
9. `finally`: delete temp files.

On any error: on the **last** BullMQ attempt (or right away for an `UnrecoverableError`), `markFailed(id, processor.errorMessage(err))`; rethrow so BullMQ handles retry/backoff (and emits `failed`).

A conversion runs the same flow through `src/jobs/convert/processor.ts`: `claimConversion` → download → `probeMedia` (content check) → recipe for `targetFormat` → upload to `converted/{userId}/{conversionId}.{ext}` → `finalize`.

### Progress

- **Duration:** `probe.ts` runs `ffprobe -show_format -show_streams` (JSON). Unknown duration (`N/A`, probe failure) → no live progress, the client just sees `PROCESSING` until the end.
- **Encode:** `runFfmpeg(..., onProgress)` adds `-nostats -progress pipe:1` and reads `out_time_us` from stdout. Without `onProgress`, stdout stays ignored (a pipe nobody reads would stall ffmpeg).
- **Reporter** (`src/progress.ts`): integer percent, sent only when it changes and at most once per second, **capped at 99** (100 is the `COMPLETED` status, after upload + finalize). Fire-and-forget: a Redis error is logged and never fails the job.
- Progress covers the encode only; during download it sits at 0 and during upload at 99. With R2 both now go over the internet, so large files spend noticeable time there — a candidate for per-phase progress.

## Runtime sizing (VPS)

The VPS has **4 vCPU / 18 GB**. Run **one worker** (no `deploy.replicas` in `compose.prod.yml`), **one job at a time, across all queues**, capped at **`cpus: "4"`** so each encode gets the whole VPS and finishes as fast as possible (speed per video over parallel jobs). ffmpeg uses `-threads $FFMPEG_THREADS` (default 4, must match `cpus`) for the decoder (before `-i`) and the encoder (after the args) plus `-filter_threads` (`src/ffmpeg/spawn.ts` — ffmpeg's "auto" counts the host's cores, not the quota) and `nice 10` so Redis stays responsive. Do not raise `WORKER_CONCURRENCY` (= scheduler slots): two encodes on the same 4 CPUs just contend. Clean temp files always (one dir per job, removed in `finally`); `/tmp` disk has to fit one source + output at a time (plus the decoded PNG of a HEIC — tens of MB for a 12 MP photo).

Docker's default `stop_grace_period` is 10s, so a deploy SIGKILLs in-flight encodes (now up to two) before `scheduler.stop()` finishes; they recover through BullMQ's stalled-job handling.

## Project structure

- `src/config/` — `env.ts` (zod), `constants.ts` (queue names), `types.ts`
- `src/db/` — `connections.ts` (pg `Pool` + BullMQ ioredis connection), `queries.ts` (`claimCompression`/`claimConversion`, `finalize`/`markFailed` per table), `s3.ts` (streaming download/upload)
- `src/ffmpeg/` — `presets.ts` (preset config, encode/copy args, fast-path checks, encode timeout), `filters.ts` (even-dimension scale, flatten on white), `spawn.ts` (run + threads + timeout + nice + progress), `probe.ts` (ffprobe: duration + video/audio stream info)
- `src/progress.ts` — throttled `job.updateProgress` reporter
- `src/jobs/` — `run-job.ts` (generic per-job flow: claim, progress 0, temp dir, download, upload, finalize/markFailed, cleanup), `types.ts` (`JobProcessor`), `errors.ts` (`MediaError`), `compress/processor.ts` (fast path / encode / fallback), `convert/` (`processor.ts`, `recipes.ts`)
- `src/bench.ts` — compression benchmark (file × preset → CSV: wall/CPU time, fps, size, VMAF, fast-path decision). Run it on the VPS inside the image, queue idle: `docker compose -f compose.prod.yml run --rm -v ~/corpus:/corpus worker node dist/bench.js /corpus > bench.csv`
- `src/scheduler.ts` — single-slot scheduler: fetches jobs manually from every queue (round-robin), renews locks, moves them to completed/failed
- `src/index.ts` — queue → handler wiring + graceful shutdown

## Common commands

```bash
npm run dev        # node --watch + tsx, loads .env.local only (never .env)
npm run dev:infra  # worker in a container on the API's proteu-net (compose.dev.yml), image ffmpeg
npm run build      # tsc -> dist/
npm run start      # node dist/index.js
npm run typecheck  # tsc --noEmit
npm run lint       # biome lint
npm run format     # biome format --write
npm run check      # biome check --write (format + safe lint fixes)
```

## Environment variables

```
WORKER_QUEUE_URL    # VPS Redis: redis://worker:<REDIS_WORKER_PASSWORD>@redis:6379 (internal, no TLS)
DATABASE_URL        # same Postgres as the API (SSL for Neon: sslmode=require)
S3_ENDPOINT         # R2: https://<ACCOUNT_ID>.r2.cloudflarestorage.com (no bucket)
BUCKET              # R2 bucket (dev uses its own bucket)
S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY  # R2 API token, Object Read & Write on BUCKET
WORKER_CONCURRENCY  # scheduler slots, across all queues; default 1, keep 1
FFMPEG_THREADS      # ffmpeg threads per encode; default 4, match compose cpus
FFMPEG_PATH, FFPROBE_PATH  # optional; default: ffmpeg/ffprobe on PATH
```

The queue Redis reads `~/saturn-queue/.env` (`QUEUE_ENV` secret): `REDIS_API_PASSWORD`, `REDIS_WORKER_PASSWORD` — see `.env.queue.example`.

## Git workflow

- Branch off `main`: `git fetch && git switch -c <type>/<short-name> origin/main` (`feat`, `fix`, `refactor`, `chore`, `docs`…). There is no `develop` branch.
- When the work is finished, open **one** PR straight to `main`; it is reviewed before merge. Merging it is the release: a push to `main` builds and deploys the worker to the VPS (`.github/workflows/deploy.yml`).
- Branch names, commits, and PR titles/descriptions in English, following Conventional Commits (matches the API and web repos).

## Current status

Compression is built and deployed; the converter (`conversions` queue) is built. `HANDOFF.md` is a historical snapshot from the scaffolding phase (2026-07-13) — this file is the source of truth.
