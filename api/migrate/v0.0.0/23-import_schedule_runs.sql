-- Runs of scheduled imports. Each run (cron or "run now") is one run, and every status change adds a row (immutable log); the newest
-- is in import_schedule_runs_live. The imports a run queued point to it with imports.schedule_run_uid.
-- A single-table schedule is also "a run + one import", so "has the previous run finished", counting consecutive failures and
-- notifications all go through runs. Kept only in kazamap's schema; nothing is written to the user's database.
CREATE TABLE $T{import_schedule_runs} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(), -- run_id
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19), -- the schedule's owner (as for imports; also for "run now")
    properties JSON,
    schedule_uid CHAR(19) NOT NULL, -- import_schedules uid
    manual BOOLEAN NOT NULL DEFAULT false, -- queued by "run now" (POST /imports/schedules/:id/run)
    status TEXT NOT NULL, -- running / succeeded / failed / canceled
    stage TEXT, -- downloading / reading / grouping / importing (a finished run keeps its last stage)
    error JSON, -- failure in fetching, pre-reading or grouping ({ reason, message }); import failures are in imports.error
    summary JSON, -- summary of the grouping (whole-scenario schedules)
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ
);

CREATE INDEX ${prefix}import_schedule_runs_uid_created_at_idx ON $T{import_schedule_runs} (uid, created_at);
-- Reads a schedule's last run from the base table: transactions that write must not read _live (the REFRESH locks would deadlock)
CREATE INDEX ${prefix}import_schedule_runs_schedule_created_at_idx ON $T{import_schedule_runs} (schedule_uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}import_schedule_runs_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{import_schedule_runs}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
