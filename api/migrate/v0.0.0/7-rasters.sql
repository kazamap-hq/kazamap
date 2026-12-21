-- Imported rasters. Every change adds a row (immutable log); the newest is in rasters_live.
-- Rasters are kazamap's own data, separate from the user's database: the file is an EPSG:3857 COG at <uid>/<file_generation>.tif
-- in RASTER_DIR (a volume shared by the api and the tile-server), served as is with Range requests by the tile-server.
-- Every kazamap user can see them; renaming and deleting is for the creator and admins (checked by the API).
CREATE TABLE $T{rasters} (
    id BIGSERIAL PRIMARY KEY,
    uid CHAR(19) DEFAULT $T{gen_uid}(),
    created_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp(),
    deleted_at TIMESTAMPTZ,
    created_user_uid CHAR(19), -- the user who imported it (kept on renamed versions)
    updated_user_uid CHAR(19), -- the user who wrote this version
    properties JSON, -- display settings (color ramps, ...)
    name TEXT NOT NULL,
    import_uid CHAR(19), -- imports uid of the import
    source_name TEXT, -- original file name
    source_srid INTEGER, -- original CRS as EPSG (null if it has a CRS that matches no EPSG code)
    bounds DOUBLE PRECISION[] NOT NULL, -- extent in 4326: [west, south, east, north]
    width INTEGER NOT NULL, -- pixel size of the converted COG
    height INTEGER NOT NULL,
    bands JSON NOT NULL, -- [{ type, nodata, min, max, color_interp }] (alpha not included)
    alpha BOOLEAN NOT NULL DEFAULT false,
    resampling TEXT NOT NULL, -- resampling used for the conversion (GDAL name)
    min_zoom INTEGER NOT NULL,
    max_zoom INTEGER NOT NULL,
    file_generation CHAR(19) NOT NULL, -- file name (a UID: hard to guess, changed when the file is rebuilt)
    file_size BIGINT NOT NULL
);

CREATE INDEX ON $T{rasters} (uid, created_at);

CREATE OR REPLACE TRIGGER ${prefix}rasters_live_trigger
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
ON $T{rasters}
FOR EACH STATEMENT
EXECUTE FUNCTION $T{refresh_mview}();
