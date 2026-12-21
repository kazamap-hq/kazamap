-- The newest version per uid (row_number() picks the newest created_at).
-- In the table, created_user_uid is who wrote that version. Here the first version's is created_user_uid (the creator) and the
-- newest version's is updated_user_uid. The first version is taken with last_value over the same (descending) window, so one sort is enough
CREATE MATERIALIZED VIEW $T{imports_live} AS
WITH r AS (
    SELECT t.*,
           pg_catalog.row_number() OVER w AS rn,
           pg_catalog.last_value(t.created_at) OVER w AS first_created_at,
           pg_catalog.last_value(t.created_user_uid) OVER w AS first_user_uid
    FROM $T{imports} AS t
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
    r.plan,
    r.pg_role,
    r.source_name,
    r.source_size,
    r.target_schema,
    r.target_table,
    r.table_uid,
    r.raster_uid,
    r.schedule_uid,
    r.schedule_run_uid,
    r.row_count,
    r.error,
    r.started_at,
    r.finished_at
FROM r
WHERE r.rn = 1
  AND r.deleted_at IS NULL
;

CREATE UNIQUE INDEX ON $T{imports_live} (uid);
CREATE INDEX ON $T{imports_live} (created_user_uid, created_at);
CREATE INDEX ON $T{imports_live} (status);
CREATE INDEX ON $T{imports_live} (schedule_uid, created_at) WHERE schedule_uid IS NOT NULL;
CREATE INDEX ON $T{imports_live} (schedule_run_uid) WHERE schedule_run_uid IS NOT NULL;
