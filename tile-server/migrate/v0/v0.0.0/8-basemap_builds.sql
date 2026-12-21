
-- Basemap build jobs (POST /basemaps/:id/build): tiles per tier from kazamap's region masters (region_masters) and the source
-- boundaries (region_master_details) merged into one MVT per tile and written to one PMTiles.
-- request is the body the api sent (schema and prefix to read, the tiers; as accepted by ParseBasemapRequest in manager/basemap.ts).
-- The default place is .basemaps/<basemap_id>/<id>.pmtiles under PMTILES_DIR; GET /basemaps/:id/latest.pmtiles serves the last
-- finished one. Destinations (s3, dir) are overwritten at <prefix>/_basemaps/<basemap_id>/latest.pmtiles. When a build finishes,
-- the previous rows (and files) of the same basemap are removed.
CREATE TABLE $T{basemap_builds} (
    id BIGSERIAL PRIMARY KEY, -- internal sequence (only job_uid is exposed)
    job_uid CHAR(19) NOT NULL DEFAULT $T{gen_uid}(),
    basemap_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('building', 'active', 'error')),
    request JSONB NOT NULL,
    destination TEXT,
    file_path TEXT, -- file in the default place (only when status is active)
    location TEXT, -- key in the destination
    tile_url TEXT,
    min_zoom INTEGER NOT NULL,
    max_zoom INTEGER NOT NULL,
    -- tiles_total: grid cells in range (before skipping blocks without data); tiles_done: cells done (skipped ones included).
    -- Used for progress and to tell a stuck build (a building row with an old updated_at).
    tiles_total BIGINT,
    tiles_done BIGINT NOT NULL DEFAULT 0,
    tile_count BIGINT, -- tiles written (empty tiles are not written)
    tile_contents BIGINT, -- distinct contents (after merging identical ones)
    bytes BIGINT,
    error_message TEXT,
    built_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
CREATE UNIQUE INDEX ${prefix}basemap_builds_job_uid ON $T{basemap_builds} (job_uid);
CREATE INDEX ${prefix}basemap_builds_basemap ON $T{basemap_builds} (basemap_id, id DESC);
