-- User scenarios: an import plan without the file and the target, saved under a name. Every change adds a row (immutable log);
-- the newest is in import_scenarios_live. Everyone can see and use them (they belong to the whole kazamap); the creator and admins
-- may edit or delete them (checked by the api). Kept only in kazamap's schema; nothing is written to the user's database.
-- plan, tables and series_rules are JSON, not JSONB, to keep the key order when exported.
CREATE TABLE $T{import_scenarios} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19), -- who wrote this version (_live: the first version's user is created_user_uid, the newest updated_user_uid)
    properties JSON,
    title TEXT NOT NULL,
    hint TEXT,
    -- A single-table scenario: the validated ScenarioPlanDef (same shape as a pack scenario's plan; CheckUserScenarioPlan in
    -- shared/types/user_scenarios.ts). Exactly one of plan / tables
    plan JSON,
    -- Grouping rules (ImportSeriesRules in shared/ingest/series.ts): which files in a zip go into one table, what to leave out first,
    -- how to fold them. NULL = automatic. Only whole scenarios (tables) have them
    series_rules JSON,
    -- A whole scenario: how to read every table a zip is split into, [{ rule, match, plan }]
    -- (validated by CheckUserScenarioTables / ResolveUserScenarioBody)
    tables JSON
);

CREATE INDEX ${prefix}import_scenarios_uid_created_at_idx ON $T{import_scenarios} (uid, created_at);
-- NOT VALID: only new rows are checked (as on existing installations)
ALTER TABLE $T{import_scenarios} ADD CONSTRAINT import_scenarios_plan_or_tables CHECK ((plan IS NULL) <> (tables IS NULL)) NOT VALID;
ALTER TABLE $T{import_scenarios} ADD CONSTRAINT import_scenarios_rules_with_tables CHECK (series_rules IS NULL OR tables IS NOT NULL) NOT VALID;

CREATE OR REPLACE TRIGGER ${prefix}import_scenarios_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{import_scenarios}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
