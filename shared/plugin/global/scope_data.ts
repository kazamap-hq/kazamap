// Data file lists of the scopes of world-wide layers (the contents of list.data): name -> list of values.
// Read only by the api (passed to the registry's UseScopeDataLoader; world-wide layers have no pack directory, so values come from here instead of files).
// Not bundled into the web UI, so shared/plugin/global/index.ts and the scenario definitions must not import this.
import type { ScenarioScopeValueDef } from "../types"
import { GOOGLE_BUILDINGS_DATA, MS_BUILDINGS_DATA } from "./buildings"
import { GoogleTileValues, MsTileValues } from "./buildings_values"
import { CodabDataFile } from "./codab"
import { CODAB_MAX_LEVEL_OF_DATA, CodabCountryValues } from "./codab_values"
import { GbDataFile } from "./geoboundaries"
import { GbCountryValues } from "./geoboundaries_values"

const LEVELS = [0, 1, 2, 3, 4]

export const GLOBAL_SCOPE_DATA: Readonly<Record<string, () => ScenarioScopeValueDef[]>> = {
    [MS_BUILDINGS_DATA]: MsTileValues,
    [GOOGLE_BUILDINGS_DATA]: GoogleTileValues,
    ...Object.fromEntries(LEVELS.map(level => [GbDataFile(level), () => GbCountryValues(level)])),
    ...Object.fromEntries(LEVELS.filter(level => level <= CODAB_MAX_LEVEL_OF_DATA).map(level => [CodabDataFile(level), () => CodabCountryValues(level)])),
}
