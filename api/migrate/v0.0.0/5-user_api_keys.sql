-- API keys. Append-only, the newest row per uid is current (user_api_keys_live).
CREATE TABLE $T{user_api_keys} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    properties JSON,
    tags TEXT[],
    expires_at TIMESTAMPTZ,
    created_user_uid CHAR(19),
    user_uid CHAR(19),
    api_key TEXT,
    use_role TEXT,
    -- Whether the key may write from the query tab (chosen by the owner, default no). Writing needs both this and the owner's own
    -- permission, so a leaked read-only key cannot rewrite users to become admin. NULL and false mean no
    sql_write BOOLEAN
);

CREATE INDEX ON $T{user_api_keys} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}user_api_keys_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{user_api_keys}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
