#!/usr/bin/env bash
# Move to the project root
BASE_DIR=$(cd $(dirname $0); pwd)
cd $BASE_DIR/..

# Stop if any step fails (do not continue after a failed notice, copy or extension step and build an incomplete image)
set -eo pipefail

# Remove the output directories (sourcemaps/ holds the source maps; see below)
rm -rf dist/ sourcemaps/

# Source maps are built only when KAZAMAP_SOURCEMAP=1 (the kazamap-ops workflow passes it with --build-arg)
SOURCEMAP=$([ "${KAZAMAP_SOURCEMAP:-}" = 1 ] && echo --sourcemap=external || true)

# Run the build
# TILE_SERVER_VERSION is the version in tile-server's package.json (the server field of GET /versions)
# KAZAMAP_BUILD_ID is the version in the repository root's package.json (the same number as api and webui; the version recorded with errors)
TILE_SERVER_VERSION=$(node -p "require('./package.json').version")
KAZAMAP_BUILD_ID=$(node -p "require('../package.json').version")
npx tsc --noEmit && npx esbuild src/app.ts src/migrate.ts src/cli.ts --bundle --minify $SOURCEMAP --platform=node --outdir=dist "--define:process.env.TILE_SERVER_VERSION=\"$TILE_SERVER_VERSION\"" "--define:process.env.KAZAMAP_BUILD_ID=\"$KAZAMAP_BUILD_ID\"" --metafile=dist/meta.json \
    || { echo "[build] tsc or esbuild failed (dist is not created)" >&2; exit 1; }

# Third-party notices to bundle (only packages that ended up in the bundle)
node ../shared/tools/third_party_notices.mjs --metafile dist/meta.json --target tile-server --out dist/THIRD_PARTY_NOTICES.txt
rm dist/meta.json

# Source maps (only when KAZAMAP_SOURCEMAP=1; error report triage uses them to restore stack positions). --sourcemap=external does not write
# sourceMappingURL into the bundle. Move them to sourcemaps/ outside dist with the same layout, so the shipped image does not include them (the kazamap-ops workflow extracts them from the builder stage)
(cd dist && find . -name '*.map' | while read -r m; do mkdir -p "../sourcemaps/$(dirname "$m")" && mv "$m" "../sourcemaps/$m"; done)

# Copy related files
cp package.dist.json dist/package.json
# db.yaml and redis.yaml in config/ are for standalone runs (localhost), so they are not included. The image gets only an empty location
mkdir -p dist/config
cp -R migrate/ dist/migrate/
