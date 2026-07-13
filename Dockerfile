
# Download the dependencies
FROM node:24-alpine as deps
WORKDIR /deps
COPY package*.json ./
RUN npm ci 

# Builds the image
FROM node:24-alpine as builder
WORKDIR /build
COPY --from=deps /deps/node_modules ./node_modules
COPY . .
RUN npm run build
RUN npm prune --omit=dev

# Runs the app
FROM node:24-alpine as runner
WORKDIR /worker
ENV NODE_ENV=production

COPY --from=builder /build/package*.json ./
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/dist ./dist

USER node
CMD ["node", "dist/index.js"]





