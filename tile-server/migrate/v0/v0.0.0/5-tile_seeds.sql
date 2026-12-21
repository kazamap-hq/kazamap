
-- Seed jobs (POST /layers/:id/seed, POST /maps/:map_uid/seed), in the same style as pmtiles_exports. job_uid is the public id
-- of GET /layers/:id/jobs/:job_uid. Without a destination, tiles go to LocalFS (the same path and keys as serving).
CREATE TABLE $T{tile_seeds} (
  id              bigserial PRIMARY KEY,          -- internal sequence; never exposed in responses
  job_uid         char(19) NOT NULL DEFAULT $T{gen_uid}(),
  layer_id        text REFERENCES $T{map_configs}(layer_id) ON DELETE CASCADE, -- NULL for a map's seed (see map_uid)
  generation      integer NOT NULL,               -- the rendered generation (materialized_queries.generation)
  param_hash      text NOT NULL,                  -- key of the rendered tiles (the same LayerParamHash as serving)
  params          jsonb,                          -- values of the dynamic filters (params_schema); NULL when omitted
  min_zoom        integer NOT NULL,
  max_zoom        integer NOT NULL,
  bbox            double precision[],             -- [west, south, east, north] (EPSG:4326); the data extent when omitted in the request
  status          text NOT NULL CHECK (status IN ('building','active','error')),  -- add 'cancelled' when cancelling is implemented
  total_estimate  bigint,                         -- grid cells inside bbox (CountTiles; before skipping empty blocks)
  tile_count      bigint NOT NULL DEFAULT 0,      -- rendered tiles (empty MVTs included)
  cached_count    bigint NOT NULL DEFAULT 0,      -- tiles already in LocalFS and not rendered
  skipped_count   bigint,                         -- tiles skipped for having no rows (total_estimate - seen; set when finished)
  error_message   text,
  -- Snapshot table made only while seeding a direct layer (built like a cache table, in the same schema). Dropped and reset to
  -- NULL when done; leftovers from a crashed process are dropped by gc-stale-cache-tables and layer deletion (PurgeLayerObjects).
  snapshot_table  text,
  snapshot_schema text,
  built_at        timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),  -- bumped on every progress write (GC tells stuck snapshots by it)
  created_at      timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- What the seed is doing, returned by GET /layers/:id/jobs/:job_uid: snapshot (copying a direct layer's snapshot),
  -- bbox (reading the data extent), render. Finished or stopped rows keep the last phase.
  phase           text,
  -- Queued automatically (false when requested with POST /layers/:id/seed). The layer rows (GET /layers) return the last automatic seed.
  auto            boolean NOT NULL DEFAULT false,
  -- Threads requested (capped by TILE_SEED_MAX_THREADS). NULL = TILE_SEED_CONCURRENCY.
  -- The threads actually used shrink when the pool is busy (allowedThreads in seed.ts).
  threads         integer CHECK (threads >= 1),
  -- Registered destination name (destinations.yaml; s3, dir, download); NULL = LocalFS.
  destination     text,
  -- Place inside the destination (from its prefix; the version directory). Never a server absolute path or credentials.
  location        text,
  -- The cache generation table read directly while seeding to an outside destination (not copied). A rebuild (recordLayerBuild)
  -- keeps the previous generation while a building row holds it; the seed's end (releaseHeldTable in seed.ts), GC (gc.ts) or
  -- layer deletion (PurgeLayerObjects) drops it.
  held_table      text,
  held_schema     text,
  raster          jsonb,                          -- raster shape ({ format: png|webp, ratio: 1-4, colors: 2-256|null }); NULL = MVT
  -- A map's seed; the row has either layer_id or map_uid. Removed with the map's style.
  map_uid         text REFERENCES $T{map_styles}(map_uid) ON DELETE CASCADE,
  CONSTRAINT ${prefix}tile_seeds_layer_or_map CHECK ((layer_id IS NULL) <> (map_uid IS NULL))
);
CREATE UNIQUE INDEX ON $T{tile_seeds} (job_uid);
-- The layer rows (GET /layers) return the last automatic seed
CREATE INDEX ON $T{tile_seeds} (layer_id, id DESC) WHERE auto;
CREATE INDEX ON $T{tile_seeds} (layer_id) WHERE held_table IS NOT NULL;
CREATE INDEX ${prefix}tile_seeds_map_uid ON $T{tile_seeds} (map_uid) WHERE map_uid IS NOT NULL;
CREATE INDEX ${prefix}tile_seeds_auto_raster ON $T{tile_seeds} (layer_id, id DESC) WHERE auto AND raster IS NOT NULL;
