-- Blank basemaps built from the region masters, one row per basemap. Built by an api job (manager/generated_basemaps.ts: fetch the
-- source boundaries -> the tile-server's POST /basemaps/:id/build -> poll until done).
-- The served build (tile_url .. built_at) and the build in progress or failed (build_*) are kept apart, so the previous build is
-- served while rebuilding.
-- built_with: the inputs of the build (sha256 of the layer definitions, the masters' sha256 and points in time, the boundary scenario
-- versions, each layer's point in time), compared with the current ones to tell whether the build is stale.
-- stale_reasons / stale_key: cached staleness reasons; when the sha256 of the inputs equals stale_key they are not recomputed.
-- build_finished_at: when the latest build ended (success or failure), for the job notices in the header.
-- Not append-only, no _live. Not copied when the connection changes (built again).
CREATE TABLE $T{generated_basemaps} (
    basemap_id TEXT PRIMARY KEY,
    tile_url TEXT,
    built_with JSONB,
    tile_count BIGINT,
    bytes BIGINT,
    tiles_elapsed_ms BIGINT,
    built_at TIMESTAMPTZ,
    build_status TEXT,
    build_stage TEXT,
    build_progress JSONB,
    build_error TEXT,
    build_force BOOLEAN NOT NULL DEFAULT false,
    tile_job_uid TEXT,
    build_started_at TIMESTAMPTZ,
    stale_reasons JSONB,
    stale_key TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    build_finished_at TIMESTAMPTZ
);

-- Finished system jobs (success or failure) stay in the header's job area until cleared. One row per admin and job: "seen up to here".
-- A job (job_key: generated_basemap:<id>, geocode_places) is shown only if it finished after cleared_at; without a row, after the
-- user's creation time (an admin added later does not see older results). Not append-only, no _live.
CREATE TABLE $T{system_job_clears} (
    user_uid CHAR(19) NOT NULL,
    job_key TEXT NOT NULL,
    cleared_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (user_uid, job_key)
);
