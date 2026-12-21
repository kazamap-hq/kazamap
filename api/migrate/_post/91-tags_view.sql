
CREATE OR REPLACE VIEW $T{tags_view} AS
SELECT
    uid,
    ARRAY(SELECT 'user:' || tag FROM pg_catalog.unnest(tags) AS tag) AS tags    
FROM $T{users_live}
UNION ALL
SELECT
    uid,
    ARRAY(SELECT 'tables_info:' || tag FROM pg_catalog.unnest(tags) AS tag) AS tags
FROM $T{tables_info_live}
UNION ALL
SELECT
    uid,
    ARRAY(SELECT 'map:' || tag FROM pg_catalog.unnest(tags) AS tag) AS tags
FROM $T{maps_live}
UNION ALL
SELECT
    uid,
    ARRAY(SELECT 'map_layer:' || tag FROM pg_catalog.unnest(tags) AS tag) AS tags
FROM $T{map_layers_live}
UNION ALL
SELECT
    uid,
    ARRAY(SELECT 'user_api:' || tag FROM pg_catalog.unnest(tags) AS tag) AS tags
FROM $T{user_api_keys_live}
;