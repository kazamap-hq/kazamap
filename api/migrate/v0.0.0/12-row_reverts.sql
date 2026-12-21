-- Record of row reverts. After POST /tables/:uid/rows/:key/revert adds a version and commits, kazamap_app adds one row here.
-- Rows are only added; no _live.
-- The user's table gets no "reverted from" column (a kz_ column would have to be added to every child of a partitioned table).
-- Only used by the history screen to show "reverted to version ...". The versions are correct without it (it is written after
-- the commit, so a failure only loses the record).
-- kz_uid and kz_id are values from the user's table (CHAR(19) when imported, but other systems may write versions), so TEXT.
CREATE TABLE $T{row_reverts} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    created_user_uid CHAR(19), -- who reverted
    table_uid CHAR(19) NOT NULL, -- tables_info uid of the _live (the API's :uid)
    kz_uid TEXT NOT NULL, -- the entity
    kz_id TEXT NOT NULL, -- the version added by the revert
    reverted_from_kz_id TEXT NOT NULL -- the version reverted to
);

CREATE UNIQUE INDEX ${prefix}row_reverts_table_kz_id ON $T{row_reverts} (table_uid, kz_id);
