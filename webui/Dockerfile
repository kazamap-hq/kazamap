# syntax=docker/dockerfile:1

# The build context is the repository root (to include kazamap-shared, like api/Dockerfile).
#   docker build -f webui/Dockerfile .
# webui imports shared runtime code (ImportPlan validation, .dbf conversion, etc.), so it needs the code, not just the types.

# ---- fonts: build the map label fonts (pbf) (webui/fonts/build.sh) ----
# If what is fetched and built does not change, this stage comes from the cache.
# With the jp pack, 4 fontstacks and about 150 MB (35-40 MB each; the Japanese and kanji ranges are large). Without packs, the 2 Noto Sans ones.
# Dev (vite) serves public/fonts, so build them once by hand (npm run fonts in webui; public/fonts is not in git):
#   docker build -f webui/Dockerfile --build-context plugins=plugins --target fonts-out --output type=local,dest=webui/public/fonts .
# Fonts come from the core (webui/fonts/build.sh) and from region packs (build_all.sh builds them from the declarations in plugins/<id>/data/fonts.json;
# pack shell scripts are not run in this stage).
# plugins is a named build context (build.additional_contexts in compose; stack/docker-compose.yaml).
# KAZAMAP_PLUGINS (comma-separated ids) limits which packs are built (all packs in plugins when omitted).
# Declared sources are prebuilt pbf zips (for jp, the kazamap-hq/kazamap-fonts releases) or OTF/TTF. build_pbf_glyphs (a few minutes to compile in Rust)
# is installed only when there is an OTF/TTF declaration (jq reads the declarations).
# The packs to build are decided by gen.mjs --list0 (KAZAMAP_PLUGINS, bundled packs and id overlaps resolved the same way as plugins.gen.ts;
# plugins/ is not globbed). The gen.mjs list uses only node's standard modules.
FROM node:24-bookworm-slim AS pack-list
ARG KAZAMAP_PLUGINS=""
# Pack ids to include without an official signature (named by the administrator; the UI marks them as unreviewed. plugin-api/gen.mjs)
ARG KAZAMAP_PLUGINS_UNSIGNED=""
COPY plugin-api/ /plugin-api/
COPY --from=plugins . /plugins/
COPY webui/bin/prune_plugins.mjs /prune_plugins.mjs
# Packs not included (excluded by KAZAMAP_PLUGINS) are removed from /plugins here; later stages (fonts, builder) take this /plugins.
# The web UI globs (languages, guides, UI fonts) make chunks even for packs that are only present, so without removing them the bundle would depend on
# what is in the directory and not match the error report manifest. Changes to excluded packs no longer bust the fonts stage cache either (bin/prune_plugins.mjs).
# --list0 does not check code, so it is never narrower than the packs the builder's gen.mjs loads.
RUN KAZAMAP_PLUGINS="$KAZAMAP_PLUGINS" KAZAMAP_PLUGINS_UNSIGNED="$KAZAMAP_PLUGINS_UNSIGNED" node /plugin-api/gen.mjs --list0 > /packs.list0 \
    && node /prune_plugins.mjs /packs.list0 /plugins

FROM rust:1-slim AS fonts
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates unzip jq cmake g++ make zlib1g-dev \
    && rm -rf /var/lib/apt/lists/*
COPY --from=pack-list /plugins/ /plugins/
COPY --from=pack-list /packs.list0 /packs.list0
# The crate builds its bundled FreeType (its libpng looks for zlib.h, hence zlib1g-dev)
# jq failures on malformed declarations are discarded (build_all.sh stops on them)
RUN if xargs -0 -I{} sh -c '[ ! -f "$1/data/fonts.json" ] || jq -r ".sources[]?.url? // empty" "$1/data/fonts.json" 2>/dev/null' _ {} < /packs.list0 | grep -Eq '\.(otf|ttf)$'; then cargo install build_pbf_glyphs --version 1.5.1 --locked; fi
COPY webui/fonts/ /fonts-src/
RUN xargs -0 sh /fonts-src/build_all.sh /out < /packs.list0

FROM scratch AS fonts-out
COPY --from=fonts /out /

# ---- builder: generate static files with vite build ----
FROM node:24-bookworm-slim AS builder

# package.json refers to kazamap-shared as "../shared", so put it at ../shared as seen from /app (= /shared).
# vite resolves shared's own dependencies (zod, ansuko, etc.) from /shared/node_modules.
WORKDIR /shared
COPY shared/package*.json ./
RUN npm ci
COPY shared/ ./
# The region pack contract (kazamap-plugin-api; shared reads its constants, and gen.mjs lives here). It has no dependencies, so no npm ci
COPY plugin-api/ /plugin-api/
# Region packs, next to shared (/plugins). KAZAMAP_PLUGINS limits which packs are included.
# plugins.gen.ts and the guarded copies are made after npm ci, which installs TypeScript (below).
ARG KAZAMAP_PLUGINS=""
# Packs included even if they fail the code check (only named ones a human has reviewed. plugin-api/gen.mjs)
ARG KAZAMAP_PLUGINS_CHECK_EXEMPT=""
# Pack ids to include without an official signature (named by the administrator; the UI marks them as unreviewed. plugin-api/gen.mjs)
ARG KAZAMAP_PLUGINS_UNSIGNED=""
# With excluded packs removed (pack-list stage)
COPY --from=pack-list /plugins/ /plugins/
# Guides (the core English version, opened from the UI; src/guides reads ../docs/guide as seen from /app. Translations are in packs' guides/)
COPY docs/guide/ /docs/guide/

WORKDIR /app
COPY webui/package*.json ./
RUN npm ci
# plugins.gen.ts and the guarded copies of packs' shared/ (/shared/plugins.guarded/; the a[k] rewrite uses the web UI's TypeScript).
# The prebuild of npm run build runs it again too.
RUN KAZAMAP_PLUGINS="$KAZAMAP_PLUGINS" KAZAMAP_PLUGINS_CHECK_EXEMPT="$KAZAMAP_PLUGINS_CHECK_EXEMPT" KAZAMAP_PLUGINS_UNSIGNED="$KAZAMAP_PLUGINS_UNSIGNED" node /plugin-api/gen.mjs

# The kazamap version (version in the root package.json; same number as the api. vite.config.ts reads ../package.json and bakes it in)
COPY package.json /package.json
# kazamap's own license for THIRD_PARTY_NOTICES.txt (shared/tools/third_party_notices.mjs reads it from /shared/tools/../..)
COPY LICENSE NOTICE /
COPY webui/ ./
# Firebase sign-in (only needed for type: firebase in auth.yaml). Values from the "Web app" in the Firebase console.
# Public values shipped to the browser (not secrets). projectId must match project_id in auth.yaml (otherwise the sign-in screen shows an error). Rebuild after changing them
ARG VITE_FIREBASE_API_KEY=""
ARG VITE_FIREBASE_AUTH_DOMAIN=""
ARG VITE_FIREBASE_PROJECT_ID=""
# The prebuild gen.mjs copies the packs' basemap styles (data/styles) to public/basemaps (--styles-out)
# Source maps (/app/sourcemaps outside dist; not in the shipped image) are built only when 1. Set by the kazamap-ops error-manifest workflow
ARG KAZAMAP_SOURCEMAP=""
RUN npm run build

# ---- runtime: serve static files with nginx ----
FROM nginx:1.27-alpine
# SPA fallback + reverse proxy to the api / tile-server.
# The official image's entrypoint runs envsubst only on /etc/nginx/templates/*.template and writes the result to conf.d/
# (default.conf of the same name replaces the image's default). A template placed in conf.d/ is not processed.
COPY webui/nginx.conf.template /etc/nginx/templates/default.conf.template
# Template defaults (envsubst cannot handle `${VAR:-default}`, so they live here). Overridden by environment in compose.
# NGINX_ENVSUBST_FILTER limits substitution to these 4 variables, so other environment variables that share a name with an nginx variable do not break it
# WEBUI_CSP_MODE is the web UI CSP mode (report, enforce, off; see the top of nginx.conf.template)
# NGINX_LOCAL_RESOLVERS is the DNS list that the official image's entrypoint (15-local-resolvers.envsh) builds from /etc/resolv.conf when
# NGINX_ENTRYPOINT_LOCAL_RESOLVERS is set (the resolver that re-resolves the api and tile names; upstream in nginx.conf.template. Needs 1.27.3 or later)
ENV API_PORT=3000 \
    TILE_PORT=3030 \
    WEBUI_CSP_MODE=report \
    NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
    NGINX_ENVSUBST_FILTER="^(API_PORT|TILE_PORT|WEBUI_CSP_MODE|NGINX_LOCAL_RESOLVERS)$"
COPY --from=builder /app/dist /usr/share/nginx/html
COPY --from=fonts /out /usr/share/nginx/html/fonts

EXPOSE 80
# Starts with the nginx image's default CMD (nginx -g 'daemon off;')
