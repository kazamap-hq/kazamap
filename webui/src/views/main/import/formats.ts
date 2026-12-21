// Properties per format (split from preview.ts: independent of DuckDB, so golden tests can read the checks of multi_plan.ts and plan.ts)

import type { ImportTableFormat } from "kazamap-shared/types/import"

/** Formats where the encoding matters (the set may grow or shrink, so test with includes) */
export const ENCODING_FORMATS: ImportTableFormat[] = ["csv", "tsv", "shapefile"]
/**
  * Formats whose encoding the server detects per input when it is omitted (Shapefile: .cpg -> LDID of .dbf -> contents; transcodeShapefile in source.ts).
  * In a Plan that merges inputs, the encoding is written only when the user chose it (when written, it wins over the .cpg of every input)
 */
export const INPUT_DETECTED_ENCODING_FORMATS: ImportTableFormat[] = ["shapefile"]
/** Formats where an entry inside a zip is chosen (.shp of Shapefile, .kml of KMZ, .gdb of FileGDB, .geojson / .json of a GeoJSON zip, .csv / .tsv / .txt of a text-table zip) */
export const ENTRY_FORMATS: ImportTableFormat[] = ["shapefile", "kmz", "filegdb", "geojson", "csv", "tsv"]
