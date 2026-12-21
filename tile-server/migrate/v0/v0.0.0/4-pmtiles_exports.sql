
-- PMTiles export jobs (POST /layers/:id/export/pmtiles, POST /maps/:map_uid/export/pmtiles). A separate table from
-- materialized_queries because these jobs carry a zoom range and an output path. job_uid is the public id of
-- GET /layers/:id/jobs/:job_uid, which looks in this table and in materialized_queries.
CREATE TABLE $T{pmtiles_exports} (
  id              bigserial PRIMARY KEY,          -- internal sequence; never exposed in responses
  job_uid         char(19) NOT NULL DEFAULT $T{gen_uid}(),
  layer_id        text REFERENCES $T{map_configs}(layer_id) ON DELETE CASCADE, -- NULL for a map's export (see map_uid)
  generation      integer NOT NULL,               -- the exported generation (materialized_queries.generation)
  min_zoom        integer NOT NULL,
  max_zoom        integer NOT NULL,
  status          text NOT NULL CHECK (status IN ('building','active','error')),
  file_path       text,                    -- absolute local path of the output; non-NULL only when status = 'active'
  tile_url        text,                    -- relative URL for clients (/pmtiles/{layer_id}/{generation}.pmtiles)
  tile_count      bigint,
  error_message   text,
  built_at        timestamptz,
  created_at      timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- Registered destination name (destinations.yaml); NULL = PMTILES_DIR, served at GET /pmtiles.
  destination     text,
  -- Place inside the destination (from its prefix; the file). Never a server absolute path or credentials.
  location        text,
  -- The cache generation table being read, held so a rebuild does not drop it mid-export (it would fail with 42P01).
  -- A rebuild keeps the previous generation while a building row holds it; the export's end, GC or layer deletion drops it
  -- (held_table.ts, same as tile_seeds).
  held_table      text,
  held_schema     text,
  -- Time of the last progress write; GC uses it to tell a stuck export (sync exports have no BullMQ job).
  updated_at      timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- Queued automatically (false when requested). When a newer one finishes, the layer's previous automatic rows (and files) are removed.
  auto            boolean NOT NULL DEFAULT false,
  raster          jsonb,                   -- raster shape ({ format: png|webp, ratio: 1-4, colors: 2-256|null }); NULL = MVT
  -- A map's export; the row has either layer_id or map_uid. Removed with the map's style.
  map_uid         text REFERENCES $T{map_styles}(map_uid) ON DELETE CASCADE,
  -- Name served from the default place (GET /pmtiles/{layer_id}/{version}.pmtiles, /pmtiles/_maps/{public_id}/{version}.pmtiles).
  -- NULL for MVT (served by generation).
  version         text,
  CONSTRAINT ${prefix}pmtiles_exports_layer_or_map CHECK ((layer_id IS NULL) <> (map_uid IS NULL))
);
CREATE UNIQUE INDEX ON $T{pmtiles_exports} (job_uid);
CREATE INDEX ON $T{pmtiles_exports} (layer_id) WHERE held_table IS NOT NULL;
-- The layer rows (GET /layers) return the last automatic export
CREATE INDEX ON $T{pmtiles_exports} (layer_id, id DESC) WHERE auto;
CREATE INDEX ${prefix}pmtiles_exports_map_uid ON $T{pmtiles_exports} (map_uid) WHERE map_uid IS NOT NULL;
CREATE INDEX ${prefix}pmtiles_exports_auto_raster ON $T{pmtiles_exports} (layer_id, id DESC) WHERE auto AND raster IS NOT NULL;
