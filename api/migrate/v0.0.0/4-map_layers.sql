-- Saved layers. Append-only, the newest row per uid is current (map_layers_live).
-- Visibility, opacity and stacking order belong to maps.layers, not to the layer.
CREATE TABLE $T{map_layers} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid TEXT,
    properties JSON,
    tags TEXT[],
    name TEXT,
    color TEXT, -- layer color
    table_uid CHAR(19),
    table_structure_hash TEXT, -- if the table structure changes but the query still works, only this hash is rewritten
    query TEXT,
    values JSON,
    geom_column JSON, -- used by the system (geom_type, geom_column, geom_srid); with several geometry columns, only the one used
    style JSON, -- accepts any style format: { type: "kazamap" | "maplibre" ..., style: ... }
    -- Where the data comes from: 'table' (the api builds the SQL from the table) or 'query' (the user's SQL).
    -- Values may grow, so there is no CHECK; the api validates it
    source_kind TEXT NOT NULL,
    -- search_path for a query layer's SQL (unquoted schema names), saved when the SQL is created or replaced and passed to the
    -- tile-server. NULL runs with the connection's default (table layers: kazamap qualifies the SQL it builds)
    search_path TEXT[],
    -- The role recorded when the layer was created or its source replaced; the layer runs with it. Each run checks that the owner
    -- may still use it (owner_unavailable otherwise). NULL runs with the owner's default role
    pg_role TEXT,
    -- Cover image (images.sha256, NULL = none). Copied from the previous version when a version is added
    cover_sha256 TEXT
);

CREATE INDEX ON $T{map_layers} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}map_layers_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{map_layers}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
