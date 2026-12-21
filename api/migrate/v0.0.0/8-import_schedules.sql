-- Scheduled imports. Every change adds a row (immutable log); the newest is in import_schedules_live.
-- Each run is an import_schedule_runs row with its imports. Rows change only when the user edits the schedule or kazamap disables it
-- after repeated failures. The timing lives in a BullMQ job scheduler (id = "sync:<uid>"); this table is the source of truth and the
-- worker brings BullMQ in line with it on start.
-- A schedule references a scenario (pack scenario id or user scenario uid) plus a source and a target; the plan is built from the
-- scenario on every run, so editing the scenario changes the next run.
CREATE TABLE $T{import_schedules} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19), -- the user who registered it (kept on edited versions; runs are queued as this user's imports)
    updated_user_uid CHAR(19), -- the user who wrote this version (null when kazamap disabled it)
    properties JSON,
    pg_role TEXT, -- the effective role at registration (each run uses SET LOCAL ROLE)
    pattern TEXT NOT NULL, -- 5-field cron
    timezone TEXT NOT NULL,
    enabled BOOLEAN NOT NULL,
    disabled_reason TEXT, -- failures (kazamap disabled it after repeated failures); null when the user disabled it
    source_name TEXT,
    target_schema TEXT,
    target_table TEXT,
    scenario_id TEXT, -- a pack scenario; exactly one of scenario_id / scenario_uid
    scenario_uid CHAR(19), -- an import_scenarios uid
    source JSON NOT NULL, -- url or scenario (scopes)
    target JSON, -- a single-table target (if_exists: replace / append); exactly one of target / targets
    -- Target of a whole-scenario schedule: { schema, if_exists, tables: [{ series, table, conflict_key? }] }.
    -- JSON, not JSONB, to keep the key order when exported
    targets JSON,
    -- Target table names (one for a single-table schedule, same as target_table), to find the schedules writing to a table
    target_tables TEXT[]
);

CREATE INDEX ON $T{import_schedules} (uid, created_at);
-- NOT VALID: only new rows are checked (as on existing installations)
ALTER TABLE $T{import_schedules} ADD CONSTRAINT import_schedules_target_or_targets CHECK ((target IS NULL) <> (targets IS NULL)) NOT VALID;

CREATE OR REPLACE TRIGGER ${prefix}import_schedules_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{import_schedules}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
