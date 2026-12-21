// Manual-download guide for GADM (world-wide administrative divisions), a world-wide layer. It is not fetched automatically.
//
// Source (https://gadm.org/license.html): free only for academic and other non-commercial use. Redistribution without permission and commercial use are not allowed
// (figures in papers are fine; only Austria is CC BY-SA 2.0). Serving tiles or an API from kazamap may count as redistribution, so the guide says so.
// Downloads are per country (https://geodata.ucdavis.edu/gadm/gadm4.1/shp/gadm41_<ISO3>_shp.zip; all levels in one zip, 27 MB for Kenya).
// Reading the downloaded file is left to the existing detection (Shapefile zip, GeoJSON); this file holds only the steps and the license (no Plan defaults).

import type { ScenarioDef, ScenarioGroupDef } from "../types"

export const GADM_GROUPS: ScenarioGroupDef[] = [
    { id: "global.gadm", label: { en_US: "GADM" } },
]

export const GADM_SCENARIOS: ScenarioDef[] = [{
    id: "global.gadm.boundaries",
    group: "global.gadm",
    title: { en_US: "Administrative areas (per country, all levels)" },
    hint: {
        en_US: "Administrative areas (country to level 5) of every country. Non-commercial use only: use geoBoundaries or COD-AB otherwise.",
    },
    publisher: { en_US: "GADM" },
    version: "4.1",
    licenseClass: "noncommercial",
    license: "GADM license: free for academic and other non-commercial use; redistribution or commercial use is not allowed without prior permission (Austria: CC BY-SA 2.0)",
    attribution: "GADM (https://gadm.org)",
    homepage: "https://gadm.org/",
    boundaryPolicy: {
        en_US: "GADM's own lines (a single line per border; disputed areas as GADM decides)",
    },
    guide: {
        url: "https://gadm.org/download_country.html",
        steps: [
            { en_US: "Open https://gadm.org/download_country.html and choose a country" },
            { en_US: "Click \"Shapefile\" to download the zip (it has all levels)" },
            { en_US: "Pass the zip to kazamap as is and choose the level to import (gadm41_<country>_1.shp, …)" },
        ],
        file: { en_US: "gadm41_<alpha-3>_shp.zip (pass it without extracting)" },
        notes: [
            {
                en_US: "Non-commercial use only, and no redistribution without permission. Serving it outside your organization through kazamap's tiles or API may count as redistribution.",
            },
        ],
    },
}]
