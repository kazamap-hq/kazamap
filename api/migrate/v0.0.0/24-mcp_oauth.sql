-- OAuth for remote MCP: the api is the authorization server and gives AI clients tokens treated like expiring API keys.
-- Tokens, codes and client secrets are stored only as hex SHA-256, like API keys; the raw values are kept nowhere.
-- Not append-only, no _live (tokens rotate every hour and record their last use, so versioned tables with MVIEW refreshes would be
-- heavy; rewritten in place like ai_drafts, expired rows removed by the import queue's gc). Not copied when the connection changes
-- (users differ).

-- Clients registered by dynamic client registration (RFC 7591). Clients using a Client ID Metadata Document (client_id is an https
-- URL) are not stored here (the document is fetched each time the consent screen opens)
CREATE TABLE $T{mcp_oauth_clients} (
    client_id TEXT PRIMARY KEY,
    -- SHA-256 of the secret for client_secret_basic / client_secret_post clients. NULL for none (public clients)
    client_secret TEXT,
    token_endpoint_auth_method TEXT NOT NULL,
    -- Accepted redirect URIs (ones neither https nor loopback were dropped at registration)
    redirect_uris TEXT[] NOT NULL,
    -- Values sent at registration (not verified: self-declared)
    client_name TEXT,
    client_uri TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    -- When a token was last issued (a hint for gc of unused clients)
    last_used_at TIMESTAMPTZ
);

-- Authorization requests: stored by GET /oauth/authorize, checked on the consent screen, given an authorization code on "Allow",
-- and used once at the token endpoint. The request handle and the code are random; only their SHA-256 is stored
CREATE TABLE $T{mcp_oauth_requests} (
    request_hash TEXT PRIMARY KEY,
    -- authorize parameters (client_id, redirect_uri, state, code_challenge, code_challenge_method, resource, scope, response_type),
    -- before checking
    params JSONB NOT NULL,
    -- The browser that opened authorize (SHA-256 of the kazamap_oauth_browser cookie). The consent screen accepts only this browser
    -- (with a leaked handle, someone else cannot consent first with their own account and connect the user's AI to it)
    browser_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    -- The client as checked on the consent screen (client_name, kind); set only after checking
    client JSONB,
    checked_at TIMESTAMPTZ,
    -- "Allow" / "Cancel"
    user_uid CHAR(19),
    use_role TEXT,
    sql_write BOOLEAN,
    decided_at TIMESTAMPTZ,
    code_hash TEXT UNIQUE,
    -- When the code was used at the token endpoint and the grant made then (reusing a code revokes that grant)
    used_at TIMESTAMPTZ,
    grant_uid CHAR(19),
    -- The error (reason, status, redirect_to) with which checking the client on the consent screen closed the request. Later reads
    -- from the same browser get the same error, so a second read (e.g. React StrictMode in dev) does not hide the real reason
    closed_error JSONB
);
CREATE INDEX ${prefix}mcp_oauth_requests_created_at ON $T{mcp_oauth_requests} (created_at);

-- Grants: the token series from one consent (one row of "connected AI" on My page). Role and write permission mean the same as for API keys
CREATE TABLE $T{mcp_oauth_grants} (
    uid CHAR(19) PRIMARY KEY DEFAULT $T{gen_uid}(),
    user_uid CHAR(19) NOT NULL,
    client_id TEXT NOT NULL,
    client_name TEXT,
    redirect_uri TEXT NOT NULL,
    use_role TEXT,
    sql_write BOOLEAN NOT NULL DEFAULT false,
    resource TEXT NOT NULL,
    scope TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    -- disconnect (by the user), refresh_reuse, code_reuse, password (reset or change), local_admin (recreated), ...
    revoked_reason TEXT,
    -- The client's authentication when its metadata document declares private_key_jwt: { method, jwks_uri, alg }, copied from the
    -- request as read on the consent screen. NULL for none or a secret (dynamic registration keeps its method in mcp_oauth_clients).
    -- The token endpoint verifies client_assertion with the keys at this jwks_uri
    client_auth JSONB
);
CREATE INDEX ${prefix}mcp_oauth_grants_user_uid ON $T{mcp_oauth_grants} (user_uid);

-- Access tokens (kzat_) and refresh tokens (kzrt_)
CREATE TABLE $T{mcp_oauth_tokens} (
    token_hash TEXT PRIMARY KEY,
    grant_uid CHAR(19) NOT NULL,
    kind TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL,
    -- When a refresh token was rotated (if it comes again, it was reused: the whole series is revoked)
    used_at TIMESTAMPTZ
);
CREATE INDEX ${prefix}mcp_oauth_tokens_grant_uid ON $T{mcp_oauth_tokens} (grant_uid);
CREATE INDEX ${prefix}mcp_oauth_tokens_expires_at ON $T{mcp_oauth_tokens} (expires_at);

-- Used client_assertion jti values (SHA-256 of client_id and jti), kept until exp; the same one again is invalid_client.
-- Removed by the cleanup (the import queue's gc)
CREATE TABLE $T{mcp_oauth_assertions} (
    jti_hash TEXT PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX ${prefix}mcp_oauth_assertions_expires_at ON $T{mcp_oauth_assertions} (expires_at);
