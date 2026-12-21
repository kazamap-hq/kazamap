-- The newest version per uid (same shape as imports_live). created_user_uid is the first version's (who started it), updated_user_uid the newest version's
CREATE MATERIALIZED VIEW $T{exports_live} AS
WITH r AS (
    SELECT t.*,
           pg_catalog.row_number() OVER w AS rn,
           pg_catalog.last_value(t.created_at) OVER w AS first_created_at,
           pg_catalog.last_value(t.created_user_uid) OVER w AS first_user_uid
    FROM $T{exports} AS t
    WINDOW w AS (PARTITION BY t.uid ORDER BY t.created_at DESC, t.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
)
SELECT
    r.id,
    r.uid,
    r.first_created_at AS created_at,
    r.created_at AS updated_at,
    r.first_user_uid AS created_user_uid,
    r.created_user_uid AS updated_user_uid,
    r.properties,
    r.status,
    r.request,
    r.pg_role,
    r.format,
    r.source_name,
    r.table_uid,
    r.file_name,
    r.file_size,
    r.row_count,
    r.error,
    r.started_at,
    r.finished_at
FROM r
WHERE r.rn = 1
  AND r.deleted_at IS NULL
;

CREATE UNIQUE INDEX ON $T{exports_live} (uid);
CREATE INDEX ON $T{exports_live} (created_user_uid, created_at);
CREATE INDEX ON $T{exports_live} (status);
