-- Audit of settings changes: who changed which keys of which section, and when. Rows are only added, never changed.
-- **No values or secrets** (key names only).
-- kind: settings (saved by PUT /setup, one row per section) / db_switch (change of the database connection).
-- db_* are for db_switch only: the connection before and after (host, port, database, user only, no password), the case and the stage.
-- created_user_name keeps the previous database's user name while a switch to another database has no admin there yet.
CREATE TABLE $T{config_changes} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    created_user_uid CHAR(19), -- the admin who made the change
    created_user_name TEXT,
    kind TEXT NOT NULL, -- settings / db_switch
    section TEXT, -- app / auth / redis / db
    keys TEXT[] NOT NULL DEFAULT '{}', -- changed keys (dot paths inside the section; an array counts as one)
    db_case TEXT, -- same / outdated / new / other
    db_stage TEXT, -- started / done / failed (failed is written to the previous database)
    db_before JSON, -- { host, port, database, user }
    db_after JSON
);

CREATE INDEX ${prefix}config_changes_created_at ON $T{config_changes} (created_at);
