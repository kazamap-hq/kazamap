-- Cover images of maps and layers (maps.cover_sha256 / map_layers.cover_sha256 point here). Kept only in kazamap's schema; nothing is
-- written to the user's database, and no S3, destination or files are used.
--   sha256            : hex SHA-256 of the image bytes. The same image is one row
--   mime              : image/webp only (the api accepts WebP up to 256px per side)
--   unreferenced_since: when the cleanup found that no current version references the image (set back to NULL if referenced again).
--                       The cleanup (CleanupImages) deletes images N days after this; references from older versions do not count
CREATE TABLE $T{images} (
    uid CHAR(19) PRIMARY KEY DEFAULT $T{gen_uid}(),
    sha256 TEXT NOT NULL UNIQUE,
    mime TEXT NOT NULL,
    bytes BYTEA NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    created_user_uid CHAR(19),
    unreferenced_since TIMESTAMPTZ
);
