import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Typography } from "@mui/material"
import type { ResolvedBasemap } from "kazamap-shared/types/map"
import { ListSeparator } from "@_locales/punct"

// Marker for blank basemaps built from a master. Only stale ones are marked, where a basemap is chosen (the switcher above the map
// and the print dialog): a yellow icon and "Basemap built from the <year> master". The yellow dot on the switcher button is in index.tsx.

const styles = {
    option: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        minWidth: 0,
    },
} satisfies StyleSet

/** Whether the basemap is a stale blank basemap */
export const IsStaleBasemap = (b: ResolvedBasemap | null | undefined): boolean => !!b?.generated?.stale

/** Text for a stale blank basemap, or null when it is not stale: "built from the <year> master, out of date". L is useMainLocale().map */
export const StaleBasemapText = (b: ResolvedBasemap | null | undefined, L: ReturnType<typeof useMainLocale>["map"]): string | null => {
    if (!b?.generated?.stale) { return null }
    const year = b.generated.as_of?.slice(0, 4)
    return `${year ? L.basemap_generated.replace("{year}", year) : L.basemap_generated_no_year}${ListSeparator()}${L.basemap_stale}`
}

/** One row of a choice list: the name, plus a yellow icon and the text for a stale blank basemap */
export const BasemapOption = ({ label, basemap }: { label: string, basemap: ResolvedBasemap }) => {
    const { map: L } = useMainLocale()
    const text = StaleBasemapText(basemap, L)
    return (
        <Box style={styles.option}>
            <Box sx={{ minWidth: 0 }}>
                <Typography variant="body2">{label}</Typography>
                {text && <Typography variant="caption" color="warning.main" component="div" sx={{ whiteSpace: "normal" }}>{text}</Typography>}
            </Box>
            {text && <Icon.Warning fontSize="small" color="warning" />}
        </Box>
    )
}
