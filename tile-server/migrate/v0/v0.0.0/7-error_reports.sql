
-- tile-server's error records: uncaught exceptions, 500s of the admin endpoints, and failed jobs and periodic tasks that look like
-- kazamap bugs, stored after redaction (source tile-server). The same bug is one row per (fingerprint, version); only count and
-- last_at advance, and the content is from the first occurrence (same as the api's error_reports). There are no users here, so
-- no last_user_uid, and nothing is sent from here (the api collects them with GET /errors, since = last_at, and sends from its
-- own records). Rows past the retention (90 days from last_at) are removed by gc-stale-cache-tables.
CREATE TABLE $T{error_reports} (
    uid CHAR(19) PRIMARY KEY,
    fingerprint TEXT NOT NULL, -- hex sha256 (ErrorFingerprint in shared/helpers/error_redact.ts)
    version TEXT NOT NULL, -- payload.version.build
    payload JSONB NOT NULL,
    count BIGINT NOT NULL DEFAULT 1,
    first_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    last_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
CREATE UNIQUE INDEX ${prefix}error_reports_fingerprint_version ON $T{error_reports} (fingerprint, version);
CREATE INDEX ${prefix}error_reports_last_at ON $T{error_reports} (last_at);
