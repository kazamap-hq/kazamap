-- The newest version per uid (same shape as shares_live). created_user_uid is the first version's (the creator), updated_user_uid the newest version's
CREATE MATERIALIZED VIEW $T{import_scenarios_live} AS
WITH r AS (
    SELECT t.*,
           pg_catalog.row_number() OVER w AS rn,
           pg_catalog.last_value(t.created_at) OVER w AS first_created_at,
           pg_catalog.last_value(t.created_user_uid) OVER w AS first_user_uid
    FROM $T{import_scenarios} AS t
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
    r.title,
    r.hint,
    r.plan,
    r.tables,
    r.series_rules
FROM r
WHERE r.rn = 1
  AND r.deleted_at IS NULL
;

CREATE UNIQUE INDEX ON $T{import_scenarios_live} (uid);
