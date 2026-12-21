import { CanAcquireRasterScenario, CanAcquireScenario } from "kazamap-shared/ingest/scenarios"
import { ExtensionPackInstalled, ScenarioGroups, Scenarios } from "kazamap-shared/plugin/registry"
import type { AcquireScenarioDef, RasterScenarioDef, ScenarioAcquireDef, ScenarioDef } from "kazamap-shared/plugin/types"

// Check of the list of open data (pack scenarios). It is also looked at from the data screen's banner, the card shown when empty and the tutorial,
// so it is kept light and apart from the screen part (reference.tsx, which has the map and more)

/** Scenarios that can be fetched automatically (those of tables and of rasters) */
export type AcquirableDef = AcquireScenarioDef | (RasterScenarioDef & { acquire: ScenarioAcquireDef })
export const AcquirableOf = (p: ScenarioDef): AcquirableDef | null => CanAcquireScenario(p) || CanAcquireRasterScenario(p) ? p : null

/** Scenarios to list on screen: those that can be fetched automatically and those with a guide for downloading by hand (those that are only column presets are not shown) */
export const ListedPackScenarios = (): ScenarioDef[] => {
        // Groups of an extension pack (ABR, etc.; ScenarioGroupDef.extension) only when the extension pack is enabled
    const hidden = ExtensionPackInstalled() ? new Set<string>() : new Set(ScenarioGroups().filter(g => g.extension).map(g => g.id))
    return Scenarios().filter(p => (!!AcquirableOf(p) || !!p.guide) && !hidden.has(p.group) && (!p.extension || ExtensionPackInstalled()))
}

/** Whether this build has open data scenarios (if not, the open data entry is not shown) */
export const HasPackScenarios = () => ListedPackScenarios().length > 0
