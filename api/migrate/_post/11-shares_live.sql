-- The newest version per uid (same shape as exports_live). created_user_uid is the first version's (who shared it), updated_user_uid the newest version's
CREATE MATERIALIZED VIEW $T{shares_live} AS
WITH r AS (
    SELECT t.*,
           pg_catalog.row_number() OVER w AS rn,
           pg_catalog.last_value(t.created_at) OVER w AS first_created_at,
           pg_catalog.last_value(t.created_user_uid) OVER w AS first_user_uid
    FROM $T{shares} AS t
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
    r.tags,
    r.target_kind,
    r.target_uid,
    r.scope,
    r.user_uid,
    r.access,
    r.token,
    r.hide_sql
FROM r
WHERE r.rn = 1
  AND r.deleted_at IS NULL
;

CREATE UNIQUE INDEX ON $T{shares_live} (uid);
-- One row per target and audience (all and public have no user_uid, so it counts as an empty string)
CREATE UNIQUE INDEX ON $T{shares_live} (target_kind, target_uid, scope, COALESCE(user_uid, ''));
-- Finds what is shared with a user
CREATE INDEX ON $T{shares_live} (user_uid, target_kind);
CREATE UNIQUE INDEX ON $T{shares_live} (token) WHERE token IS NOT NULL;
