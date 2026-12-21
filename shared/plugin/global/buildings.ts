// Building footprint scenarios (world-wide layers): Microsoft and Google. Both are served as one file per tile, so the scope is "tile"
// (each value has a bbox, and users pick tiles on the map in the open data screen).
//
// Sources:
// - Microsoft GlobalMLBuildingFootprints (https://github.com/microsoft/GlobalMLBuildingFootprints): world-wide. License is
//   Community Data License Agreement - Permissive 2.0 (CDLA-Permissive-2.0, not ODbL as before). The list dataset-links.csv has
//   30,344 tiles (quadkey level 9, about 78 km at the equator; split by region at borders), 117 GB in total, up to 292 MB per tile (Tokyo).
//   Each file is gzipped GeoJSON, one feature per line (named .csv.gz). properties: height and confidence (-1 if absent); geometry is a WGS84 Polygon.
// - Google Open Buildings v3 (https://sites.research.google/gr/open-buildings/): Africa, South Asia, Southeast Asia, Latin America, the Caribbean.
//   License is CC BY 4.0 or ODbL 1.0, chosen by the user. Files per S2 level 6 cell (polygons_s2_level_6_gzip_no_header): 3,330 tiles,
//   median 9 MB, max 1.7 GB. Each is a gzipped CSV without header (latitude, longitude, area_in_meters, confidence, geometry (WKT), full_plus_code).
//   The level 4 files (with header) are up to 8 GB each, over the download limit, so they are not used.
// - The tile list and extents are generated into buildings_data.ts by tools/buildings.mts (values are built in buildings_values.ts).

import type { LocalizedText, ScenarioDef, ScenarioGroupDef, ScenarioScopeDef } from "../types"
import { GLOBAL_DATA_BYTES, MS_BUILDINGS_PART_ID, MS_BUILDINGS_RELEASE } from "./summary"

export const BUILDINGS_GROUPS: ScenarioGroupDef[] = [
    { id: "global.microsoft", label: { en_US: "Microsoft" } },
    { id: "global.google", label: { en_US: "Google" } },
]

const TILE_LABEL = { en_US: "Tiles" } satisfies LocalizedText
const TILE_HINT = {
    en_US: "Choose the tiles of the area on the map.",
} satisfies LocalizedText

// ------------------------------------------------------------------ Microsoft

/** Tile list (MsTileValues in buildings_values.ts, via scope_data.ts). */
export const MS_BUILDINGS_DATA = "data/buildings_microsoft.json"
/** Tile list (GoogleTileValues in buildings_values.ts, via scope_data.ts). */
export const GOOGLE_BUILDINGS_DATA = "data/buildings_google.json"

// The tile list (value, display name, size, extent, URL parts; about 30,000 entries) is a data file list read only by the api; the web UI fetches it with GET /scenarios/:id/scopes/:scope.
// No limit on the number of tiles is set here: the download size limit (import.max_upload_bytes) stops oversized imports, and raising it allows a wide area in one import.
const msScope: ScenarioScopeDef = { id: "tile", label: TILE_LABEL, list: { data: MS_BUILDINGS_DATA }, hint: TILE_HINT, required: true }
/** -1 in height and confidence (no value) is imported as in the source. The geometry comes from the GeoJSON geometry (a STRUCT from read_json). */
const MS_TRANSFORM = `SELECT properties.height AS height, properties.confidence AS confidence,
    ST_GeomFromGeoJSON(to_json(geometry)) AS geom
FROM source`

// ------------------------------------------------------------------ Google

const googleScope: ScenarioScopeDef = { id: "tile", label: TILE_LABEL, list: { data: GOOGLE_BUILDINGS_DATA }, hint: TILE_HINT, required: true }

/**
 * License (CC BY 4.0 or ODbL 1.0, chosen by the user at import). It is not part of the download URL; the license of the chosen value
 * goes into the attribution of the imported table (a per-value license of the scope).
 */
const googleLicenseScope: ScenarioScopeDef = {
    id: "license",
    label: { en_US: "License" },
    values: [
        {
            value: "cc_by_4_0", label: { en_US: "CC BY 4.0" },
            license: { licenseClass: "open", license: "CC BY 4.0", attribution: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
        },
        {
            value: "odbl_1_0", label: { en_US: "ODbL 1.0" },
            license: { licenseClass: "share_alike", license: "ODbL 1.0", attribution: "ODbL 1.0", url: "https://opendatacommons.org/licenses/odbl/1-0/" },
        },
    ],
    hint: { en_US: "Choose the license under which you use the data." },
    required: true,
    max: 1,
}

/** Names columns of the header-less CSV (column0 to column5) and turns WKT into geometry. Center lat/lon are not imported since they can be derived from the geometry. */
const GOOGLE_TRANSFORM = `SELECT column2 AS area_in_meters, column3 AS confidence, column5 AS full_plus_code, ST_GeomFromText(column4) AS geom
FROM source`

// ------------------------------------------------------------------ Scenarios

export const BUILDINGS_SCENARIOS: ScenarioDef[] = [
    {
        id: "global.microsoft.buildings",
        group: "global.microsoft",
        title: { en_US: "Building footprints (world)" },
        hint: {
            en_US: "Building footprints extracted from satellite imagery by machine learning. Height and confidence are available only for some buildings.",
        },
        publisher: { en_US: "Microsoft" },
        version: MS_BUILDINGS_RELEASE,
        licenseClass: "open",
        license: "CDLA-Permissive-2.0",
        attribution: "Microsoft Global ML Building Footprints (CDLA-Permissive-2.0)",
        homepage: "https://github.com/microsoft/GlobalMLBuildingFootprints",
        acquire: {
            hosts: ["minedbuildings.z5.web.core.windows.net"],
            scopes: [msScope],
            files: [{
                url: `https://minedbuildings.z5.web.core.windows.net/global-buildings/${MS_BUILDINGS_RELEASE}/global-buildings.geojsonl/RegionName={tile.region}/quadkey={tile.quadkey}/part-{tile.part}-${MS_BUILDINGS_PART_ID}.c000.csv.gz`,
                entry: "{tile.region}_{tile.quadkey}.geojsonl.gz",
                each: "tile",
            }],
            approxBytes: GLOBAL_DATA_BYTES[MS_BUILDINGS_DATA],
        },
        plan: {
            format: "json",
            encoding: "utf-8",
            transform: { sql: MS_TRANSFORM },
            columns: [
                { source: "height", name: "height", type: "double precision" },
                { source: "confidence", name: "confidence", type: "double precision" },
            ],
            geometry: { type: "native", column: "geom", srid: 4326 },
            defaultTable: "ms_buildings",
            fileImportable: false,
        },
    },
    {
        id: "global.google.buildings",
        group: "global.google",
        title: { en_US: "Building footprints (Open Buildings)" },
        hint: {
            en_US: "Building footprints extracted from satellite imagery by machine learning. Africa, South and Southeast Asia, Latin America and the Caribbean only.",
        },
        publisher: { en_US: "Google" },
        version: "v3",
        licenseClass: "open",
        license: "CC BY 4.0 or ODbL 1.0 (at your choice)",
        // The chosen license (value of the license scope) is appended, e.g. "Google Open Buildings v3; CC BY 4.0"
        attribution: "Google Open Buildings v3",
        homepage: "https://sites.research.google/gr/open-buildings/",
        acquire: {
            hosts: ["storage.googleapis.com"],
            scopes: [googleScope, googleLicenseScope],
            files: [{
                url: "https://storage.googleapis.com/open-buildings-data/v3/polygons_s2_level_6_gzip_no_header/{tile}_buildings.csv.gz",
                entry: "{tile}_buildings.csv.gz",
                each: "tile",
            }],
            approxBytes: GLOBAL_DATA_BYTES[GOOGLE_BUILDINGS_DATA],
        },
        plan: {
            format: "csv",
            encoding: "utf-8",
            header_rows: 0,
            transform: { sql: GOOGLE_TRANSFORM },
            columns: [
                { source: "area_in_meters", name: "area_in_meters", type: "double precision" },
                { source: "confidence", name: "confidence", type: "double precision" },
                { source: "full_plus_code", name: "full_plus_code", type: "text" },
            ],
            geometry: { type: "native", column: "geom", srid: 4326 },
            defaultTable: "google_buildings",
            fileImportable: false,
        },
    },
]
