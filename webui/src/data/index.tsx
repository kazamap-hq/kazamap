import { createContext, useContext } from "react";
import type { AppDataActions } from "./app";
import type { ColorMode, ColorModePreference } from "@_manager/theme";

/** Context of the app-wide state (see AppDataProvider). */
export const AppDataContext = createContext<AppDataActions>(null!)

interface ThemeContextValue {
  mode: ColorMode                 // the mode actually in effect
  preference: ColorModePreference // the user's choice (system = follow the OS)
  setPreference: (next: ColorModePreference) => void
  toggleMode: () => void          // for DevThemeToggle (switches between fixed light / dark)
  rtlOverride: boolean | null  // null = follow the locale; otherwise a forced override for development
  toggleRtlOverride: () => void
}

/** Context of the color mode and RTL override (see ThemeProvider). */
export const ThemeContext = createContext<ThemeContextValue>(null!)
/** Returns the color mode, the user's preference and the RTL override. */
export const useColorMode = () => useContext(ThemeContext)
