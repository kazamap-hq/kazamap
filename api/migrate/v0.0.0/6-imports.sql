-- Import jobs. Every status change adds a row (immutable log); the newest is in imports_live.
-- Fine-grained progress (rows read, ...) lives only in Redis (BullMQ job.progress).
CREATE TABLE $T{imports} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(), -- import_id (also the BullMQ jobId)
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19), -- the user who started the import (also on rows written by the worker)
    properties JSON,
    status TEXT NOT NULL, -- queued / running / succeeded / failed / canceled
    plan JSON NOT NULL, -- the validated ImportPlan
    pg_role TEXT, -- the effective role when the import started (the worker runs SET LOCAL ROLE; null keeps the connection role)
    source_name TEXT, -- original file name / URL
    source_size BIGINT,
    target_schema TEXT, -- table imports only (null for rasters)
    target_table TEXT,
    table_uid CHAR(19), -- tables_info uid of the imported table
    raster_uid CHAR(19), -- rasters uid of the imported raster
    schedule_uid CHAR(19), -- the import_schedules uid if a schedule queued it
    row_count BIGINT,
    error JSON, -- { reason, message, issues? }
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    schedule_run_uid CHAR(19) -- the import_schedule_runs uid (every scheduled import belongs to a run; schedule_uid is set too)
);

CREATE INDEX ON $T{imports} (uid, created_at);
-- Reads a run's imports from the base table: transactions that write must not read _live (the REFRESH locks would deadlock)
CREATE INDEX ${prefix}imports_schedule_run_uid_idx ON $T{imports} (schedule_run_uid) WHERE schedule_run_uid IS NOT NULL;

CREATE OR REPLACE TRIGGER ${prefix}imports_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{imports}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
