-- Users. Append-only: every change adds a row, the newest row per uid is current (users_live).
-- Code that adds a version copies every column from the previous one (pg_roles, sql_write, disabled_at, ...); a column left out is reset.
CREATE TABLE $T{users} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19),
    properties JSON,
    tags TEXT[],
    status TEXT,
    provider TEXT,
    subject TEXT,
    email TEXT,
    password_hash TEXT,
    display_name TEXT,
    role TEXT NOT NULL DEFAULT 'user',
    pg_role TEXT, -- the default role (the current role right after sign-in). NULL or one of pg_roles
    default_locale TEXT,
    pg_roles TEXT[], -- the roles the user may use (like GRANT ROLE / USE ROLE). NULL is read as [pg_role] by users_live
    sql_write BOOLEAN, -- may write from the query tab (admins always may). NULL and false mean no
    -- When an admin disabled the user (NULL = enabled). A disabled user cannot get in by any route.
    -- Not a deleted version: users missing from users_live would be re-created by the IdP on the next sign-in.
    disabled_at TIMESTAMPTZ
);
CREATE INDEX ON $T{users} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}users_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{users}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
