# syntax=docker/dockerfile:1

# The build context is the repository root (so kazamap-shared can be bundled; same as tile-server/Dockerfile).
#   docker build -f api/Dockerfile --build-context plugins=plugins .
# plugins is a named build context (where region packs live; build.additional_contexts in compose).

# ---- base: node with GDAL (raster import calls gdalinfo / gdal_translate).
# The gdal-bin of bookworm is GDAL 3.6.2 (COG, GTiff, PNG and JPEG drivers). It grows /usr from 241 MB to 486 MB.
# The dev compose stops at the builder stage and runs it, so both builder and runtime start from here.
FROM node:24-bookworm-slim AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends gdal-bin \
    && rm -rf /var/lib/apt/lists/*

# ---- builder: bundle build on Debian (node) ----
FROM base AS builder

# kazamap-shared is referenced as "file:../shared" in package.json, so it goes to ../shared as seen from /app (= /shared).
# The dependencies of shared itself (ansuko/pg/js-yaml etc.) are resolved by esbuild and tsc from /shared/node_modules.
WORKDIR /shared
COPY shared/package*.json ./
RUN npm ci
COPY shared/ ./
# Region pack contract (kazamap-plugin-api): shared reads its contract constants, and gen.mjs lives here. It has no dependencies, so no npm ci.
COPY plugin-api/ /plugin-api/
# English UI texts (types only: UiTexts in plugin-api/ui_texts.ts reads them with typeof). Not used at runtime.
COPY webui/src/locales/en_US/ /webui/src/locales/en_US/
# Region packs, placed next to shared (/plugins). KAZAMAP_PLUGINS narrows which packs are included.
ARG KAZAMAP_PLUGINS=""
# SECURITY (region packs): packs included even if they fail the code check (plugin-api/gen.mjs).
# When changing: only name packs that a person has reviewed.
ARG KAZAMAP_PLUGINS_CHECK_EXEMPT=""
# SECURITY (region packs): ids of packs included without the official signature (named by the admin; the UI shows them as unreviewed;
# plugin-api/gen.mjs).
ARG KAZAMAP_PLUGINS_UNSIGNED=""
COPY --from=plugins . /plugins/

WORKDIR /app

# Install the dependencies first so the layer cache works.
COPY api/package*.json ./
RUN npm ci
# plugins.gen.ts and the guarded copies of the packs' shared/ (/shared/plugins.guarded/). Rewriting a[k] needs TypeScript, so this runs after npm ci.
# bin/build.sh generates them again (the dev compose stops at builder, so they are generated here as well).
RUN KAZAMAP_PLUGINS="$KAZAMAP_PLUGINS" KAZAMAP_PLUGINS_CHECK_EXEMPT="$KAZAMAP_PLUGINS_CHECK_EXEMPT" KAZAMAP_PLUGINS_UNSIGNED="$KAZAMAP_PLUGINS_UNSIGNED" node /plugin-api/gen.mjs

# kazamap version (version in the root package.json, the same number as the web UI; bin/build.sh reads ../package.json and bakes it in).
COPY package.json /package.json
# The license of kazamap itself for THIRD_PARTY_NOTICES.txt (shared/tools/third_party_notices.mjs reads it from /shared/tools/../..).
COPY LICENSE NOTICE /
# Copy the sources and build (bin/build.sh generates dist/).
COPY api/ ./
# Source maps (/app/sourcemaps, outside dist; not in the distributed image) are built only when this is 1.
# The error-manifest workflow of kazamap-ops sets it.
ARG KAZAMAP_SOURCEMAP=""
RUN npm run build

# ---- runtime: image with only the bundled output (GDAL comes from base) ----
FROM base
WORKDIR /app
ENV NODE_ENV=production

# Expand the contents of dist directly into /app.
#  - app.js        : single bundle including the dependencies
#  - migrate.js    : standalone migrate bundle
#  - cli.js        : server admin CLI (kazamap; docker compose exec api kazamap ...)
#  - migrate/      : SQL files (migrate.js refers to __dirname/../migrate)
#  - package.json  : { "type": "commonjs" } (only dist runs as CJS)
#  - libpg-query.wasm : WASM that libpg-query reads from next to __dirname
#  - config/ , .env : read by node-config / dotenv from cwd (=/app)
# With cwd at /app, both the config and the wasm paths line up.
COPY --from=builder /app/dist ./
#  - duckdb_extensions/ : DuckDB extensions (inside dist; bin/install_duckdb_extensions.mjs)
#  - node_modules/@duckdb : @duckdb/node-api has native bindings, so it is not bundled; the copy installed in builder
#    (node-bindings-* for this platform) is used as is. detect-libc is a dependency of node-bindings
COPY --from=builder /app/node_modules/@duckdb ./node_modules/@duckdb
COPY --from=builder /app/node_modules/detect-libc ./node_modules/detect-libc
COPY --from=builder /app/docker-entrypoint.sh ./
# Guide texts (English; get_guide of /mcp and kazamap://guides/{guide}). src/manager/guides.ts reads them from ../docs/guide next to cwd (/app).
COPY docs/guide /docs/guide
RUN chmod +x docker-entrypoint.sh
# Put the server admin CLI on PATH (kazamap first-admin status|cancel|reissue etc.; src/cli.ts). Same shape as kazamap-tile in tile-server.
RUN printf '#!/bin/sh\nexec node --disallow-code-generation-from-strings /app/cli.js "$@"\n' > /usr/local/bin/kazamap && chmod +x /usr/local/bin/kazamap

# Mount point of the key shared with tile-server (tile_api_key in compose; the api only reads it). An empty volume takes the owner from the image
# that mounts it first, so it belongs to node here too: tile-server runs as node and must be able to write.
RUN install -d -o node -g node -m 700 /var/lib/kazamap-tile-api-key

EXPOSE 3000
ENTRYPOINT ["./docker-entrypoint.sh"]
# SECURITY (code generation): strings must not become code (blocks eval and new Function), so pack code that reaches Function
# through a loophole still cannot run arbitrary code. Dependencies (lodash, zod, msgpackr, get-intrinsic etc.) take another path when it is unavailable.
# Import child processes (fork) inherit execArgv. It is also set in NODE_OPTIONS so it still holds when CMD is overridden.
# When changing: users who add to NODE_OPTIONS must keep --disallow-code-generation-from-strings.
ENV NODE_OPTIONS=--disallow-code-generation-from-strings
CMD ["node", "--disallow-code-generation-from-strings", "app.js"]
