
-- Per-map raster tiles. When a map is saved, the api sends the map's MapLibre style without the basemap (its layers in order);
-- tile-server renders it at GET /maps/<public_id>/:z/:x/:y.png. Only the latest version of each map is kept here (the api keeps
-- the versions and deletes the row when the map is deleted).
CREATE TABLE $T{map_styles} (
    map_uid TEXT PRIMARY KEY,
    style JSONB NOT NULL,
    -- Layers on the map. If any of them belongs to a role strict mode cannot serve, the whole map is not served.
    layer_ids TEXT[] NOT NULL DEFAULT '{}',
    -- Bumped only when the map is saved: changed layer data shows up after the map is saved again.
    cache_buster TEXT NOT NULL DEFAULT '1',
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    -- Id in the raster tile URL. By default an unguessable id different from the map uid (people the map is shared with know the
    -- uid, so looking up by uid would show layers they cannot see as images). Equal to the map uid when app.yaml sets
    -- map_raster_url: map_uid. The api decides it on every send.
    public_id TEXT NOT NULL
);
CREATE UNIQUE INDEX ${prefix}map_styles_public_id ON $T{map_styles} (public_id);
