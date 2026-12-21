import { WithHelp } from "@_components/help_tip"
import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import { LocaleLabel } from "@_src/locales/keys"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Chip, Typography } from "@mui/material"
import { Localized, RegionPacks } from "kazamap-shared/plugin/registry"

// Countries or regions in setup: choose the regions to use (regions in app.yaml). Several can be chosen; the first one's recommendation gives the default language and map defaults
// (the caller re-sets them with ApplyRegions of map_config.ts). The choices are the region packs in this build (language and CRS packs are not chosen: they are active when present). Not shown when there is no pack

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    title: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
    },
    chips: {
        display: "flex",
        flexWrap: "wrap",
        gap: "0.5rem",
    },
} satisfies StyleSet

/** Card to choose the countries or regions of setup. onChange receives the new selection in order */
export const SetupRegionOptions = ({ value, defaultLocale, onChange }: {
    /** Selected countries or regions (in the order chosen; the first is the one for the default language) */
    value: readonly string[]
    /** Current default language (default_locale in app.yaml) */
    defaultLocale?: string
    onChange: (regions: string[]) => void
}) => {
    const { regions: L } = useSetupLocale()
    const locale = useLocaleKey()
    const packs = RegionPacks()
    if (!packs.length) { return null }

    const toggle = (id: string) => onChange(value.includes(id) ? value.filter(r => r !== id) : [...value, id])

    return (
        <Box style={styles.root}>
            <Box style={styles.title}>
                <Icon.Region fontSize="small" color="primary" />
                <WithHelp id="settings.regions" label={L.title} text={L.description}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.title}</Typography>
                </WithHelp>
            </Box>
            <Box style={styles.chips}>
                {packs.map(p => {
                    const index = value.indexOf(p.manifest.id)
                    const name = Localized(p.manifest.name, locale)
                    return (
                        <Chip
                            key={p.manifest.id}
                            color={index >= 0 ? "primary" : "default"}
                            variant={index >= 0 ? "filled" : "outlined"}
                            label={index === 0 && value.length > 1 ? L.first.replace("{name}", name) : name}
                            onClick={() => toggle(p.manifest.id)}
                        />
                    )
                })}
            </Box>
            <Typography variant="caption" color="text.secondary">
                {!value.length ? L.none
                    : defaultLocale ? L.default_locale.replace("{locale}", LocaleLabel(defaultLocale)) : null}
            </Typography>
        </Box>
    )
}
