
-- tile-server only touches its own schemas; it never changes the user's schemas.
-- Created only when missing: CREATE SCHEMA IF NOT EXISTS still checks CREATE on the database even when the schema exists,
-- so it fails when setup runs this as the owner role (system_role); setup creates the schema beforehand (shared/helpers/owner_role.ts).
-- ${schema} is expanded verbatim, so the schema is looked up by name and created with %I (an unquoted CREATE SCHEMA would fold
-- names with upper case or symbols to a different, lower-case schema than the quoted one setup creates).
DO $do$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname = '${schema}'::name) THEN
        EXECUTE pg_catalog.format('CREATE SCHEMA %I', '${schema}');
    END IF;
END $do$;

-- Schema for cache tables (same name as TileCacheSchemaName in shared). Cache tables are owned by the layer's pg_role, so pg_role
-- needs CREATE on this schema. It is kept out of every kazamap connection's search_path, so functions or operators a pg_role puts
-- here are never picked up by tile-server's SQL running with the connection role's privileges.
-- Created only when missing, like the schema above (with the owner role, setup creates it beforehand). A user without CREATE on the
-- database (a DBA created the schemas and handed them over) cannot create it, so stop with what to ask for.
DO $do$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname = '${schema}_cache'::name) THEN
        EXECUTE pg_catalog.format('CREATE SCHEMA %I', '${schema}_cache');
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE EXCEPTION 'cannot create schema ${schema}_cache (tile-server keeps cache tables there)'
        USING HINT = pg_catalog.format('Ask the DB administrator to run: CREATE SCHEMA %I AUTHORIZATION %I;', '${schema}_cache', current_user);
END $do$;

-- Needed for ST_AsMVT, ST_Simplify and the like. Ensured here too so tile-server is self-contained without the api
-- (the api's migrate does the same; it is idempotent).
CREATE EXTENSION IF NOT EXISTS postgis;

-- $T{<name>} expands to ${schema}.${prefix}<name>
-- system is the migrate track: v0 (migrate/v0/, run at startup), v1, ... (migrate/v1/, $T_v1{...}), server (migrate/server/:
-- schemas, extensions, GRANTs that need an admin user; not run at startup).
CREATE TABLE $T{db_versions} (
    major INT,
    minor INT,
    patch INT,
    version TEXT,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    status TEXT,
    system TEXT NOT NULL DEFAULT 'v0'
);
-- The runner cannot record v0.0.0 before this table exists, so the row is written here (system takes its default, v0).
INSERT INTO $T{db_versions}
(major, minor, patch, started_at, status)
VALUES (0, 0, 0, pg_catalog.clock_timestamp(), 'EXECUTE: v0.0.0/0-initial');

-- Same implementation as gen_uid() in the api's migrate. tile-server does not depend on the api's schema or functions,
-- so it is copied here on purpose instead of referenced across schemas.
-- Used only for the public job ids (job_uid); layer_id is never generated with it (it is given explicitly or a content hash).
-- Randomness comes from PG's own gen_random_uuid() (CSPRNG; no pgcrypto needed). Of the 16 bytes of a version 4 uuid,
-- the 14 bytes that hold no version or variant bits are taken from two uuids.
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
