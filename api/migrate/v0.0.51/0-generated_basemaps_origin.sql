-- origin: where the served build of a blank basemap came from: { kind, built_at, generator }.
-- kind: "built" (from the masters here), "prebuilt" (downloaded from the place the pack names) or "file" (handed over by an administrator).
-- built_at and generator (kazamap and pack versions) are those of the kazamap that built it, while the built_at column is when it was put in place here.
-- NULL for builds recorded before this column existed (all built here).
ALTER TABLE $T{generated_basemaps} ADD COLUMN IF NOT EXISTS origin JSONB;
