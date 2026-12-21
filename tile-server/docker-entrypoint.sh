#!/bin/sh
set -e

# With setup through the webui (start without DATABASE_URL, then POST /setup later),
# db.yaml does not exist yet, so migrate is skipped and the app starts as is; /setup
# runs migrate itself (same branch as the api's docker-entrypoint.sh).
CONFIG_FILE="${CONFIG_DIR}/db.yaml"
# Multi-DB registry. If present, the migrations of each tenant's version also run at startup (inside migrate.js; tenants in a split setup are not migrated)
SERVERS_FILE="${CONFIG_DIR}/servers.yaml"

# Run migrate if db.yaml already exists (hand-written BYO db.yaml etc.) or DATABASE_URL is passed
# (BootstrapConfig in migrate.js generates db.yaml at startup).
# If neither exists, skip migrate and wait for POST /setup from the webui.
# Check that the destinations are writable (the image runs as node = USER in the Dockerfile; a volume created by an older image that ran as root stays owned by root).
# Failing to write db.yaml or the key would give a confusing error, so stop first and print how to fix it.
# The key directory is not checked when the key is passed through the env (KZ_CONFIG_KEY), since it is not read
KEY_DIR=""
[ -z "${KZ_CONFIG_KEY}" ] && KEY_DIR="$(dirname "${KZ_CONFIG_KEY_FILE:-/var/lib/kazamap-keys/config.key}")"
for dir in "${CONFIG_DIR}" "${KEY_DIR}"; do
    if [ -n "${dir}" ] && [ -d "${dir}" ] && [ ! -w "${dir}" ]; then
        echo "[kazamap-tile-server] ${dir} is not writable by $(id -un) (uid $(id -u)). A volume created by an older image (which ran as root) is owned by root." >&2
        echo "[kazamap-tile-server] Change its owner once, e.g.: docker compose run --rm --no-deps --user root --entrypoint chown tile -R $(id -u):$(id -g) ${dir}" >&2
        echo "[kazamap-tile-server] On ECS Fargate, an empty task volume is created owned by root: do not mount one on ${dir} (the image already gives it to $(id -un))." >&2
        exit 1
    fi
done

# When servers.yaml is kept in SSM Parameter Store (ECS): fetch it again before starting and write it to CONFIG_DIR/servers.yaml.
# Do not start if it cannot be fetched (so it shows up in ECS events, rather than running with no tenants and returning 404 forever)
if [ -n "${TILE_SERVER_SERVERS_SSM}" ]; then
    echo "[kazamap-tile-server] reading servers.yaml from SSM parameter ${TILE_SERVER_SERVERS_SSM}"
    node cli.js servers pull
fi

# Serve-only (TILE_SERVER_MODE=serve) does not run migrate (the management task = all runs it; it waits with 503 until the versions match)
if [ "$(echo "${TILE_SERVER_MODE}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')" = "serve" ]; then
    echo "[kazamap-tile-server] TILE_SERVER_MODE=serve -> skipping migrate (the all task runs it)"
elif [ -f "${CONFIG_FILE}" ] || [ -n "${DATABASE_URL}" ] || [ -f "${SERVERS_FILE}" ]; then
    echo "[kazamap-tile-server] db config available -> checking migrate..."
    # Even on failure (DB too new, SQL error, etc.; migrate has rolled back) it starts, and
    # DbVersionGateway returns the reason with 503 until the DB version matches (so it does not restart in a loop)
    # With a split admin user / app user setup (system_role in db.yaml), migrate.js exits 0 without running (decided inside migrate.ts;
    # the admin runs the version upgrade with node migrate.js --su-user <admin user>)
    node migrate.js || echo "[kazamap-tile-server] migrate failed -> starts and responds 503 (DB_VERSION_GATEWAY) until the DB version matches"
else
    echo "[kazamap-tile-server] db.yaml not found and DATABASE_URL not set -> skipping migrate (waiting for /setup)"
fi

exec "$@"
