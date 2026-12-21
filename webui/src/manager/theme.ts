import { createTheme, type PaletteOptions } from '@mui/material/styles'
import type { Localization } from '@mui/material/locale'
import { createElement } from 'react'
import * as Icon from '@_resources/icons'
import { UiFontFamilies } from '@_manager/ui_fonts'

export type ColorMode = 'light' | 'dark'

// M3 Surface Container (surface hierarchy) and container colors. Boundaries are made by differences in brightness, not lines.
// From sx, use them as `bgcolor: "surface.high"` or `bgcolor: "primary.container"`.
declare module '@mui/material/styles' {
  interface SurfaceTones {
    lowest: string
    low: string
    container: string
    high: string
    highest: string
  }
  interface Palette {
    surface: SurfaceTones
  }
  interface PaletteOptions {
    surface?: SurfaceTones
  }
  interface PaletteColor {
    container?: string
    onContainer?: string
  }
  interface SimplePaletteColorOptions {
    container?: string
    onContainer?: string
  }
}

/** Theme choices of the personal setting. system follows the OS prefers-color-scheme. */
export const COLOR_MODE_PREFERENCES = ['system', 'light', 'dark'] as const
export type ColorModePreference = typeof COLOR_MODE_PREFERENCES[number]

// Values follow the design mock (an M3 tonal palette generated from a blue seed).
// Surfaces and text are neutrals with a slight blue tint. Blue (primary) is limited to "can be pressed / chosen" such as buttons and selection.
const paletteMap: Record<ColorMode, PaletteOptions> = {
  light: {
    mode: 'light',
    primary: {
      main: '#1d58d8',
      contrastText: '#ffffff',
      // Strongly chosen things (the recommended badge)
      container: '#dbe4ff',
      onContainer: '#00174c',
    },
    // main is the color of query layers on the map (map_utils.ts), so it is not the M3 secondary (grey blue). Only container uses the M3 value.
    secondary: {
      main: '#0891b2',
      // The current location (the indicator on the left rail). A calmer surface than primary.
      container: '#dce2f9',
      onContainer: '#141b2c',
    },
    error:   { main: '#dc2626' },
    // container is for the preview label at the top left of the map (mock colors #fff8e1 / #6d4c00)
    warning: { main: '#d97706', container: '#fff8e1', onContainer: '#6d4c00' },
    info:    { main: '#0284c7' },
    success: { main: '#16a34a' },
    // The screen background (header, rail) is default; surfaces placed on it (panels, map, cards) are paper
    background: {
      default: '#f3f3f8',
      paper:   '#ffffff',
    },
    surface: {
      lowest:    '#ffffff',
      low:       '#f3f3f8',
      container: '#ededf3',
      high:      '#e7e8ed',
      highest:   '#e1e2e7',
    },
    text: {
      primary:   '#191c20',
      secondary: '#44474f',
      disabled:  '#8e9099',
    },
    divider: '#dfe1e9',
  },
  // Only divider is lighter than the mock's outline-variant (light #c4c6cf / dark #44474f), because separators inside surfaces would look too heavy.
  dark: {
    mode: 'dark',
    primary: {
      main: '#b3c5ff',
      contrastText: '#00297b',
      container: '#003da8',
      onContainer: '#dbe4ff',
    },
    secondary: {
      main: '#22d3ee',
      container: '#3f4759',
      onContainer: '#dce2f9',
    },
    error:   { main: '#f87171' },
    warning: { main: '#fbbf24', container: '#4a3800', onContainer: '#ffe08a' },
    info:    { main: '#38bdf8' },
    success: { main: '#4ade80' },
    background: {
      default: '#111318',
      paper:   '#1d2024',
    },
    surface: {
      lowest:    '#0c0e13',
      low:       '#191c20',
      container: '#1d2024',
      high:      '#272a2f',
      highest:   '#32353a',
    },
    text: {
      primary:   '#e2e2e8',
      secondary: '#c4c6cf',
      disabled:  '#6b6e75',
    },
    divider: '#3a3d44',
  },
}

/** Keeps autofilled fields looking like the theme (removes the box-shadow fill; the browser background color is effectively kept by a very long transition). */
const autofillKeepsTheme = (text: string) => ({
  '&:-webkit-autofill, &:-webkit-autofill:hover, &:-webkit-autofill:focus': {
    WebkitBoxShadow: 'none',
    WebkitTextFillColor: text,
    caretColor: text,
    transition: 'background-color 600000s 0s, color 600000s 0s',
  },
})

/** Creates the MUI theme for a color mode and text direction. localization holds the default strings of MUI components (e.g. Autocomplete's clear text; mui in locales). */
export const createAppTheme = (mode: ColorMode, rtl: boolean, localization: Localization = {}) =>
  createTheme({
    direction: rtl ? 'rtl' : 'ltr',
    palette: paletteMap[mode],
    typography: {
      // Latin uses Outfit (bundled; loaded in main.tsx); other scripts use the language pack fonts (ja_jp: M PLUS Rounded 1c; manager/ui_fonts.ts)
      fontFamily: ['"Outfit Variable"', ...UiFontFamilies(), 'system-ui', 'sans-serif'].join(', '),
    },
    shape: {
      // M3: medium=12dp, large=16dp, extra-large=28dp
      borderRadius: 12,
    },
    components: {
      MuiButton: {
        styleOverrides: {
          root: {
            borderRadius: 999,       // M3: stadium shape for buttons
            textTransform: 'none',
            fontWeight: 600,
            letterSpacing: '0.01em',
          },
          sizeLarge: {
            paddingTop: '14px',
            paddingBottom: '14px',
            fontSize: '1rem',
          },
        },
      },
      MuiCard: {
        styleOverrides: {
          root: {
            borderRadius: 16,        // M3: large
            boxShadow: 'none',
            backgroundImage: 'none',
          },
        },
      },
      MuiCardContent: {
        styleOverrides: {
          root: {
            '&:last-child': { paddingBottom: 20 },
          },
        },
      },
      MuiAlert: {
        // Make the icons inside components match the Material Symbols Rounded outline style
        defaultProps: {
          iconMapping: {
            success: createElement(Icon.Success, { fontSize: 'inherit' }),
            info: createElement(Icon.Info, { fontSize: 'inherit' }),
            warning: createElement(Icon.Warning, { fontSize: 'inherit' }),
            error: createElement(Icon.Error, { fontSize: 'inherit' }),
          },
        },
        styleOverrides: {
          root: { borderRadius: 12 },
        },
      },
      MuiSelect: {
        defaultProps: { IconComponent: Icon.DropdownMenu },
      },
      MuiAutocomplete: {
        defaultProps: {
          popupIcon: createElement(Icon.DropdownMenu),
          clearIcon: createElement(Icon.Close, { fontSize: 'small' }),
        },
      },
      MuiCheckbox: {
        defaultProps: {
          icon: createElement(Icon.CheckboxEmpty),
          checkedIcon: createElement(Icon.CheckboxChecked),
          indeterminateIcon: createElement(Icon.CheckboxIndeterminate),
        },
      },
      MuiRadio: {
        defaultProps: {
          icon: createElement(Icon.RadioEmpty),
          checkedIcon: createElement(Icon.RadioChecked),
        },
      },
      // Do not let browser or password manager autofill (:-webkit-autofill) paint the field. MUI paints it #266798 blue with white text in dark mode,
      // and Chrome paints it light blue in light mode, which clashes with the palette. The background repaint is delayed so it stays as is, and the text uses the theme color.
      MuiInputBase: {
        styleOverrides: {
          input: ({ theme }) => autofillKeepsTheme(theme.palette.text.primary),
        },
      },
      MuiOutlinedInput: {
        styleOverrides: {
          input: ({ theme }) => autofillKeepsTheme(theme.palette.text.primary),
        },
      },
      MuiTextField: {
        defaultProps: { variant: 'outlined' },
        styleOverrides: {
          root: {
            '& .MuiOutlinedInput-root': {
              borderRadius: 10,
            },
          },
        },
      },
      // M3 Segmented Button: pill-shaped outside, and the selected segment uses the secondary container.
      // Inner corners are set to 0 by the defaults of firstButton and lastButton of ToggleButtonGroup.
      MuiToggleButtonGroup: {
        styleOverrides: {
          root: { borderRadius: 999 },
        },
      },
      MuiToggleButton: {
        styleOverrides: {
          root: ({ theme }) => ({
            borderRadius: 999,
            textTransform: 'none',
            '&.Mui-selected, &.Mui-selected:hover': {
              backgroundColor: theme.palette.secondary.container,
              color: theme.palette.secondary.onContainer,
            },
          }),
        },
      },
      MuiChip: {
        defaultProps: { deleteIcon: createElement(Icon.ChipDelete) },
        styleOverrides: {
          root: { borderRadius: 8 },
        },
      },
    },
  }, localization)
