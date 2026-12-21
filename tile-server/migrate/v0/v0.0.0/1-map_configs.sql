
-- One row per layer: the SQL to serve and how to serve it.
CREATE TABLE $T{map_configs} (
  layer_id           text PRIMARY KEY,
  sql_text           text NOT NULL,
  sql_values         jsonb NOT NULL DEFAULT '[]', -- fixed values bound to $1, $2, ... in sql_text
  params_schema      jsonb NOT NULL DEFAULT '{}',  -- allow-list of filter columns accepted in tile requests
  geom_column        text,
  srid               integer,
  cache_mode         text NOT NULL DEFAULT 'auto' CHECK (cache_mode IN ('direct','cache','auto')),
  cache_ttl_seconds  integer,                  -- NULL = cached until an explicit refresh or cache_buster change
  -- Random start so that immutable `?v=` tiles of a deleted layer are not reused by browsers or CDNs when the same layer_id
  -- is created again. Bumped as cache_buster::int + 1, so it stays below 10^9 to leave room under the int4 limit.
  cache_buster       text NOT NULL DEFAULT (pg_catalog.floor(pg_catalog.random() * 1000000000)::int4)::text,
  style              jsonb,                    -- MapLibre style (for raster output; optional)
  -- Write times use clock_timestamp() (real time, not the transaction start); comparisons use now() so indexes can be used.
  created_at         timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at         timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  deleted_at         timestamptz,              -- soft delete marker; GC removes the row later
  -- Markers set by the caller (e.g. 'kazamap:auto' for layers the api generated, so GC can tell them apart).
  -- tile-server only stores and returns them.
  tags               text[] NOT NULL DEFAULT '{}',
  -- Role that reads the layer (SET LOCAL ROLE for every tile and rebuild); NULL = the connection role.
  -- The SQL runs as a subquery each time instead of through a VIEW, so no dependency on the user's tables is left behind.
  pg_role            text,
  -- Last time the layer was read, written per process at a reduced rate (layer_access.ts).
  -- GC removes 'kazamap:auto' layers that have not been read for a while.
  last_accessed_at   timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- search_path for the user's SQL (schema names, unquoted), applied on every tile and rebuild so names resolve as they did
  -- when the layer was made. NULL = the connection default (SET LOCAL search_path TO DEFAULT). The api's table layers use
  -- '{}' (pg_catalog only): their SQL is fully qualified and must not pick up operators or functions placed in public.
  search_path        text[],
  -- Random value per layer creation, part of the tile cache key (param_hash), so a layer recreated with the same layer_id
  -- never gets the tiles of the deleted one from LocalFS (which has no expiry).
  epoch              text NOT NULL DEFAULT pg_catalog.md5(pg_catalog.gen_random_uuid()::text),
  -- Automatic seed of cache layers: every time the cache generation changes, z0 up to this zoom over the data extent is
  -- rendered into LocalFS. NULL = TILE_AUTO_SEED_MAX_ZOOM from env (none if unset), -1 = never for this layer (false in the API).
  -- No effect on direct layers (they are never rebuilt).
  auto_seed_max_zoom smallint CHECK (auto_seed_max_zoom BETWEEN -1 AND 24),
  -- Automatic PMTiles export of cache layers: every time the cache generation changes, z0 up to this zoom is exported.
  -- NULL = none (no env default: exports are heavy and involve destination permissions, so only layers that ask for it).
  auto_pmtiles_max_zoom smallint CHECK (auto_pmtiles_max_zoom BETWEEN 0 AND 24),
  -- A registered destination name (destinations.yaml; s3 or dir) or NULL (PMTILES_DIR, served at
  -- GET /pmtiles/:layer_id/latest.pmtiles). download is not accepted.
  auto_pmtiles_destination text,
  -- When the last async rebuild failed. The previous generation keeps being served and this is shown;
  -- failed materialized_queries rows are removed by GC, so the time is kept on the layer. Reset to NULL by a successful rebuild.
  last_build_failed_at timestamptz,
  -- How to simplify. NULL = ST_Simplify with preserveCollapsed. 'coverage' = ST_CoverageSimplify (GEOS 3.12+) for polygons
  -- that tile the plane, so shared edges are simplified once (no gaps or overlaps). Falls back to the default on older GEOS
  -- (reported as simplify_effective on the layer).
  simplify           text CHECK (simplify IN ('coverage')),
  -- Columns for label points. NULL = no label layer. With a column name, tiles get a `<layer_id>:label` MVT layer: one
  -- ST_PointOnSurface of the simplified shape per polygon row, in the single tile that holds the point, carrying only these columns.
  -- The api sends the columns the style's symbols use. Bump cache_buster when it changes (tile contents change).
  label_columns      text[],
  -- Raster shape for the automatic seed ({ format: png|webp, ratio: 1-4, colors: 2-256|null }). NULL = MVT only.
  -- Same zooms as auto_seed_max_zoom; rendered when the cache generation or the style changes.
  auto_seed_raster   jsonb,
  -- Raster shape for the automatic PMTiles export. NULL = MVT only. Same zooms and destination as auto_pmtiles_*;
  -- exported when the cache generation or the style changes.
  auto_pmtiles_raster jsonb,
  -- With verification keys (TILE_VERIFY_KEYS) in strict mode, /tiles and /pmtiles of private layers need a signed grant;
  -- public layers are served without one. Private unless made public. Ignored without keys or in simple mode.
  visibility         text NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  -- Allow-list of column names put into tiles (vector, raster, PMTiles, seed). NULL = all columns.
  -- The geometry column is always included. Cache tables keep all columns; only tile building narrows them.
  columns            text[],
  -- Whether every non-NULL geometry has srid. True when the column has a type modifier; for direct layers without one,
  -- all rows are checked once on create and on a PATCH that changes the SQL. When true, the tile bbox filter is applied to the
  -- geometry column itself (so GiST is used) even without a type modifier. false / NULL (not checked, or cache) = no such assumption.
  srid_uniform       boolean
);
