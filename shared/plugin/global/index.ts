// World-wide layers: source definitions usable across countries, held in core. Same shape as a region pack (RegionPack manifest);
// the registry (registry.ts) runs them through the same checks as built-in packs and then always enables them, regardless of region blocking.
// They are listed after region packs (when a country pack has the same thing, the country pack comes first). They are not shown in the region list (setup, GET /system/plugins).
// IDs are global.<...> (global cannot be used as a pack id).
import { PLUGIN_API_VERSION, type PluginModule, type ReferenceKindDef, type RegionPack } from "../types"
import { BUILDINGS_GROUPS, BUILDINGS_SCENARIOS } from "./buildings"
import { CODAB_GROUPS, CODAB_SCENARIOS } from "./codab"
import { GADM_GROUPS, GADM_SCENARIOS } from "./gadm"
import { GEOBOUNDARIES_GROUPS, GEOBOUNDARIES_SCENARIOS } from "./geoboundaries"
import { ISO3166_CODE_KEY } from "./iso3166"
import { NATURAL_EARTH_GROUPS, NATURAL_EARTH_SCENARIOS } from "./natural_earth"
import { WORLD_MESH } from "./world_mesh"
import { WORLDPOP_GROUPS, WORLDPOP_SCENARIOS } from "./worldpop"

/** Country boundaries (built from Natural Earth countries = global.ne.admin0; columns are those of the imported table) */
const COUNTRY_REFERENCE: ReferenceKindDef = {
    id: "global.country",
    label: { en_US: "Countries" },
    use: "boundary",
    columns: { code: "iso_a2", geometry: "geom" },
}

export const GLOBAL_PACK_ID = "global"

const pack: RegionPack = {
    // Country code -> country polygon (code_join). Guessed after region packs
    codeKeys: [ISO3166_CODE_KEY],
    // World grid square code. Guessed after region packs' grids (jp.mesh and others)
    grids: [WORLD_MESH],
    references: [COUNTRY_REFERENCE],
    scenarioGroups: [...NATURAL_EARTH_GROUPS, ...GEOBOUNDARIES_GROUPS, ...CODAB_GROUPS, ...GADM_GROUPS, ...WORLDPOP_GROUPS, ...BUILDINGS_GROUPS],
    scenarios: [...NATURAL_EARTH_SCENARIOS, ...GEOBOUNDARIES_SCENARIOS, ...CODAB_SCENARIOS, ...GADM_SCENARIOS, ...WORLDPOP_SCENARIOS, ...BUILDINGS_SCENARIOS],
}

export const GLOBAL_MODULE: PluginModule = {
    manifest: {
        id: GLOBAL_PACK_ID,
        apiVersion: PLUGIN_API_VERSION,
        version: "core",
        name: { en_US: "World" },
        license: "Apache-2.0",
    },
    pack,
}
