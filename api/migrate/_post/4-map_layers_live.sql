-- The newest version per uid (row_number() picks the newest created_at).
-- In the table, created_user_uid is who wrote that version. Here the first version's is created_user_uid (the creator = the owner; only
-- the owner and admins can see and edit a layer) and the newest version's is updated_user_uid. The first version is taken with
-- last_value over the same (descending) window, so one sort is enough
CREATE MATERIALIZED VIEW $T{map_layers_live} AS
WITH r AS (
    SELECT t.*,
           pg_catalog.row_number() OVER w AS rn,
           pg_catalog.last_value(t.created_at) OVER w AS first_created_at,
           pg_catalog.last_value(t.created_user_uid) OVER w AS first_user_uid
    FROM $T{map_layers} AS t
    WINDOW w AS (PARTITION BY t.uid ORDER BY t.created_at DESC, t.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
)
SELECT
    r.id,
    r.uid,
    r.first_created_at AS created_at,
    r.created_at AS updated_at,
    r.deleted_at,
    r.first_user_uid AS created_user_uid,
    r.created_user_uid AS updated_user_uid,
    r.properties,
    r.tags,
    r.name,
    r.source_kind,
    r.color,
    r.table_uid,
    r.table_structure_hash,
    r.query,
    r.search_path,
    r.values,
    r.geom_column,
    r.style,
    -- The recorded role (NULL = the owner's default role)
    r.pg_role,
    -- Cover image (images.sha256, NULL = none)
    r.cover_sha256
FROM r
WHERE r.rn = 1
  AND r.deleted_at IS NULL
;

CREATE UNIQUE INDEX ON $T{map_layers_live} (uid);
CREATE INDEX ON $T{map_layers_live} (table_uid);
CREATE INDEX ON $T{map_layers_live} (created_user_uid);
