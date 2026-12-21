
-- Cache tables waiting to be dropped. A rebuild, a layer deletion or releasing a hold (held_table) records the previous
-- generation's table here instead of dropping it at once; GC (gc-stale-cache-tables) drops it after drop_after as the owner role.
-- Dropping at once would let another pg_role with CREATE on the cache schema take over the name (visible to anyone in pg_class);
-- tiles still read through stale LayerMeta (another process's LAYER_META_LOCAL_TTL_SECONDS, or one not written back to Redis)
-- would then read that table (with its RLS policies or functions in views) as the layer owner's role instead of failing
-- with 42P01. The grace period is longer than the metadata lifetime (CacheDropGraceSeconds in layer_sql.ts).
-- Strict mode records the name here before creating a cache table over the login connection and removes it in the same
-- transaction as recordLayerBuild, so GC picks up tables left by a crash before that COMMIT.
CREATE TABLE $T{cache_table_drops} (
    id          bigserial PRIMARY KEY,
    table_schema text,
    table_name  text NOT NULL,
    drop_after  timestamptz NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
CREATE INDEX ON $T{cache_table_drops} (drop_after);
CREATE INDEX ON $T{cache_table_drops} (table_name);
