-- Per-user decryption key for the user's own AI keys. The AI keys are kept in the browser (IndexedDB) as AES-GCM ciphertext and the
-- decryption key (32 random bytes) is kept here, handed only to the signed-in user (GET /ai/user_key). A leaked database or backup
-- has no ciphertext; a leaked device has no key.
-- Deleted on password reset or change, local-admin MFA setup, the user's "delete everything", and an admin's
-- DELETE /users/:uid/ai_user_key; that makes the ciphertext on every device useless. A new key (new key_id) is made on the next request.
-- Not append-only and no _live (keeping versions would defeat the deletion). Not copied when the connection changes (users differ).
CREATE TABLE $T{ai_user_keys} (
    user_uid CHAR(19) PRIMARY KEY,
    key_id TEXT NOT NULL,
    secret BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);

-- Drafts made by an AI. For heavy writes (imports, writing SQL, ...) the AI leaves a draft here and passes its URL (/draft/:uid);
-- the user opens it on screen and runs it. A draft is only the screen's initial values and carries no permission (running it uses
-- the usual API and permissions). Only the user who left it can read it.
-- The uid is made by the tool. The expiry is created_at + the current ai.draft.ttl_days (default 7), decided when read (not stored,
-- so changing the setting changes existing drafts too); expired drafts are removed by the import queue's gc.
-- Not append-only, no _live (edits on screen are not written back; drafts are temporary). Not copied when the connection changes.
CREATE TABLE $T{ai_drafts} (
    uid CHAR(19) PRIMARY KEY,
    user_uid CHAR(19) NOT NULL,
    kind TEXT NOT NULL,
    body JSONB NOT NULL,
    body_version INTEGER NOT NULL,
    pg_role TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    executed_at TIMESTAMPTZ,
    result JSONB
);
CREATE INDEX ${prefix}ai_drafts_created_at ON $T{ai_drafts} (created_at);
