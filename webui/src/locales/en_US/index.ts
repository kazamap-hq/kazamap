import MAPLIBRE_EN_US from "./maplibre"
import COMMON_EN_US from "./common"
import MAIN_EN_US from "./views/main"
import LOGIN_EN_US from "./views/login"
import DB_VERSION_EN_US from "./views/db_version"
import SETUP_EN_US from "./views/setup"
import HELP_EN_US from "./help"

/**
 * UI texts (core English). This is the source of the text shape (LOCALES in types.ts, UiTexts in plugin-api); other languages come from packs,
 * which put part of the same shape in webui/locales/<locale>/ to overlay on this (missing keys stay English).
 * Holds strings (and arrays of strings) only (the pack check plugin-api/check.ts limits the pack side to the same shape).
 * Per-language component texts (MUI, grid, draw) and direction (rtl) are not texts here; locales/parts.ts picks them from its table
 */
const LOCALE_EN_US = {
    /** Texts of the maplibre controls (views/main/map_view.tsx) */
    maplibre: MAPLIBRE_EN_US,
    /** The "?" of settings items (components/help_tip.tsx) */
    help: HELP_EN_US,
    views: {
        main: MAIN_EN_US,
        login: LOGIN_EN_US,
        dbVersion: DB_VERSION_EN_US,
        setup: SETUP_EN_US,
    },
    ...COMMON_EN_US,
}

export default LOCALE_EN_US
