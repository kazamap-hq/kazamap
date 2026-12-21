-- Local record of kazamap's errors (webui, api 5xx, background work), stored as the redacted content.
-- The same bug is one row per (fingerprint, version); count and last_at just move forward (no limit on count or volume: rows grow
-- only with the number of distinct bugs). payload is from the first occurrence (so it does not change after being sent).
-- last_user_uid is only for the local screen and is never sent. Rows whose last_at is older than error_report.retention_days
-- (default 90) are removed by the import queue's gc.
-- Not append-only, no _live (like ai_drafts: a local record that expires). Not copied when the connection changes.
CREATE TABLE $T{error_reports} (
    uid CHAR(19) PRIMARY KEY, -- report number (shown on screen)
    fingerprint TEXT NOT NULL, -- hex sha256 (ErrorFingerprint in shared/helpers/error_redact.ts)
    version TEXT NOT NULL, -- payload.version.build
    source TEXT NOT NULL, -- webui / api / worker / tile-server
    payload JSONB NOT NULL,
    count BIGINT NOT NULL DEFAULT 1,
    first_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    last_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    last_user_uid CHAR(19) -- null for background work (a worker has no user)
);
CREATE UNIQUE INDEX ${prefix}error_reports_fingerprint_version ON $T{error_reports} (fingerprint, version);
CREATE INDEX ${prefix}error_reports_last_at ON $T{error_reports} (last_at);

-- History of sending error reports: one row per send (never overwritten). Both successes (ok) and failures (receiver unreachable,
-- unexpected response, a non-https destination in YAML) are kept; a content mismatch (409) sends nothing and is not kept.
--   receipt: the receiver's receipt number (successes only)
--   reason : why it failed (send_failed / endpoint_invalid)
--   why    : a short cause (status_500, ENOTFOUND, timeout, invalid_response, ...; never the receiver's response text)
-- The api deletes these together with the report (DeleteErrorReport, CleanupErrorReports). Not copied when the connection changes.
CREATE TABLE $T{error_report_sends} (
    uid CHAR(19) PRIMARY KEY DEFAULT $T{gen_uid}(),
    report_uid CHAR(19) NOT NULL, -- error_reports.uid
    sent_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    sent_by CHAR(19) NOT NULL, -- who sent it (the user or an admin)
    ok BOOLEAN NOT NULL,
    receipt TEXT,
    reason TEXT,
    why TEXT
);
CREATE INDEX ${prefix}error_report_sends_report ON $T{error_report_sends} (report_uid, sent_at);

-- Per-installation secrets. The error report's install id is an HMAC of this secret and the year-month (it changes every month, so
-- reports cannot be linked to the same installation across months). The row is created on first use (the api's InstallSecret,
-- INSERT ... ON CONFLICT DO NOTHING). Never sent out; a leak only tells whether reports of the same month come from the same
-- installation. Not copied when the connection changes (the new database is a new installation).
CREATE TABLE $T{install_secrets} (
    name TEXT PRIMARY KEY, -- purpose (error_report)
    secret TEXT NOT NULL, -- 64 hex chars
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
