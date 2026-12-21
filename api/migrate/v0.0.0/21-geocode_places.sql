-- Town and block names for the search box's "build", one row per place as decided by the geocoder's searchPlaces (declared by the
-- pack), per scenario (source, e.g. jp.abr.town). Loaded by the api (manager/geocode_places.ts, same approach as region_master_details).
-- Not shown in the users' table list (system schema). Not append-only, no _live (each reload deletes and inserts per source).
-- Not copied when the connection changes.
-- key / own_key: name / name_local normalized for search (NFKC, lower case, no spaces; the same SearchKey as the region master search).
-- Prefix search uses text_pattern_ops btree indexes; substring and similarity search (with pg_trgm if installed) has no index, so
-- installing or removing the extension later is not blocked by one.
-- kana_key / own_kana_key: the full reading / the place's own reading, normalized by SearchKanaKey (shared/helpers/search_kana.ts:
-- full-width katakana, small kana made large, no spaces). Empty when there is no reading (no match by reading). Searched through the
-- api's in-memory index, so no index here.
-- PostGIS is not always in public, so the geometry type is looked up in the extension's schema and written with %I.
DO $do$
DECLARE
    g text;
BEGIN
    SELECT n.nspname INTO g FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis';
    IF g IS NULL THEN
        RAISE EXCEPTION 'PostGIS is not installed (geocode_places needs the geometry type)';
    END IF;
    EXECUTE pg_catalog.format('
        CREATE TABLE %1$I.%2$I (
            source TEXT NOT NULL,
            level TEXT NOT NULL,
            code TEXT NOT NULL,
            parent_code TEXT,
            name TEXT NOT NULL,
            name_local TEXT,
            key TEXT NOT NULL,
            own_key TEXT NOT NULL,
            geom %3$I.geometry(Point, 4326) NOT NULL,
            kana_key TEXT NOT NULL DEFAULT '''',
            own_kana_key TEXT NOT NULL DEFAULT '''',
            PRIMARY KEY (source, level, code)
        )', '${schema}', '${prefix}geocode_places', g);
    EXECUTE pg_catalog.format('CREATE INDEX %I ON %I.%I (key text_pattern_ops)', '${prefix}geocode_places_key', '${schema}', '${prefix}geocode_places');
    EXECUTE pg_catalog.format('CREATE INDEX %I ON %I.%I (own_key text_pattern_ops)', '${prefix}geocode_places_own_key', '${schema}', '${prefix}geocode_places');
    EXECUTE pg_catalog.format('CREATE INDEX %I ON %I.%I USING gist (geom)', '${prefix}geocode_places_geom', '${schema}', '${prefix}geocode_places');
END $do$;

-- Loaded version per scenario; stale when scenario_version changes (same idea as region_master_detail_versions).
-- elapsed_ms: time from fetching to the end of writing, to estimate the next reload
CREATE TABLE $T{geocode_place_versions} (
    source TEXT PRIMARY KEY,
    scenario_version TEXT NOT NULL,
    row_count INTEGER NOT NULL,
    elapsed_ms INTEGER NOT NULL,
    loaded_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
