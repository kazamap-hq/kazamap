-- Marker that the first administrator is awaited (auth.yaml type oidc / firebase): only the browser that ran setup (or that received
-- the value from the CLI reissue) can create the first admin. A row means "waiting" (one row only; to recreate it, delete then insert).
-- While waiting, new users are not created from OIDC sign-ins or Bearer JWTs (locked).
-- setup_hash: hex SHA-256 of the setup token (browser localStorage). ticket_hash: hex SHA-256 of the current admin-creation ticket
-- (sessionStorage); reissuing replaces it. The values themselves are not stored (both are 32 random bytes, so scrypt is not needed).
-- Creating the admin deletes the row (DELETE ... RETURNING, so only one person wins).
-- Not append-only (versions have no meaning; deleting is the operation itself), no _live. Not copied when the connection changes.
CREATE TABLE $T{first_admin_claims} (
    id BIGSERIAL PRIMARY KEY,
    setup_hash TEXT NOT NULL,
    ticket_hash TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    ticket_at TIMESTAMPTZ,
    -- Roles given to the claiming admin in strict mode (without one, an admin gets 403 role_required). auth.yaml's new_user would
    -- apply to everyone who comes later, so the claim carries them. Same shape as users: the allowed set and the default role.
    -- NULL in simple mode (no roles are given)
    pg_roles TEXT[],
    pg_role TEXT
);
