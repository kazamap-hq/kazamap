import _ from "ansuko"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { ResolveRegions, UseActiveRegions } from "kazamap-shared/plugin/registry"
import { AppConfig } from "kazamap-shared/types/setup"

// Active regions. The source of truth is regions in app.yaml, else KAZAMAP_DEFAULT_REGIONS from the compose file.
// Regions not included in the build are ignored with a warning (ResolveRegions).

/** Regions used when app.yaml has no regions (env KAZAMAP_DEFAULT_REGIONS, comma-separated). */
export const DefaultRegions = (): string[] => (process.env.KAZAMAP_DEFAULT_REGIONS ?? "").split(",").map(s => s.trim()).filter(Boolean)

/** Active regions (regions in app.yaml, else the default; regions not in the build are dropped with a warning). */
export const ActiveRegions = (config: AppConfig | null | undefined): string[] => ResolveRegions(config?.regions, DefaultRegions())

/** The last resolved active regions and the app.yaml they came from (GetConfig returns the same object until reloaded, so identity tells whether to resolve again). */
let appRegions: { config: AppConfig | false, regions: string[] } | null = null

/**
 * Restricts the plugin registry to the packs of the active regions in app.yaml. Call once at api startup.
 * Rewriting app.yaml (setup, PUT /setup) takes effect on the next lookup.
 */
export const UseAppRegions = () => UseActiveRegions(() => {
    const config = GetConfig<AppConfig>("app")
    if (appRegions?.config !== config) { appRegions = { config, regions: ActiveRegions(config || null) } }
    return appRegions.regions
})

/**
 * Adds the default regions (those in the build) to the app.yaml written by setup when it has no regions: setup always writes regions.
 * Returned as is when there is no app section (the check reports NOT_DEFINED).
 */
export const WithRegions = <T extends AppConfig | undefined>(app: T): T =>
    !_.isPlainObject(app) || Array.isArray(app!.regions) ? app : { ...app, regions: ResolveRegions(undefined, DefaultRegions()) }
