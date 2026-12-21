-- The newest version per uid (row_number() picks the newest created_at).
-- In the table, created_user_uid is who wrote that version. Here the first version's is created_user_uid (the creator) and the
-- newest version's is updated_user_uid. The first version is taken with last_value over the same (descending) window, so one sort is enough
CREATE MATERIALIZED VIEW $T{users_live} AS
WITH r AS (
    SELECT t.*,
           pg_catalog.row_number() OVER w AS rn,
           pg_catalog.last_value(t.created_at) OVER w AS first_created_at,
           pg_catalog.last_value(t.created_user_uid) OVER w AS first_user_uid
    FROM $T{users} AS t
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
    r.status,
    r.provider,
    r.subject,
    r.email,
    r.password_hash,
    r.display_name,
    r.role,
    r.pg_role,
    -- The roles the user may use (NULL is read as [pg_role])
    COALESCE(r.pg_roles, CASE WHEN r.pg_role IS NULL THEN '{}'::text[] ELSE ARRAY[r.pg_role] END) AS pg_roles,
    -- May write from the query tab (NULL is read as false)
    COALESCE(r.sql_write, false) AS sql_write,
    r.default_locale,
    -- When the user was disabled (NULL = enabled)
    r.disabled_at
FROM r
WHERE r.rn = 1
  AND r.deleted_at IS NULL
;

CREATE UNIQUE INDEX ON $T{users_live} (uid);
CREATE UNIQUE INDEX ON $T{users_live} (provider, subject);
CREATE INDEX ON $T{users_live} (email);
CREATE INDEX ON $T{users_live} (display_name);
