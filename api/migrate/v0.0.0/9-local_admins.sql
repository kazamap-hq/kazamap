-- Credentials of the local administrator (local-admin): the break-glass account that always exists, whatever auth.yaml's type is.
-- Append-only like users (the newest row per uid is current). uid is the same value as the users row (one local_admins row per user);
-- that users row has provider='local-admin', subject='admin', role='admin'.
-- The password lives here, not in users.password_hash, so that the type: password sign-in never finds local-admin.
-- Hashes use the self-describing format of manager/password.ts (scrypt for now).
CREATE TABLE $T{local_admins} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19),
    password_hash TEXT NOT NULL,
    totp_secret TEXT, -- plain text: verifying a TOTP code needs the original value
    last_password_change_at TIMESTAMPTZ,
    -- Ten one-time recovery codes for a lost TOTP device, as hex SHA-256 (the codes are 80 random bits, so scrypt is not needed).
    -- Using one adds a version without it. NULL when two-step verification is off
    recovery_codes TEXT[]
);
CREATE INDEX ON $T{local_admins} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}local_admins_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{local_admins}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
