-- Sharing of maps and layers. Adding, changing or removing a share adds a row (immutable log); the newest is in shares_live.
-- Kept only in kazamap's schema; nothing is written to the user's database.
-- The same (target_kind, target_uid, scope, user_uid) is one row in _live (the api adds versions to the same uid).
--   target_kind: map / layer
--   scope      : users (the user in user_uid) / all (every signed-in user; guests excluded) / public (public link, with token)
--   access     : view / edit
--   token      : the public link token for scope public (a random value separate from uid)
--   hide_sql   : layer shares only. When true, this audience (everyone for all) gets no SQL text of query layers and cannot duplicate them
CREATE TABLE $T{shares} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19), -- who wrote this version (added, changed or removed the share)
    properties JSON,
    tags TEXT[],
    target_kind TEXT NOT NULL,
    target_uid CHAR(19) NOT NULL,
    scope TEXT NOT NULL,
    user_uid CHAR(19), -- the user for scope = users
    access TEXT NOT NULL,
    token TEXT,
    hide_sql BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX ${prefix}shares_uid_created_at_idx ON $T{shares} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}shares_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{shares}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
