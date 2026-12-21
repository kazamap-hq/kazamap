// Generates shared/plugin/global/summary.ts, a summary of the data file lists of world-wide layers. Scenario definitions (bundled into the web UI) do not
// import the lists (scope_data.ts) themselves, so total sizes, versions and so on come from this summary. Run it after regenerating *_data.ts.
// The golden test (global_scenarios) checks that the summary matches the lists.
//
//   cd api && npx tsx ../shared/plugin/global/tools/summary.mts

import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MS_BUILDINGS_PART_ID, MS_BUILDINGS_RELEASE } from "../buildings_data"
import { CODAB_MAX_LEVEL_OF_DATA, CODAB_VERSION_OF_DATA } from "../codab_values"
import { GLOBAL_SCOPE_DATA } from "../scope_data"

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "summary.ts")

const bytes = Object.fromEntries(Object.entries(GLOBAL_SCOPE_DATA).map(([file, values]) => [file, values().reduce((sum, v) => sum + (v.approxBytes ?? 0), 0)]))
const out = `// Summary of the data file lists of world-wide layers (scope_data.ts). Generated (do not edit by hand).
// Built by shared/plugin/global/tools/summary.mts (run it after regenerating *_data.ts).

/** Total size per data file list (bytes; the scenario's acquire.approxBytes) */
export const GLOBAL_DATA_BYTES: Readonly<Record<string, number>> = ${JSON.stringify(bytes, null, 4)}

/** Microsoft building footprint release (date in the URL) and the UUID in file names (one per release) */
export const MS_BUILDINGS_RELEASE = ${JSON.stringify(MS_BUILDINGS_RELEASE)}
export const MS_BUILDINGS_PART_ID = ${JSON.stringify(MS_BUILDINGS_PART_ID)}

/** Lowest COD-AB level and version (the newest update date) */
export const CODAB_MAX_LEVEL = ${CODAB_MAX_LEVEL_OF_DATA}
export const CODAB_VERSION = ${JSON.stringify(CODAB_VERSION_OF_DATA)}
`
writeFileSync(OUT, out)
console.log(`wrote ${OUT}`)
