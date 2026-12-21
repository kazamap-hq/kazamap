docker compose rm -sf
# The development project name is kazamap-dev (name in the override). The web UI node_modules (kazamap-dev_webui_nm) is kept.
docker volume rm kazamap-dev_config_store kazamap-dev_db_store kazamap-dev_tile_config_store
# Key for encrypting settings secrets. When settings are removed, remove the key too (ciphertext made with the old key no longer exists).
docker volume rm kazamap-dev_key_store kazamap-dev_tile_key_store
docker volume rm kazamap-dev_raster_store kazamap-dev_ingest_temp kazamap-dev_import_reports kazamap-dev_tile_pmtiles_store
# src / migrate are already bind-mounted by the override, so a rebuild is normally unnecessary.
# Add `--build` only after changing dependencies or the Dockerfile.
docker compose up -d
