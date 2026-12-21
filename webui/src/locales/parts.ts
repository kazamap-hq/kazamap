import { GRID_LOCALE_EN, GRID_LOCALE_JA, type GridLocale } from "@kazamap/grid"
import { DRAW_LOCALE_EN, DRAW_LOCALE_JA, type DrawLocale } from "@kazamap/react-maplibre-draw"
import { enUS, jaJP, type Localization } from "@mui/material/locale"

// UI language → texts and text direction of the components (MUI, grid, draw).
// Component texts belong to the component libraries, so they are not in pack texts (webui/locales/<locale>/, strings only); the core picks them from this table.
// Table keys are a language ("ja") or language + region ("pt_BR"). Add a language here when a component supports it (missing languages use English)

/** Table of component texts */
type PartTable<T> = { en: T } & Partial<Record<string, T>>

/** Picks the entry for the UI language (ja_JP etc.) from the table: language + region → language only → English */
export const PickByLocale = <T,>(table: PartTable<T>, localeKey: string): T => {
    const [lang] = localeKey.split("_")
    return table[localeKey] ?? table[lang] ?? table.en
}

/** Default texts of MUI components (e.g. Autocomplete's "Clear"; merged into the theme in data/theme) */
const MUI_LOCALES: PartTable<Localization> = { en: enUS, ja: jaJP }
/** Grid (@kazamap/grid; components/grid.tsx) */
const GRID_LOCALES: PartTable<GridLocale> = { en: GRID_LOCALE_EN, ja: GRID_LOCALE_JA }
/** Shape editing (@kazamap/react-maplibre-draw; views/main/geom_edit) */
const DRAW_LOCALES: PartTable<DrawLocale> = { en: DRAW_LOCALE_EN, ja: DRAW_LOCALE_JA }

/** Right-to-left languages */
const RTL_LANGUAGES = ["ar", "dv", "fa", "he", "ps", "ur", "yi"]

export const MuiLocaleOf = (localeKey: string) => PickByLocale(MUI_LOCALES, localeKey)
export const GridLocaleOf = (localeKey: string) => PickByLocale(GRID_LOCALES, localeKey)
export const DrawLocaleOf = (localeKey: string) => PickByLocale(DRAW_LOCALES, localeKey)
export const IsRtlLocale = (localeKey: string) => RTL_LANGUAGES.includes(localeKey.split("_")[0])
