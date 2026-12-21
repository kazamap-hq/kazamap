-- The newest version per uid (row_number() picks the newest created_at)
CREATE MATERIALIZED VIEW $T{rasters_live} AS
WITH r AS (
    SELECT t.*,
           pg_catalog.row_number() OVER (PARTITION BY t.uid ORDER BY t.created_at DESC) AS rn,
           pg_catalog.min(t.created_at) OVER (PARTITION BY t.uid) AS first_created_at
    FROM $T{rasters} AS t
)
SELECT
    r.id,
    r.uid,
    r.first_created_at AS created_at,
    r.created_at AS updated_at,
    r.created_user_uid,
    r.updated_user_uid,
    r.properties,
    r.name,
    r.import_uid,
    r.source_name,
    r.source_srid,
    r.bounds,
    r.width,
    r.height,
    r.bands,
    r.alpha,
    r.resampling,
    r.min_zoom,
    r.max_zoom,
    r.file_generation,
    r.file_size
FROM r
WHERE r.rn = 1
  AND r.deleted_at IS NULL
;

CREATE UNIQUE INDEX ON $T{rasters_live} (uid);
CREATE INDEX ON $T{rasters_live} (created_at);
