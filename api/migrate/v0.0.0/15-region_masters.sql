-- Region masters: the administrative areas a pack provides (prefectures, municipalities, wards, states, counties, ...).
-- The pack's data file (JSON Lines) is the source of truth; this is a copy loaded by the api (manager/region_masters.ts): at setup,
-- upgrade and before imports, a master whose file sha256 differs from region_master_versions is deleted and loaded again, and the
-- rows of disabled packs are deleted.
-- Not append-only, no _live (a copy per pack version; history is the validity period of each row). Not copied when the connection
-- changes (loaded again before imports).
-- PostGIS is not always in public, so the geometry type is looked up in the extension's schema and written with %I.
-- Statements inside DO are single-quoted strings (tools/check_migrate_sql.ts does not read nested dollar quotes).
DO $do$
DECLARE
    g text;
BEGIN
    SELECT n.nspname INTO g FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis';
    IF g IS NULL THEN
        RAISE EXCEPTION 'PostGIS is not installed (region_masters needs the geometry type)';
    END IF;
    -- Validity is the half-open range [valid_from, valid_to); an open end is -infinity / infinity (not NULL: both are in the key).
    -- valid_to is in the key because a zero-length version (start = end) shares its start date with the next version.
    -- bbox: one box, or two boxes split at the antimeridian ([west, south, 180, north] then [-180, south, east, north]).
    -- geom: the simplified polygon. point: the representative point (label position)
    EXECUTE pg_catalog.format('
        CREATE TABLE %1$I.%2$I (
            master_id TEXT NOT NULL,
            level TEXT NOT NULL,
            code TEXT NOT NULL,
            parent_code TEXT,
            name JSONB NOT NULL,
            valid_from DATE NOT NULL,
            valid_to DATE NOT NULL,
            bbox %3$I.geometry(MultiPolygon, 4326),
            point %3$I.geometry(Point, 4326),
            geom %3$I.geometry(MultiPolygon, 4326),
            extra JSONB,
            PRIMARY KEY (master_id, level, code, valid_from, valid_to)
        )', '${schema}', '${prefix}region_masters', g);
    -- Listing (by parent, at a point in time) and lookup by shape (SRID scoring, boundaries instead of code_join)
    EXECUTE pg_catalog.format('CREATE INDEX %I ON %I.%I (master_id, level, parent_code)', '${prefix}region_masters_parent', '${schema}', '${prefix}region_masters');
    EXECUTE pg_catalog.format('CREATE INDEX %I ON %I.%I USING gist (geom)', '${prefix}region_masters_geom', '${schema}', '${prefix}region_masters');
    -- The blank basemap's label layer reads point && tile extent per tile
    EXECUTE pg_catalog.format('CREATE INDEX %I ON %I.%I USING gist (point)', '${prefix}region_masters_point', '${schema}', '${prefix}region_masters');

    -- Detailed boundaries for high zooms (z11-14 of the blank basemaps), loaded by the api (manager/region_master_details.ts) from the
    -- detail scenario of the basemap layers of enabled packs, merged into one shape per master code. Not shown in the users' table list
    -- (system schema). Not append-only, no _live (each reload deletes and inserts per (master_id, level, source)). Not copied when the
    -- connection changes. zoom: 11, 12, 13 (simplified with ST_CoverageSimplify on load) and 14 (the original shape)
    EXECUTE pg_catalog.format('
        CREATE TABLE %1$I.%2$I (
            master_id TEXT NOT NULL,
            level TEXT NOT NULL,
            source TEXT NOT NULL,
            code TEXT NOT NULL,
            zoom SMALLINT NOT NULL,
            geom %3$I.geometry(MultiPolygon, 4326) NOT NULL,
            PRIMARY KEY (master_id, level, source, zoom, code)
        )', '${schema}', '${prefix}region_master_details', g);
    -- Lookup by tile extent
    EXECUTE pg_catalog.format('CREATE INDEX %I ON %I.%I USING gist (geom)', '${prefix}region_master_details_geom', '${schema}', '${prefix}region_master_details');
END $do$;

-- Loaded version per master. sha256 is of the data file; only sha256 decides a reload. pack_version is for display and investigation
CREATE TABLE $T{region_master_versions} (
    master_id TEXT PRIMARY KEY,
    pack_id TEXT NOT NULL,
    pack_version TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    row_count INTEGER NOT NULL,
    loaded_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

-- Loaded detailed boundaries per (master, level, scenario). They are stale when scenario_version or master_sha256 changes, or when the
-- master rows chosen by the points in time (as_of) change.
-- filled_codes: codes found neither in the source boundaries nor among the master's descendants, filled with the master's shape.
-- partial_codes: codes whose descendants were partly (those without source boundaries) filled with the master's shape.
-- simplify: how z11-13 were simplified (coverage = ST_CoverageSimplify; each = ST_SimplifyPreserveTopology per shape, used when
-- PostGIS is old or the shapes are not a coverage).
-- elapsed_ms: time from fetching to the end of writing, to estimate the next reload (scenarios sharing a fetch: the last group holds
-- the scenario's total)
CREATE TABLE $T{region_master_detail_versions} (
    master_id TEXT NOT NULL,
    level TEXT NOT NULL,
    source TEXT NOT NULL,
    scenario_version TEXT NOT NULL,
    master_sha256 TEXT NOT NULL,
    as_of DATE[] NOT NULL,
    row_count INTEGER NOT NULL,
    filled_codes TEXT[] NOT NULL,
    partial_codes TEXT[] NOT NULL,
    simplify TEXT NOT NULL,
    elapsed_ms INTEGER NOT NULL,
    loaded_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    PRIMARY KEY (master_id, level, source)
);
