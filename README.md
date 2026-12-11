# Saturn Compression Worker

> **Squish** Worker que consome as filas de jobs, comprime vídeos e converte arquivos (vídeo, áudio e imagem, HEIC incluso) com ffmpeg e devolve o resultado pro object storage, reportando o progresso em tempo real.

[![Deploy](https://github.com/vitozaap/saturn-compression-worker/actions/workflows/deploy.yml/badge.svg)](https://github.com/vitozaap/saturn-compression-worker/actions/workflows/deploy.yml)
[![Último commit](https://img.shields.io/github/last-commit/vitozaap/saturn-compression-worker)](https://github.com/vitozaap/saturn-compression-worker/commits)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![ffmpeg](https://img.shields.io/badge/ffmpeg-libx264-007808?logo=ffmpeg&logoColor=white)](https://ffmpeg.org/)

Usado em conjunto com [saturn-api](https://github.com/vitozaap/saturn-api). Os dois repositórios comunicam-se por **contratos**:

| Contrato | Valor |
|----------|-------|
| Filas BullMQ | `"compressions"`, payload `{ compressionId }`; `"conversions"`, payload `{ conversionId }` |
| Banco | tabelas `compression` e `conversion` (a API é dona do schema e das migrations; o worker só lê/atualiza) |
| Eventos da fila | `job.updateProgress(n)` (0–100) logo após o claim e durante o encode; `completed`/`failed` emitidos pelo BullMQ. A API escuta via `QueueEvents` e repassa pelo SSE |

## Como funciona

```mermaid
flowchart LR
    QC[fila compressions] -->|"{ compressionId }"| S[scheduler<br/>1 job por vez,<br/>round-robin]
    QV[fila conversions] -->|"{ conversionId }"| S
    S --> C[claim<br/>UPDATE guardado]
    C -->|null = duplicado, skip| X[fim]
    C --> P0[updateProgress 0]
    P0 --> D[download fonte<br/>R2 → disco, streaming]
    D --> PR[ffprobe<br/>duração + streams]
    PR --> F[ffmpeg<br/>preset ou receita do formato]
    F -.->|-progress| P[updateProgress n]
    F --> U[upload resultado<br/>disco → R2, multipart]
    U --> Z[finalize<br/>COMPLETED + outputSize]
    Z --> E[BullMQ emite completed]
```

Um único worker pega **um job por vez, de qualquer uma das filas**: o `src/scheduler.ts` busca os jobs manualmente, alternando entre as filas, renova o lock enquanto o job roda e o move para `completed`/`failed`. O fluxo comum fica em `src/jobs/run-job.ts`; o que muda por fila (claim, ffmpeg, chave de saída, mensagem de erro) fica no processor de cada uma (`src/jobs/compress/`, `src/jobs/convert/`).

Por job:

1. **Claim idempotente** roda `UPDATE ... SET status = 'PROCESSING' WHERE id = $1 AND status IN ('QUEUED','PROCESSING') RETURNING ...`. Se não retorna row, o job é uma entrega duplicada (já `COMPLETED`/`FAILED`) e é ignorado. `PROCESSING` entra no guard pra permitir retry do BullMQ re-entrar no mesmo job.
2. **Download streaming** fonte vai do R2 direto pro disco usando `pipeline()`; o vídeo nunca é bufferizado inteiro na RAM (pode ter fontes muito grandes).
3. **ffmpeg** 9.1 estático (copiado da imagem `mwader/static-ffmpeg` no `Dockerfile`), chamado via `child_process.spawn`, com `-threads $FFMPEG_THREADS` (padrão 4) no decoder, nos filtros e no encoder (a cota do container), timeout proporcional ao vídeo + `SIGKILL` (input corrompido não pode segurar o slot pra sempre), prioridade reduzida (`nice`) pra não precarizar performance de API/Redis na mesma VPS.
4. **Progresso** — a duração da fonte vem do `ffprobe`; durante o encode, `-progress pipe:1` dá o tempo já codificado e o worker manda `job.updateProgress(%)`: só quando o inteiro muda, no máximo 1x por segundo, travado em 99 (o 100 é o `COMPLETED`). Sem duração conhecida, segue sem progresso.
5. **Upload multipart streaming** pelo package `@aws-sdk/lib-storage` sobe o resultado sem bufferizar.
6. **Finalize** seta status `COMPLETED` + `outputKey`/`outputSize` (`BigInt` — tamanho de vídeo estoura `Number`). Só depois disso o job retorna e o BullMQ emite `completed`, então a API já lê a row no estado final.
7. **Falha** seta status `FAILED` caso seja na **última tentativa** do BullMQ (3 attempts, backoff exponencial) — ou já na primeira, quando o erro é um `UnrecoverableError` (arquivo inválido) — e o erro é relançado pro BullMQ gerenciar o retry.
8. **Sempre** o diretório temporário do job (`/tmp/{id}-XXXX/`) é apagado no `finally`, sem nunca mascarar o erro real do job.

**Robustez:**

- **Graceful shutdown** — `SIGTERM`/`SIGINT` → `scheduler.stop()` para de buscar jobs e espera o encode em andamento terminar antes de derrubar o processo, depois drena pool do Postgres e conexões Redis. O Docker só espera 10 s (`stop_grace_period` padrão): um encode mais longo é morto no deploy e volta pela recuperação de jobs travados (stalled) do BullMQ.
- **Progresso best-effort** — falha no `updateProgress` só é logada, nunca derruba nem atrasa o encode.
- **Um worker, um job por vez, somando todas as filas** — o worker tem as 4 vCPU da VPS e entrega todas pra um único encode, pra cada vídeo ficar pronto o mais rápido possível; dois ffmpeg simultâneos só brigariam pelos mesmos cores. O `src/scheduler.ts` busca os jobs manualmente (round-robin entre as filas) para garantir isso.

## Presets de compressão

Nomeados por qualidade de saída (libx264 — x265 é caro demais pras 4 vCPU da VPS). Saída sempre `.mp4` com `+faststart` (streaming web) e `yuv420p` (compatibilidade ampla). O scale limita a **altura**, mantém aspect ratio e nunca faz upscale.

| Preset | CRF | Resolução | x264 preset | Áudio |
|--------|-----|-----------|-------------|-------|
| `HIGH` (melhor qualidade) | 22 | original | `medium` | AAC 160k |
| `MID` (padrão) | 26 | ≤1080p | `faster` | AAC 128k |
| `LOW` (menor arquivo) | 30 | ≤720p | `veryfast` | AAC 96k |

O fps da fonte é mantido. Pra não gastar CPU à toa:

- **Fast path:** fonte H.264 8-bit SDR, dentro do teto de resolução e já com poucos bits por pixel (abaixo do que o preset geraria) → só remux (`-c:v copy`), segundos em vez de minutos.
- **Saída ≥ entrada:** se o encode não ficou menor que a fonte e o vídeo da fonte pode ser copiado, entrega a fonte remuxada.
- **Áudio:** AAC já no bitrate do preset ou abaixo é copiado.
- **Timeout** proporcional ao trabalho (frames × pixels de saída), entre 15 min e 4 h.

Benchmark (`src/bench.ts`): roda cada arquivo × preset com os mesmos args do worker e gera um CSV com tempo, CPU, fps, tamanho e VMAF. Na VPS, com a fila parada:

```bash
docker compose -f compose.prod.yml run --rm -v ~/corpus:/corpus worker node dist/bench.js /corpus > bench.csv
```

## Conversões

Um arquivo por job. A API valida o par origem → destino contra a matriz dela antes de enfileirar (vídeo → MP4/WEBM/MOV/MKV/GIF/MP3/M4A/WAV; GIF → MP4/WEBM; imagem, HEIC incluso → JPG/PNG/WEBP/AVIF). A saída vai pra `converted/{userId}/{conversionId}.{ext}` com o `Content-Type` do formato.

| Destino | Encode |
|---------|--------|
| MP4 / MOV / MKV | H.264 (`faster`, CRF 23) + AAC 160k, resolução original |
| WEBM | VP9 (`realtime`, cpu-used 8) + Opus 128k |
| GIF | 12 fps, até 480 px de largura, paleta própria, sem som, **primeiros 15 s** |
| MP3 / M4A / WAV | só o áudio: MP3 VBR, AAC 192k, PCM 16 bits |
| JPG / AVIF | um frame; transparência vira fundo branco |
| PNG / WEBP | um frame; mantém a transparência |

- **HEIC** (foto de iPhone) é decodificado pra PNG antes: o ffmpeg monta a grade de tiles com um filtergraph interno, que não aceita outro filtro em cima. A orientação da foto é aplicada nessa etapa.
- **Arquivo inválido** (o `ffprobe` não lê, ou destino de áudio sem áudio na origem) falha na primeira tentativa, com mensagem amigável no `error`. Outras falhas gravam "Falha ao converter o arquivo." e deixam o erro completo no log.
- Imagens não têm progresso ao vivo (vão de 0 direto pra `COMPLETED`).

## Tecnologias

| Camada | Stack |
|--------|-------|
| Runtime | Node.js 24 + TypeScript strict (CommonJS) |
| Fila | [BullMQ](https://docs.bullmq.io/) (consumer) + [ioredis](https://github.com/redis/ioredis) |
| Banco | PostgreSQL via [pg](https://node-postgres.com/) usando puramente SQL. |
| Object storage | [Cloudflare R2](https://developers.cloudflare.com/r2/) via AWS SDK v3 (API S3) + [lib-storage](https://www.npmjs.com/package/@aws-sdk/lib-storage) |
| Vídeo | ffmpeg 9.1 estático ([static-ffmpeg](https://github.com/wader/static-ffmpeg), fixado por digest) via `child_process` |
| Validação | [zod](https://zod.dev/) (env fail-fast no boot) |
| Lint / format | [Biome](https://biomejs.dev/) |
| Deploy | Docker multi-stage → [ghcr.io](https://ghcr.io) → VPS ARM via GitHub Actions |

**Um Redis só, deployado por este repo** (`compose.queue.yml`): carrega os jobs, o progresso e os eventos que alimentam o SSE da API. O worker usa a porta interna `6379` (só na rede Docker); a API, que roda no Railway, usa a porta `6380` com **TLS** (certificado assinado por uma CA própria, gerado por `scripts/redis-tls.sh`). Os dois lados autenticam com usuários ACL (`api` e `worker`) restritos às chaves do BullMQ; o usuário padrão é desligado.

## Rodando localmente

Pré-requisitos: Node 24+, ffmpeg 7.1+ no `PATH` (`brew install ffmpeg`; ou aponte `FFMPEG_PATH`) e a infra local do [saturn-api](https://github.com/vitozaap/saturn-api) de pé (`npm run dev:infra` lá: Postgres, Redis e SeaweedFS no lugar do R2, com as migrations aplicadas).

```bash
# 1. Dependências (o ffmpeg vem do sistema: brew install ffmpeg)
npm ci

# 2. Ambiente (já aponta pra infra local da API, sem serviços em nuvem)
cp .env.example .env.local

# 3. Watch mode no host (lê só o .env.local)
npm run dev

# ou: em container, com o ffmpeg da imagem, na rede proteu-net da API
npm run dev:infra
```

| Variável | Descrição |
|----------|-----------|
| `WORKER_QUEUE_URL` | Redis do BullMQ: jobs, progresso e eventos (`redis://worker:<senha>@redis:6379` na VPS; `redis://localhost:6379` local) |
| `DATABASE_URL` | Postgres compartilhado com a API (`sslmode=require` no Neon) |
| `S3_ENDPOINT` | R2: `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` (sem o bucket); local, o SeaweedFS em `http://localhost:8333` |
| `BUCKET` | Bucket dos vídeos no R2; local, `proteu-dev` no SeaweedFS |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | Chaves de um token de API do R2 (Object Read & Write no bucket) |
| `WORKER_CONCURRENCY` | Jobs simultâneos do worker, somando as duas filas (padrão e recomendado: `1`) |
| `FFMPEG_THREADS` | Threads do ffmpeg por encode (decoder, filtros e encoder); igual ao `cpus` do container (padrão: `4`) |
| `FFMPEG_PATH` / `FFPROBE_PATH` | Opcional: caminho dos binários (padrão: os do `PATH`) |

O ffmpeg do brew não tem `libwebp`: saída WEBP só funciona na imagem Docker (`npm run dev:infra`).

Outros comandos:

```bash
npm run build       # tsc → dist/
npm run start       # node dist/index.js
npm run typecheck   # tsc --noEmit
npm run lint        # biome lint
npm run format      # biome format --write
npm run check       # formatação + correções seguras de lint
```

## Deploy

Push na `main` dispara o pipeline (`.github/workflows/deploy.yml`):

1. Build da imagem (multi-stage, ARM64) e push pro **ghcr.io**.
2. Copia `compose.queue.yml` + `redis/` pra `~/saturn-queue` e sobe o Redis da fila (`.env` vindo do secret `QUEUE_ENV`). Só recria o container quando a config, o entrypoint ou o `.env` mudam.
3. SSH na VPS → `docker compose pull && up` do worker.

Worker e Redis ficam na rede externa `saturn-net` (criada pelo próprio workflow). O worker fala com o Redis pela porta interna; só a porta TLS `6380` fica exposta, pra API no Railway.

**Uma vez só, antes do primeiro deploy:**

1. Gerar o certificado na sua máquina: `scripts/redis-tls.sh <dns-ou-ip-da-vps> -o tls`, copiar `ca.crt`, `redis.crt` e `redis.key` pra `~/saturn-queue/tls/` na VPS e guardar o `ca.key` fora dela.
2. Liberar a porta `6380/tcp` na security list da Oracle.
3. Criar o secret `QUEUE_ENV` (modelo em `.env.queue.example`) e colocar a senha do worker no `WORKER_QUEUE_URL` do `WORKER_ENV`.

## Estrutura

```
src/
├── config/        # env (zod), constantes da fila, types compartilhados
├── db/
│   ├── connections.ts   # pg Pool + conexão ioredis do BullMQ
│   ├── queries.ts       # claimCompression / claimConversion / finalize / markFailed (SQL centralizado)
│   └── s3.ts            # download/upload streaming (R2)
├── ffmpeg/
│   ├── presets.ts       # config por preset, args de encode/remux, fast path, timeout
│   ├── filters.ts       # escala com dimensões pares, flatten sobre branco
│   ├── probe.ts         # ffprobe: duração + info dos streams de vídeo/áudio
│   └── spawn.ts         # spawn + threads + timeout + nice + stderr + -progress
├── jobs/
│   ├── run-job.ts       # fluxo comum: claim, download, processor, upload, finalize/markFailed
│   ├── types.ts         # JobProcessor
│   ├── errors.ts        # MediaError (arquivo inválido, sem retry)
│   ├── compress/processor.ts  # fast path / encode / fallback saída ≥ entrada
│   └── convert/         # processor e receitas por formato de destino
├── bench.ts       # benchmark de compressão (CSV)
├── progress.ts    # job.updateProgress com throttle (0–99)
├── scheduler.ts   # slot único: busca manual nas filas (round-robin), lock, completed/failed
└── index.ts       # fila → handler + graceful shutdown
redis/
├── redis.conf     # portas 6379 (interna) e 6380 (TLS), AOF, noeviction
└── entrypoint.sh  # gera o ACL a partir das senhas do .env e sobe o redis
scripts/
└── redis-tls.sh   # gera a CA própria + certificado do servidor
compose.queue.yml  # Redis da fila (deployado em ~/saturn-queue)
```

## Referências

- [BullMQ — workers e concorrência](https://docs.bullmq.io/guide/workers/concurrency)
- [BullMQ — buscando jobs manualmente](https://docs.bullmq.io/patterns/manually-fetching-jobs)
- [static-ffmpeg — ffmpeg/ffprobe estáticos multi-arch](https://github.com/wader/static-ffmpeg)
- [ffmpeg — guia de encoding H.264 (CRF)](https://trac.ffmpeg.org/wiki/Encode/H.264)
- [Node.js — stream.pipeline e backpressure](https://nodejs.org/api/stream.html#streampipelinesource-transforms-destination-callback)
- [Cloudflare R2 — compatibilidade com a API S3](https://developers.cloudflare.com/r2/api/s3/api/)
- [pg — tipos numéricos e BigInt](https://node-postgres.com/features/types)
