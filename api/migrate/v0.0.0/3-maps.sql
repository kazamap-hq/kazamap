-- Maps: a named set of layers. Append-only, the newest row per uid is current (maps_live).
-- The api always writes layers/basemap/view, so they have no defaults.
CREATE TABLE $T{maps} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19),
    properties JSON,
    tags TEXT[],
    name TEXT,
    -- [{ "layer_uid": "...", "visible": true, "opacity": 1 }]. The array order is the stacking order (first = top)
    layers JSON,
    basemap TEXT, -- basemap id from app.yaml (the default if missing)
    view JSON, -- { "center": [lng, lat], "zoom": z, "bearing": b, "pitch": p } at the time of saving
    -- Cover image (images.sha256, NULL = none). Copied from the previous version when a version is added
    cover_sha256 TEXT
);

CREATE INDEX ON $T{maps} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}maps_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{maps}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
