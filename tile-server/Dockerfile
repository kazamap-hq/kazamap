# syntax=docker/dockerfile:1

# The build context is the repository root (to bundle kazamap-shared).
#   docker build -f tile-server/Dockerfile .
# compose (tile-server/docker-compose.yaml and the stack override) calls it with the root as context.

# ---- builder: bundle build on node ----
FROM node:24-bookworm-slim AS builder

# kazamap-shared is referenced as "file:../shared" in package.json, so it goes at ../shared as seen from /app (= /shared).
# shared's own dependencies (ansuko/pg/js-yaml etc.) are resolved by esbuild and tsc from /shared/node_modules.
WORKDIR /shared
COPY shared/package*.json ./
RUN npm ci
COPY shared/ ./
# Region pack contract (kazamap-plugin-api; shared/types/auth.ts and others read its constants. Same as the api Dockerfile). It has no dependencies, so no npm ci
COPY plugin-api/ /plugin-api/
# English UI texts (types only: UiTexts in plugin-api/ui_texts.ts reads them with typeof; unused at runtime. Same as the api Dockerfile)
COPY webui/src/locales/en_US/ /webui/src/locales/en_US/

WORKDIR /app

# Install dependencies first so the Docker layer cache is used
COPY tile-server/package*.json ./
RUN npm ci

# kazamap's own license for THIRD_PARTY_NOTICES.txt (shared/tools/third_party_notices.mjs reads it from /shared/tools/../..)
COPY LICENSE NOTICE /
# kazamap's version (version in the root package.json; bin/build.sh reads ../package.json and bakes it into KAZAMAP_BUILD_ID. Same as the api Dockerfile)
COPY package.json /package.json
# Copy all sources and build (bin/build.sh generates dist/)
COPY tile-server/ ./
# Source maps (in /app/sourcemaps, outside dist; not shipped in the image) are built only when this is 1. Set by the error-manifest workflow of kazamap-ops
ARG KAZAMAP_SOURCEMAP=""
RUN npm run build

# ---- runtime: a light image with only the bundled output ----
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

# Unpack the contents of dist directly under /app.
#  - app.js        : single bundle including dependencies
#  - migrate.js    : standalone migrate bundle (the entrypoint runs it on every start)
#  - cli.js        : admin CLI (kazamap-tile; run with docker exec or ECS Exec)
#  - migrate/      : SQL files (migrate.js reads __dirname/../migrate)
#  - config/       : where db.yaml etc. are generated (the bootstrap result from DATABASE_URL is written here)
#  - package.json  : { "type": "commonjs" } (runs only what is under dist as CJS)
COPY --from=builder /app/dist ./
COPY --from=builder /app/docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh
# Put the admin CLI on PATH (kazamap-tile config check, tenant setup, migrate, etc.; src/cli.ts)
RUN printf '#!/bin/sh\nexec node /app/cli.js "$@"\n' > /usr/local/bin/kazamap-tile && chmod +x /usr/local/bin/kazamap-tile

# Run as node (UID 1000, already in the node image), not root. Only the directories below are writable;
# the program itself (dist under /app) stays owned by root and cannot be modified. A named volume takes over the owner of these directories on first mount.
# A volume created by an older image (which ran as root) stays owned by root, so a one-time chown is needed (docker-entrypoint.sh stops and prints the steps when it cannot write).
# kazamap-tile run with docker exec also runs as node (so the owner of servers.yaml written by tenant add matches the server)
#  - /var/lib/kazamap-tile : CONFIG_DIR (db.yaml, servers.yaml, destinations.yaml; the compose / ECS volume)
#  - /var/lib/kazamap-keys : key that encrypts config secrets (default of KZ_CONFIG_KEY_FILE)
#  - /var/lib/kazamap-tile-api-key : key shared with the api, created when TILE_SERVER_API_KEY is empty (TILE_SERVER_API_KEY_FILE in compose)
#  - /app/config, cache, pmtiles, render-assets : defaults of CONFIG_DIR, LOCAL_CACHE_DIR, PMTILES_DIR, RENDER_ASSET_DIR
RUN mkdir -p /var/lib/kazamap-tile /var/lib/kazamap-keys /var/lib/kazamap-tile-api-key /app/config /app/cache /app/pmtiles /app/render-assets \
    && chown node:node /var/lib/kazamap-tile /var/lib/kazamap-keys /var/lib/kazamap-tile-api-key /app/config /app/cache /app/pmtiles /app/render-assets \
    && chmod 700 /var/lib/kazamap-keys /var/lib/kazamap-tile-api-key
USER node

EXPOSE 3030
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "app.js"]
