#!/bin/sh
set -e

CONFIG_FILE="${CONFIG_DIR}/db.yaml"

if [ -f "${CONFIG_FILE}" ]; then
    echo "[kazamap] db.yaml found -> checking migrate..."
    # dist/migrate.js (expanded directly into /app by the Dockerfile).
    # On failure (DB too new, SQL error etc.; migrate has rolled back) the api still starts, and DbVersionGateway
    # answers 503 with the reason until the DB version matches (so the container does not restart over and over).
    # SECURITY (privileges): with separate admin and app users (system_role in db.yaml), migrate.js exits 0 without migrating
    # (decided inside migrate.ts). The admin runs version upgrades with node migrate.js --su-user <admin user>.
    node migrate.js || echo "[kazamap] migrate failed -> api starts and responds 503 (DB_VERSION_GATEWAY) until the DB version matches"
else
    echo "[kazamap] db.yaml not found  -> skipping migrate (initial setup)"
fi

exec "$@"
