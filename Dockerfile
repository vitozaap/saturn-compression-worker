
# ffmpeg + ffprobe 9.1 as fully static binaries (libc included, no system deps),
# multi-arch (the VPS is arm64). Pinned by digest: bump tag and digest together.
# https://github.com/wader/static-ffmpeg
FROM mwader/static-ffmpeg:9.1-1@sha256:52d9dd0ea1d6521e6205634f27bb187860b1c5a4bb8f7f1279aded27184ae138 AS ffmpeg

# Download the dependencies
FROM node:24-alpine AS deps
WORKDIR /deps
COPY package*.json ./
RUN npm ci 

# Builds the image
FROM node:24-alpine AS builder
WORKDIR /build
COPY --from=deps /deps/node_modules ./node_modules
COPY . .
RUN npm run build
RUN npm prune --omit=dev

# Runs the app
FROM node:24-alpine AS runner
WORKDIR /worker
ENV NODE_ENV=production

COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
# Fail the build if the binaries don't run on this base image.
RUN ffmpeg -hide_banner -version && ffprobe -hide_banner -version

COPY --from=builder /build/package*.json ./
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/dist ./dist

USER node
CMD ["node", "dist/index.js"]





