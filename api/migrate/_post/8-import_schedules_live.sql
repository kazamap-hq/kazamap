-- The newest version per uid (row_number() picks the newest created_at)
CREATE MATERIALIZED VIEW $T{import_schedules_live} AS
WITH r AS (
    SELECT t.*,
           pg_catalog.row_number() OVER (PARTITION BY t.uid ORDER BY t.created_at DESC) AS rn,
           pg_catalog.min(t.created_at) OVER (PARTITION BY t.uid) AS first_created_at
    FROM $T{import_schedules} AS t
)
SELECT
    r.id,
    r.uid,
    r.first_created_at AS created_at,
    r.created_at AS updated_at,
    r.created_user_uid,
    r.updated_user_uid,
    r.properties,
    r.scenario_id,
    r.scenario_uid,
    r.source,
    r.target,
    r.targets,
    r.pg_role,
    r.pattern,
    r.timezone,
    r.enabled,
    r.disabled_reason,
    r.source_name,
    r.target_schema,
    r.target_table,
    r.target_tables
FROM r
WHERE r.rn = 1
  AND r.deleted_at IS NULL
;

CREATE UNIQUE INDEX ON $T{import_schedules_live} (uid);
CREATE INDEX ON $T{import_schedules_live} (created_user_uid, created_at);
CREATE INDEX ON $T{import_schedules_live} (scenario_uid);
