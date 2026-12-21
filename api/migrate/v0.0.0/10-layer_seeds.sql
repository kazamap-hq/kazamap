-- Ledger of seed and PMTiles export jobs. A row is added when the tile-server creates a job (who asked, for which layer or map,
-- with what request). Rows are only added, never changed.
-- The job state (building / active / error, counts, phase) is not kept here: it is read from the tile-server (no second copy),
-- and the queue stays the tile-server's.
-- Only the requester (or an admin) may download a PMTiles file from the download destination.
CREATE TABLE $T{layer_seeds} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    created_user_uid CHAR(19), -- who asked (not always the layer's owner; admins may ask too)
    layer_uid CHAR(19), -- map_layers uid (= the tile-server's layer_id); exactly one of layer_uid / map_uid
    job_uid CHAR(19) NOT NULL, -- the tile-server's job uid (tile_seeds / pmtiles_exports)
    request JSON NOT NULL, -- the body sent to the tile-server (min_zoom / max_zoom / bbox / params / mode)
    via_api_key BOOLEAN NOT NULL DEFAULT false, -- asked with an API key (cURL, cron)
    kind TEXT NOT NULL DEFAULT 'seed' CHECK (kind IN ('seed', 'pmtiles')),
    map_uid CHAR(19), -- maps uid for a map job (same shape as the tile-server's tables)
    CONSTRAINT layer_seeds_layer_or_map CHECK ((layer_uid IS NULL) <> (map_uid IS NULL))
);

CREATE UNIQUE INDEX ON $T{layer_seeds} (job_uid);
CREATE INDEX ON $T{layer_seeds} (layer_uid, created_at);
CREATE INDEX ON $T{layer_seeds} (created_user_uid, created_at);
CREATE INDEX ON $T{layer_seeds} (layer_uid, kind, created_at);
CREATE INDEX ON $T{layer_seeds} (map_uid, kind, created_at) WHERE map_uid IS NOT NULL;
