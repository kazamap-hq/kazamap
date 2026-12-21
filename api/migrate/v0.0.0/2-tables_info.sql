-- Tables kazamap knows about (filled by the scan). Append-only, the newest row per uid is current (tables_info_live).
-- Code that adds a version (scan, metadata edits, import properties) copies every column from the previous one.
CREATE TABLE $T{tables_info} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    structure_hash TEXT,
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19), -- the user who wrote this row (ran the scan or edited the metadata); same name as in the other tables
    properties JSON,
    tags TEXT[],
    type TEXT NOT NULL, -- whether kazamap imported the table or not
    table_type TEXT, -- table, view, mview, foreign table
    table_schema TEXT,
    table_name TEXT,
    table_oid OID, -- a tracking hint: matched by oid first, then by (schema, name). kazamap's own id is the uid
    columns JSON,
    primary_columns JSON,
    geom_columns JSON, -- used by the system, so kept together in JSON (type, name, srid, ...)
    is_writable BOOLEAN,
    has_live BOOLEAN,
    live_uid CHAR(19), -- for the base row of an append table, the uid of its <name>_live. The scan carries it over from the previous row
    is_hidden BOOLEAN,
    read_roles TEXT[], -- roles with SELECT (owner and PUBLIC included; schema USAGE is also required)
    write_roles TEXT[], -- roles with any of INSERT/UPDATE/DELETE (same rule)
    status TEXT, -- ready = usable; otherwise the property that still needs a value
    -- The raw table and schema comments, read by the scan with obj_description. kazamap never writes COMMENT ON;
    -- the kz[...] notation is interpreted in the API responses
    comment TEXT,
    schema_comment TEXT
);

CREATE INDEX ON $T{tables_info} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}tables_info_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{tables_info}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
