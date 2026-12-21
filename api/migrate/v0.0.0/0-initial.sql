
CREATE EXTENSION IF NOT EXISTS postgis;

-- Creating or resetting the schema (DROP included) needs a superuser, so migrate does not do it.
-- Setup (InitialDB) prepares the schema as a superuser beforehand.
-- A full reset (clean) is a separate option of migrate.

-- $T{<string>} expands to ${schema}.${prefix}<string>
CREATE TABLE IF NOT EXISTS $T{db_versions} (
    major INT,
    minor INT,
    patch INT,
    version TEXT,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    status TEXT
);
INSERT INTO $T{db_versions}
(major, minor, patch, started_at, status)
VALUES (0, 0, 0, pg_catalog.clock_timestamp(), 'EXECUTE: v0.0.0/0-initial');

-- Random bytes come from the core gen_random_uuid() (PG13+, CSPRNG), so pgcrypto is not needed.
-- A version 4 uuid has fixed version and variant bits; the 14 bytes without them are taken from two uuids.
-- search_path = pg_catalog keeps the caller's search_path from changing the functions and operators used inside.
CREATE OR REPLACE FUNCTION $T{gen_uid}()
    RETURNS text
    LANGUAGE plpgsql
    VOLATILE PARALLEL SAFE
    COST 100
    SET search_path = pg_catalog
AS $BODY$
DECLARE
    base_chars  CONSTANT text  := '1345679ACDEFGHJKLMNPRTVWXZ';
    random_at   CONSTANT int[] := ARRAY[0, 1, 2, 3, 4, 5, 7, 9, 10, 11, 12, 13, 14, 15];
    a           bytea := uuid_send(gen_random_uuid());
    b           bytea := uuid_send(gen_random_uuid());
    result_str  text := '';
    v           int;
BEGIN
    FOR i IN 0..15 LOOP
        IF i < 14 THEN
            v := get_byte(a, random_at[i + 1]);
        ELSE
            v := get_byte(b, random_at[i - 13]);
        END IF;
        -- The modulo bias exists in theory, but loses well under 0.05 bit over 16 chars: no practical harm
        result_str := result_str || substr(base_chars, (v % 26) + 1, 1);
    END LOOP;

    -- XXXX-XXXX-XXXX-XXXX
    RETURN substr(result_str, 1, 4)  || '-' ||
           substr(result_str, 5, 4)  || '-' ||
           substr(result_str, 9, 4)  || '-' ||
           substr(result_str, 13, 4);
END;
$BODY$;

-- Statement trigger that refreshes <table>_live after a write.
-- REFRESH builds from a snapshot taken before it waits for the view's lock, so two overlapping writers could make the later one
-- overwrite the view without the earlier one's rows. A materialized view cannot be locked with LOCK TABLE, so an advisory lock is
-- taken first in a separate statement; the REFRESH that follows then sees the committed rows of the previous transaction.
-- The lock has two keys (a constant for kazamap's REFRESH, then the view name) so it does not collide with other apps' advisory locks.
-- search_path = pg_catalog: FORMAT and || would otherwise be resolved through the caller's search_path (the system schema).
CREATE OR REPLACE FUNCTION $T{refresh_mview}()
    RETURNS trigger
    LANGUAGE plpgsql
    VOLATILE PARALLEL SAFE
    COST 100
    SET search_path = pg_catalog
AS $BODY$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('kazamap:refresh_mview'), hashtext(FORMAT('%I.%I', TG_TABLE_SCHEMA, TG_TABLE_NAME || '_live')));
    EXECUTE(FORMAT('REFRESH MATERIALIZED VIEW %I.%I', TG_TABLE_SCHEMA, TG_TABLE_NAME || '_live'));
    EXECUTE(FORMAT('ANALYZE %I.%I', TG_TABLE_SCHEMA, TG_TABLE_NAME || '_live'));

    RETURN null;
END;
$BODY$;
