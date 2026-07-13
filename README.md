# Saturn Compression Worker 🪐

> **Saturn Video Compressor** Worker que consome a fila de jobs, comprime vídeos com ffmpeg e devolve o resultado pro object storage, publicando cada transição de status em tempo real.

[![Deploy](https://github.com/vitozaap/saturn-compression-worker/actions/workflows/deploy.yml/badge.svg)](https://github.com/vitozaap/saturn-compression-worker/actions/workflows/deploy.yml)
[![Último commit](https://img.shields.io/github/last-commit/vitozaap/saturn-compression-worker)](https://github.com/vitozaap/saturn-compression-worker/commits)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![ffmpeg](https://img.shields.io/badge/ffmpeg-libx264-007808?logo=ffmpeg&logoColor=white)](https://ffmpeg.org/)

Usado em conjunto com [saturn-api](https://github.com/vitozaap/saturn-api). Os dois repositórios comunicam-se por **contratos**:

| Contrato | Valor |
|----------|-------|
| Fila BullMQ | `"compressions"`, payload `{ compressionId }` |
| Banco | tabela `Compression` (a API é dona do schema e das migrations; o worker só lê/atualiza) |
| Pub/sub | canal Redis `compression:{id}` a cada transição de status (acorda o SSE da API) |

## Como funciona

```mermaid
flowchart LR
    Q[BullMQ<br/>fila compressions] -->|"{ compressionId }"| C[claim<br/>UPDATE guardado]
    C -->|null = duplicado, skip| X[fim]
    C --> D[download fonte<br/>MinIO → disco, streaming]
    D --> F[ffmpeg<br/>preset HIGH/MID/LOW]
    F --> U[upload resultado<br/>disco → MinIO, multipart]
    U --> Z[finalize<br/>COMPLETED + outputSize]
    Z --> P[PUBLISH compression:id]
```

Por job:

1. **Claim idempotente** roda `UPDATE ... SET status = 'PROCESSING' WHERE id = $1 AND status IN ('QUEUED','PROCESSING') RETURNING ...`. Se não retorna row, o job é uma entrega duplicada (já `COMPLETED`/`FAILED`) e é ignorado. `PROCESSING` entra no guard pra permitir retry do BullMQ re-entrar no mesmo job.
2. **Download streaming** fonte vai do MinIO direto pro disco usando `pipeline()`; o vídeo nunca é bufferizado inteiro na RAM (pode ter fontes muito grandes).
3. **ffmpeg** Usado via binário do `ffmpeg-static` via `child_process.spawn`, com timeout de 30 min + `SIGKILL` (input corrompido não pode segurar o slot pra sempre), prioridade reduzida (`nice`) pra não precarizar performance de API/MinIO na mesma VPS.
4. **Upload multipart streaming** pelo package `@aws-sdk/lib-storage` sobe o resultado sem bufferizar.
5. **Finalize** seta status `COMPLETED` + `outputKey`/`outputSize` (`BigInt` — tamanho de vídeo estoura `Number`).
6. **Falha** seta status `FAILED` caso seja na **última tentativa** do BullMQ (3 attempts, backoff exponencial) e o erro é relançado pro BullMQ gerenciar o retry.
7. **Sempre** temp files deletados no `finally`, com `Promise.allSettled` pra nunca mascarar o erro real do job.

**Robustez:**

- **Graceful shutdown** — `SIGTERM`/`SIGINT` → `worker.close()` espera o encode em andamento terminar antes de derrubar o processo (deploy nunca mata um job no meio), depois drena pool do Postgres e conexões Redis.
- **Publish best-effort** caso tenha falha no pub/sub de status, não vai derrubar o worker (Status atrasa mas o job continua).
- **`concurrency: 1`** decisão consciente pra VPS pois tem apenas 2 vCPU: dois ffmpeg simultâneos brigam pelos mesmos cores e ambos ficam mais lentos.

## Presets de compressão

Nomeados por qualidade de saída (libx264 — x265 é caro demais pra 2 vCPU). Saída sempre `.mp4` com `+faststart` (streaming web) e `yuv420p` (compatibilidade ampla). O scale limita a **altura**, mantém aspect ratio e nunca faz upscale.

| Preset | CRF | Resolução | x264 preset | Áudio |
|--------|-----|-----------|-------------|-------|
| `HIGH` (melhor qualidade) | 22 | original | `slow` | AAC 160k |
| `MID` (padrão) | 26 | ≤1080p | `medium` | AAC 128k |
| `LOW` (menor arquivo) | 30 | ≤720p | `veryfast` | AAC 96k |

## Tecnologias

| Camada | Stack |
|--------|-------|
| Runtime | Node.js 24 + TypeScript strict (CommonJS) |
| Fila | [BullMQ](https://docs.bullmq.io/) (consumer) + [ioredis](https://github.com/redis/ioredis) |
| Banco | PostgreSQL via [pg](https://node-postgres.com/) usando puramente SQL. |
| Object storage | [MinIO](https://min.io/) via AWS SDK v3 (`forcePathStyle`) + [lib-storage](https://www.npmjs.com/package/@aws-sdk/lib-storage) |
| Vídeo | [ffmpeg-static](https://www.npmjs.com/package/ffmpeg-static) binário embutido via `child_process` |
| Validação | [zod](https://zod.dev/) (env fail-fast no boot) |
| Deploy | Docker multi-stage → [ghcr.io](https://ghcr.io) → VPS ARM via GitHub Actions |

**Dois Redis:** BullMQ dispara muitos comandos, então usa Redis self-hosted na VPS (`WORKER_QUEUE_URL`); o pub/sub de status usa Upstash (`STATUS_QUEUE_URL`), que cobra por comando mas tem volume bem mais baixo.

## Rodando localmente

Pré-requisitos: Node 24+, Postgres, Redis e MinIO acessíveis (o `compose.dev.yml` do [saturn-api](https://github.com/vitozaap/saturn-api) sobe tudo).

```bash
# 1. Dependências (baixa o binário do ffmpeg no postinstall)
npm ci

# 2. Ambiente
cp .env.example .env   # preencha as variáveis abaixo

# 3. Watch mode
npm run dev
```

| Variável | Descrição |
|----------|-----------|
| `WORKER_QUEUE_URL` | Redis do BullMQ (`redis://redis:6379` na VPS) |
| `STATUS_QUEUE_URL` | Redis do pub/sub de status (Upstash) |
| `DATABASE_URL` | Postgres compartilhado com a API (`sslmode=require` no Neon) |
| `S3_ENDPOINT` | MinIO (`http://minio:9000` interno na rede Docker) |
| `MINIO_USER` / `MINIO_PASSWORD` | Credenciais do MinIO |
| `BUCKET` | Bucket dos vídeos |

Outros comandos:

```bash
npm run build       # tsc → dist/
npm run start       # node dist/index.js
npm run typecheck   # tsc --noEmit
```

## Deploy

Push na `main` dispara o pipeline (`.github/workflows/deploy.yml`):

1. Build da imagem (multi-stage, ARM64) e push pro **ghcr.io**.
2. SSH na VPS → `docker compose pull && up`.

O container entra na rede externa `saturn-net`, compartilhada com API, MinIO e Redis (composes separados, `docker network create saturn-net` uma única vez na VM). O compose limita o worker a `cpus: "1.5"` pra API continuar responsiva durante os processos de compressão.

## Estrutura

```
src/
├── config/        # env (zod), constantes da fila, types compartilhados
├── db/
│   ├── connections.ts   # pg Pool + 2 conexões ioredis
│   ├── queries.ts       # claimJob / finalize / markFailed (SQL centralizado)
│   ├── publisher.ts     # PUBLISH compression:{id}
│   └── s3.ts            # download/upload streaming (MinIO)
├── ffmpeg/
│   ├── presets.ts       # args por preset (HIGH/MID/LOW)
│   └── spawn.ts         # spawn + timeout + nice + captura de stderr
└── index.ts       # BullMQ Worker: fluxo do job + graceful shutdown
```

## Referências

- [BullMQ — workers e concorrência](https://docs.bullmq.io/guide/workers/concurrency)
- [ffmpeg — guia de encoding H.264 (CRF)](https://trac.ffmpeg.org/wiki/Encode/H.264)
- [Node.js — stream.pipeline e backpressure](https://nodejs.org/api/stream.html#streampipelinesource-transforms-destination-callback)
- [MinIO — compatibilidade S3 e path-style](https://min.io/docs/minio/linux/developers/javascript/API.html)
- [pg — tipos numéricos e BigInt](https://node-postgres.com/features/types)
