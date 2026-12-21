-- Data export jobs (same shape as imports). Every status change adds a row (immutable log); the newest is in exports_live.
-- Progress (rows read, ...) lives only in Redis (BullMQ job.progress). Finished files go to a temporary directory
-- (removed after data_export.ttl_hours).
CREATE TABLE $T{exports} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(), -- export_id (also the BullMQ jobId)
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19), -- the user who started the export (also on worker rows; only this user can download the file)
    properties JSON, -- { warnings? }
    status TEXT NOT NULL, -- queued / running / succeeded / failed / canceled
    request JSON NOT NULL, -- the validated DataExportRequest
    pg_role TEXT, -- the effective role when the export started (the worker reads with it; null keeps the connection role = simple mode)
    format TEXT NOT NULL,
    source_name TEXT, -- original name (schema.table for a table)
    table_uid CHAR(19), -- tables_info uid of the source table
    file_name TEXT, -- download file name
    file_size BIGINT,
    row_count BIGINT,
    error JSON, -- { reason, message? }
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ
);

CREATE INDEX ${prefix}exports_uid_created_at_idx ON $T{exports} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}exports_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{exports}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
