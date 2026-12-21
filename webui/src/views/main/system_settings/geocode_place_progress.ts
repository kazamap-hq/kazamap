import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import { ScenarioOf } from "kazamap-shared/plugin/registry"
import type { GeneratedBuildProgress } from "kazamap-shared/types/generated_basemap"
import type { GeocodePlaceBuild } from "kazamap-shared/types/geocode_place"
import { stepText } from "./generated_basemap_progress"

// Step text while building the search box's town blocks and block numbers. Used by the settings box and the header jobs.
// Fetch and load progress has the same shape as blank basemap source boundaries, so their step words (downloading, reading, writing) are reused.

/** Builds the step text ("Waiting in queue" when only queued, "Preparing" until progress arrives) */
export const useGeocodePlaceStageText = () => {
    const { settings: { generated_basemaps: LG, geocode_places: L } } = useSetupLocale()
    const locale = useLocaleKey()
    return (status: GeocodePlaceBuild["status"], progress: GeneratedBuildProgress | null): string => {
        if (status === "queued") { return L.queued }
        if (!progress?.scenario) { return L.stage_start }
        const title = ScenarioOf(progress.scenario)?.title as Record<string, string> | undefined
        return L.stage
            .replace("{index}", String(progress.index ?? 1)).replace("{total}", String(progress.total ?? 1))
            .replace("{scenario}", title?.[locale] ?? title?.en_US ?? Object.values(title ?? {})[0] ?? progress.scenario)
            .replace("{step}", stepText(LG, locale, progress))
    }
}
