import { createContext, use } from "react"
import type { LOCALES } from "./types"
import { CORE_LOCALE } from "./core_locale"


export const LocaleContext = createContext<LOCALES>(null!)
export const LocaleKeyContext = createContext<string>(CORE_LOCALE)
export const SetLocaleContext = createContext<(key: string) => void>(null!)

export const useLocale = () => use(LocaleContext)
export const useLocaleKey = () => use(LocaleKeyContext)
export const useSetLocale = () => use(SetLocaleContext)

// Per split file (under en_US/)
export const useMainLocale = () => useLocale().views.main
export const useImportLocale = () => useLocale().views.main.import
export const useTableLocale = () => useLocale().views.main.table
export const useUsersLocale = () => useLocale().views.main.users
export const useApiKeysLocale = () => useLocale().views.main.api_keys
export const useSettingsLocale = () => useLocale().views.main.settings
export const useMyPageLocale = () => useLocale().views.main.my_page
export const useTutorialLocale = () => useLocale().views.main.tutorial
export const useRoleLocale = () => useLocale().views.main.role
export const useAiChatLocale = () => useLocale().views.main.ai_chat
export const useAiDraftLocale = () => useLocale().views.main.ai_draft
export const useStyleEditorLocale = () => useLocale().views.main.style_editor
export const useStyleExportLocale = () => useLocale().views.main.style_export
export const useDataExportLocale = () => useLocale().views.main.data_export
export const useShareLocale = () => useLocale().views.main.share
export const useMapPrintLocale = () => useLocale().views.main.map_print
export const useRasterLocale = () => useLocale().views.main.raster
export const useLoginLocale = () => useLocale().views.login
export const useDbVersionLocale = () => useLocale().views.dbVersion
export const useSetupLocale = () => useLocale().views.setup
export const useDialogLocale = () => useLocale().dialog
export const useGuideLocale = () => useLocale().guide
export const useHelpLocale = () => useLocale().help
export const useBuildLocale = () => useLocale().build
export const useSearchLocale = () => useLocale().search

/**
 * Puts values into {name} in a text (numbers via toLocaleString). {name|singular|plural} becomes the singular word when the value is 1, else the plural (avoids "1 rows" in en; ja texts do not use it).
 * The value may also be a number as text ("1", "1,234")
 */
export const FormatText = (text: string, values: Record<string, number | string>) =>
    text.replace(/\{(\w+)(?:\|([^|{}]*)\|([^|{}]*))?\}/g, (all, key: string, one?: string, other?: string) => {
        const v = values[key]
        if (v === undefined) { return all }
        if (one !== undefined) { return Number(String(v).replaceAll(",", "")) === 1 ? one : other ?? "" }
        return typeof v === "number" ? v.toLocaleString() : v
    })
