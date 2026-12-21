#!/usr/bin/env bash
# Move to the api project root.
BASE_DIR=$(cd $(dirname $0); pwd)
cd $BASE_DIR/..

# Stop at the first failure so that a failed notice, copy or extension install never yields an incomplete image.
set -eo pipefail

# Remove the output directories (sourcemaps/ holds the source maps, see below).
rm -rf dist/ sourcemaps/

# Source maps are built only when KAZAMAP_SOURCEMAP=1 (the kazamap-ops workflow passes it as a --build-arg).
SOURCEMAP=$([ "${KAZAMAP_SOURCEMAP:-}" = 1 ] && echo --sourcemap=external || true)

# Build.
# src/cli.ts is the server admin CLI (kazamap); the Dockerfile installs it as /usr/local/bin/kazamap.
# src/worker/ingest_child.ts is the child process that reads import sources; it becomes dist/worker/ingest_child.js and the api forks it.
# @duckdb/node-api loads its native binding (.node) from a per-platform package, so it is not bundled
# (the Dockerfile runtime stage copies node_modules/@duckdb and detect-libc).
# gen.mjs --data-out copies each pack's data/ (region master data files) to dist/plugins/<pack dir>/data/.
# KAZAMAP_BUILD_ID is the version in the repository root package.json (same number as the web UI); it is returned to the web UI in a response header.
KAZAMAP_BUILD_ID=$(node -p "require('../package.json').version")
node ../plugin-api/gen.mjs --data-out dist/plugins && npx tsc --noEmit && npx esbuild src/app.ts src/migrate.ts src/cli.ts src/worker/ingest_child.ts --bundle --minify $SOURCEMAP --platform=node --outdir=dist --external:@duckdb/node-api "--define:process.env.KAZAMAP_BUILD_ID=\"$KAZAMAP_BUILD_ID\"" --metafile=dist/meta.json \
    || { echo "[build] gen.mjs, tsc or esbuild failed (dist is not created)" >&2; exit 1; }

# Third-party notices to ship: packages in the bundle, plus @duckdb and detect-libc, which the Dockerfile runtime stage ships outside the bundle.
node ../shared/tools/third_party_notices.mjs --metafile dist/meta.json --target api --out dist/THIRD_PARTY_NOTICES.txt \
    $(for d in node_modules/@duckdb/* node_modules/detect-libc; do printf -- "--package %s " "$d"; done)
rm dist/meta.json

# Source maps (only with KAZAMAP_SOURCEMAP=1): the error report triage uses them to restore stack positions. --sourcemap=external writes no
# sourceMappingURL into the bundle. The maps are moved to sourcemaps/ outside dist with the same layout, so the shipped image does not contain them (the kazamap-ops workflow extracts them from the builder stage).
(cd dist && find . -name '*.map' | while read -r m; do mkdir -p "../sourcemaps/$(dirname "$m")" && mv "$m" "../sourcemaps/$m"; done)

# Copy related files.
cp -R config/ dist/
# .env is optional (not copied when missing).
cp .env* dist/ 2>/dev/null || true
cp package.dist.json dist/package.json
cp node_modules/libpg-query/wasm/libpg-query.wasm dist/
cp -R migrate/ dist/migrate/
# Bundle the DuckDB extensions (spatial / excel): a closed network cannot download them at run time.
node bin/install_duckdb_extensions.mjs duckdb_extensions
cp -R duckdb_extensions/ dist/duckdb_extensions/


