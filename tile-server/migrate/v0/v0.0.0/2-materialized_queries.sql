
-- One row per cache generation of a layer. job_uid is the public id of the async build job.
CREATE TABLE $T{materialized_queries} (
  id                  bigserial PRIMARY KEY,          -- internal sequence; never exposed in responses
  job_uid             char(19) NOT NULL DEFAULT $T{gen_uid}(),  -- job id of POST/PATCH/refresh (mode="async")
  layer_id            text NOT NULL REFERENCES $T{map_configs}(layer_id) ON DELETE CASCADE,
  generation          integer NOT NULL,               -- internal cache generation, used only for param_hash and GC; never exposed
  effective_strategy  text NOT NULL CHECK (effective_strategy IN ('direct','cache')), -- the actual value after resolving auto
  cache_table_name    text,                    -- non-NULL only when effective_strategy = 'cache'
  status              text NOT NULL CHECK (status IN ('building','active','stale','error')),
  row_count_estimate  bigint,
  error_message       text,
  built_at            timestamptz,
  next_refresh_at     timestamptz,
  -- When the status last changed: the start of the grace period before GC drops stale/error cache tables.
  -- Every status update also sets updated_at.
  updated_at          timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  cache_table_schema  text,                    -- schema of the cache table (${schema}_cache)
  -- Whether this generation (cache table, or for direct the tile cache per cache_buster) was built over pg_role's login
  -- connection. Content built in simple mode may have been read with the connection role's privileges, so a strict-mode
  -- start queues a rebuild (RebuildLayersForRoleLogin). NULL = unknown.
  built_with_login    boolean,
  -- Whether cache_buster was already bumped for this generation of a layer that strict mode cannot serve (no role, or a pg_role
  -- not in roles; tiles return 403), so it is not bumped again on every start by every tile-server. Cleared together with
  -- built_with_login when started in simple mode (so it is bumped again on return to strict mode).
  unservable_bumped   boolean,
  UNIQUE (layer_id, generation)
);
-- At most one 'active' row per layer
CREATE UNIQUE INDEX ON $T{materialized_queries} (layer_id) WHERE status = 'active';
-- job_uid identifies the job of each row
CREATE UNIQUE INDEX ON $T{materialized_queries} (job_uid);
