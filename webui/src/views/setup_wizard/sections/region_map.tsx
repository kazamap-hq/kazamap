import { WithHelp } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, ToggleButton, ToggleButtonGroup, Typography } from "@mui/material"
import type { MapConfig } from "kazamap-shared/types/map"
import { MAP_RASTER_URLS, type MapRasterUrl } from "kazamap-shared/types/setup"
import { SetupMapOptions } from "../map"
import { ApplyRegions } from "../map_config"
import { SetupRegionOptions } from "../regions"
import type { SectionFormProps } from "./types"

// Form of countries or regions and map (region_map). Saved to regions, default_locale, map and map_raster_url of app.yaml (REGION_MAP_KEYS in map_config.ts).
// Countries or regions use the same SetupRegionOptions as the recommended card, and the map uses the same SetupMapOptions.
// Only the settings screen (mode: settings) also shows the URL of the map's image tiles (map_raster_url)

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "1.25rem",
    },
    group: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
} satisfies StyleSet

const RegionMapForm = ({ mode, value, onChange, onReplace }: SectionFormProps) => {

    const { customize: { region_map: L }, settings: { forms: LS } } = useSetupLocale()
    const settings = mode === "settings"
    const regions = (value.regions ?? []) as string[]

    return (
        <Box style={styles.root}>
            <SetupRegionOptions
                value={regions}
                defaultLocale={value.default_locale as string | undefined}
                // When the countries or regions are chosen again, the default language and map are re-set from their recommendations (onChange only overlays and cannot remove default_locale, so it replaces)
                onChange={next => onReplace(ApplyRegions(value, next))}
            />

            <Box style={styles.group}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.map_title}</Typography>
                <SetupMapOptions value={(value.map ?? {}) as MapConfig} regions={regions} onChange={map => onChange({ map })} />
            </Box>

            {settings && (
                <Box style={styles.group}>
                    <WithHelp id="settings.map_raster_url" label={LS.map_raster_url.title} text={LS.map_raster_url.description}>
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{LS.map_raster_url.title}</Typography>
                    </WithHelp>
                    {/* Omitted means random */}
                    <ToggleButtonGroup
                        size="small"
                        exclusive
                        value={value.map_raster_url === "map_uid" ? "map_uid" : "random"}
                        onChange={(_e, v: MapRasterUrl | null) => { if (v) { onChange({ map_raster_url: v }) } }}
                    >
                        {MAP_RASTER_URLS.map(u => <ToggleButton key={u} value={u}>{LS.map_raster_url.options[u]}</ToggleButton>)}
                    </ToggleButtonGroup>
                    <Typography variant="caption" color="text.secondary">{LS.map_raster_url.hint}</Typography>
                </Box>
            )}
        </Box>
    )
}

export default RegionMapForm
