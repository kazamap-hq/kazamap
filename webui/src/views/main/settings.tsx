import { useColorMode } from "@_data/index"
import { COLOR_MODE_PREFERENCES, type ColorModePreference } from "@_manager/theme"
import { HINT_KINDS, HintsEnabled, SetHintsEnabled, useHintsVersion } from "@_src/manager/hints"
import { GLOBAL_REGION, MainRegionChoices, SetMainRegion, useMainRegion } from "@_src/manager/main_region"
import { START_VIEWS, SetStartView, type StartView, useStartView } from "@_src/manager/start_view"
import { MAP_CLICK_AREAS, type MapClickArea, SetMapClickArea, useMapClickArea } from "@_src/manager/map_click"
import { HelpLabel } from "@_src/components/help_tip"
import { useLocaleKey, useSetLocale, useSettingsLocale } from "@_src/locales/helper"
import { useSaveUserLocale } from "@_manager/user_locale"
import { LoadLocale, LocaleKeys, LocaleLabel, LocaleTag } from "@_src/locales/keys"
import * as Icon from "@_resources/icons"
import {
    FormControlLabel, FormLabel, MenuItem, Stack, Switch, TextField, ToggleButton, ToggleButtonGroup,
} from "@mui/material"
import { Localized } from "kazamap-shared/plugin/registry"
import { type ReactNode, useMemo } from "react"

// Personal display settings (the "Display" section of My account = my_page.tsx).
//   Theme, language, start view (data / map; manager/start_view.ts), hit area of feature clicks (manager/map_click.ts) and main region
//   (initial map view; shown only when two or more regions are active; manager/main_region.ts).
//   All are stored in this device's localStorage.
//   Each item has a "?" help tip (components/help_tip.tsx); the explanation text is not always shown.

const THEME_ICONS: Record<ColorModePreference, ReactNode> = {
    system: <Icon.ThemeSystem fontSize="small" />,
    light: <Icon.ThemeLight fontSize="small" />,
    dark: <Icon.ThemeDark fontSize="small" />,
}

/** The "Display" settings panel of My account. */
export const DisplaySettingsPanel = () => {
    const L = useSettingsLocale()
    const { preference, setPreference } = useColorMode()
    const localeKey = useLocaleKey()
    const setLocale = useSetLocale()
    // The chosen language is also saved to the api as the user's own language (used for e-mails and the language of "Copy of")
    const saveUserLocale = useSaveUserLocale()
    useHintsVersion()
    const mainRegion = useMainRegion()
    const startView = useStartView()
    const mapClickArea = useMapClickArea()
    const regions = useMemo(() => MainRegionChoices(), [])

    return (
        <Stack spacing={3}>
            <Stack spacing={1}>
                <FormLabel>{L.theme.label}</FormLabel>
                <ToggleButtonGroup
                    value={preference}
                    exclusive
                    fullWidth
                    size="small"
                    onChange={(_, next: ColorModePreference | null) => { if (next) { setPreference(next) } }}
                >
                    {COLOR_MODE_PREFERENCES.map(p => (
                        <ToggleButton key={p} value={p} sx={{ gap: 0.75, textTransform: "none" }}>
                            {THEME_ICONS[p]}{L.theme[p]}
                        </ToggleButton>
                    ))}
                </ToggleButtonGroup>
            </Stack>
            <TextField
                select
                size="small"
                label={L.language.label}
                value={localeKey}
                onChange={e => { setLocale(e.target.value); saveUserLocale(e.target.value) }}
                // Start loading the selectable languages when it opens, so choosing one switches without waiting
                slotProps={{ select: { onOpen: () => LocaleKeys().forEach(k => void LoadLocale(k)) } }}
            >
                {LocaleKeys().map(k => <MenuItem key={k} value={k} lang={LocaleTag(k)}>{LocaleLabel(k)}</MenuItem>)}
            </TextField>
            <Stack spacing={1}>
                <HelpLabel id="display.start_view">{L.start_view.label}</HelpLabel>
                <ToggleButtonGroup
                    value={startView}
                    exclusive
                    fullWidth
                    size="small"
                    onChange={(_, next: StartView | null) => { if (next) { SetStartView(next) } }}
                >
                    {START_VIEWS.map(v => (
                        <ToggleButton key={v} value={v} sx={{ textTransform: "none" }}>{L.start_view[v]}</ToggleButton>
                    ))}
                </ToggleButtonGroup>
            </Stack>
            <Stack spacing={1}>
                <HelpLabel id="display.map_click">{L.map_click.label}</HelpLabel>
                <ToggleButtonGroup
                    value={mapClickArea}
                    exclusive
                    fullWidth
                    size="small"
                    onChange={(_, next: MapClickArea | null) => { if (next) { SetMapClickArea(next) } }}
                >
                    {MAP_CLICK_AREAS.map(v => (
                        <ToggleButton key={v} value={v} sx={{ textTransform: "none" }}>{L.map_click[v]}</ToggleButton>
                    ))}
                </ToggleButtonGroup>
            </Stack>
            {regions.length >= 2 && (
                <Stack spacing={1}>
                    <HelpLabel id="display.main_region" labelId="display-main-region-label">{L.region.label}</HelpLabel>
                    <TextField
                        select
                        size="small"
                        slotProps={{ select: { labelId: "display-main-region-label", displayEmpty: true } }}
                        // If the chosen region is no longer active (the region was disabled), show the default instead
                        value={mainRegion === GLOBAL_REGION || regions.some(p => p.manifest.id === mainRegion) ? mainRegion : ""}
                        onChange={e => SetMainRegion(e.target.value || null)}
                    >
                        <MenuItem value="">{L.region.default}</MenuItem>
                        <MenuItem value={GLOBAL_REGION}>{L.region.global}</MenuItem>
                        {regions.map(p => <MenuItem key={p.manifest.id} value={p.manifest.id}>{Localized(p.manifest.name, localeKey)}</MenuItem>)}
                    </TextField>
                </Stack>
            )}
            <Stack spacing={0.5}>
                <HelpLabel id="display.hints">{L.hints.label}</HelpLabel>
                {HINT_KINDS.map(kind => (
                    <FormControlLabel
                        key={kind}
                        control={<Switch checked={HintsEnabled(kind)} onChange={e => SetHintsEnabled(kind, e.target.checked)} />}
                        label={L.hints[kind]}
                    />
                ))}
            </Stack>
        </Stack>
    )
}
