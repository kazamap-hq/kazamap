import { useCallback, useMemo, useState, type PropsWithChildren } from 'react'
import { ThemeProvider as MuiThemeProvider, useMediaQuery } from '@mui/material'
import { createAppTheme, type ColorMode, type ColorModePreference, COLOR_MODE_PREFERENCES } from '@_src/manager/theme'
import { ThemeContext } from '..'
import { useLocaleKey } from "@_locales/helper"
import { IsRtlLocale, MuiLocaleOf } from "@_locales/parts"

const STORAGE_KEY = "color_mode"

/** The theme the user chose (a personal setting kept in localStorage, like the language). Falls back to following the OS. */
const savedPreference = (): ColorModePreference => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    return COLOR_MODE_PREFERENCES.includes(saved as ColorModePreference) ? saved as ColorModePreference : 'system'
  } catch {
    return 'system'
  }
}

/** Provides the MUI theme and ThemeContext, following the user's color mode choice and the language direction. */
export const ThemeProvider = ({ children }: PropsWithChildren) => {
  // Text direction and the MUI component strings are chosen from the screen language via the core table (locales/parts.ts)
  const localeKey = useLocaleKey()
  const rtl = IsRtlLocale(localeKey)
  const mui = MuiLocaleOf(localeKey)
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)')
  const systemMode: ColorMode = prefersDark ? 'dark' : 'light'

  const [preference, setPreferenceState] = useState<ColorModePreference>(savedPreference)
  const mode: ColorMode = preference === 'system' ? systemMode : preference

  const setPreference = useCallback((next: ColorModePreference) => {
    try {
      // Following the OS means removing the entry (same as "not chosen" for the language)
      if (next === 'system') { localStorage.removeItem(STORAGE_KEY) } else { localStorage.setItem(STORAGE_KEY, next) }
    } catch { /* Apply it for now even if saving fails */ }
    setPreferenceState(next)
  }, [])

  // null = follow the language direction (IsRtlLocale)
  const [rtlOverride, setRtlOverride] = useState<boolean | null>(null)
  const effectiveRtl = rtlOverride ?? rtl

  const toggleMode = useCallback(() => {
    setPreference(mode === 'light' ? 'dark' : 'light')
  }, [mode, setPreference])

  const toggleRtlOverride = useCallback(() => {
    setRtlOverride(prev => {
      // Cycle: null (follow locale) -> forced to the flipped value -> null (follow locale)
      const current = prev ?? rtl
      const next = !current
      return next === rtl ? null : next
    })
  }, [rtl])

  // Default component strings (e.g. Autocomplete's clear text) also follow the language
  const theme = useMemo(() => createAppTheme(mode, effectiveRtl, mui), [mode, effectiveRtl, mui])
  const ctx = useMemo(
    () => ({ mode, preference, setPreference, toggleMode, rtlOverride, toggleRtlOverride }),
    [mode, preference, setPreference, toggleMode, rtlOverride, toggleRtlOverride],
  )

  return (
    <ThemeContext value={ctx}>
      <MuiThemeProvider theme={theme}>
        {children}
      </MuiThemeProvider>
    </ThemeContext>
  )
}
