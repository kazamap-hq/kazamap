import { useLocaleKey } from "@_locales/helper"
import { GridLocaleOf } from "@_locales/parts"
import { GridLocaleProvider } from "@kazamap/grid"
import "@kazamap/grid/styles.css"
import { GlobalStyles } from "@mui/material"
import { alpha, type Theme } from "@mui/material/styles"
import type { PropsWithChildren } from "react"
import { GRID_MARK_SELECTED_CLASS, GRID_ROW_CLASSES } from "./grid_styles"

// Settings that fit the grid (@kazamap/grid) to the app. Wrapped once at the root of App.tsx (the outer frame style is in grid_styles.ts).
// - CSS is not read from JS, so it is imported once here.
// - Texts follow the language of the screen (the main language table, locales/parts.ts).
// - Colors come from the MUI theme (manager/theme.ts) as grid CSS variables. They are written on :root instead of per-grid theme,
//   so that popovers rendered on body (such as heading menus) get the same colors.

const gridVars = (theme: Theme) => ({
    ":root": {
        "--kz-grid-color-scheme": theme.palette.mode,
        "--kz-grid-bg": theme.palette.background.paper,
        "--kz-grid-header-bg": theme.palette.surface.low,
        "--kz-grid-header-text": theme.palette.text.secondary,
        "--kz-grid-text": theme.palette.text.primary,
        "--kz-grid-text-muted": theme.palette.text.secondary,
        "--kz-grid-border": theme.palette.divider,
        "--kz-grid-row-border": alpha(theme.palette.divider, 0.6),
        "--kz-grid-row-hover": theme.palette.action.hover,
        "--kz-grid-row-selected": alpha(theme.palette.primary.main, 0.12),
        "--kz-grid-accent": theme.palette.primary.main,
        "--kz-grid-font-size": "0.8125rem",
    },
    // Mark of the selected row: a vertical line at the left edge (first cell) of the row
    [`.${GRID_MARK_SELECTED_CLASS} .kz-grid-row-selected > td:first-of-type::before`]: {
        content: '""',
        position: "absolute",
        insetBlock: 0,
        insetInlineStart: 0,
        width: "3px",
        background: "var(--kz-app-grid-selected-mark)",
    },
    // Text of a group heading (column group): the grid default centers it in the group width, which is off-screen for groups with many columns (such as 20 age columns).
    // Align it to the left and let it follow horizontal scrolling while the group is visible (left is the width of the row number column;
    // overflow: hidden on th would make th the sticky reference, so it is changed to clip).
    ".kz-grid-th.kz-grid-th-group": { overflow: "clip" },
    ".kz-grid-th-group .kz-grid-th-content": { justifyContent: "flex-start" },
    ".kz-grid-th-group .kz-grid-th-label": { position: "sticky", insetInlineStart: "72px" },
    // Row states (pending insert / delete / conflict). Override --kz-grid-row-tint instead of the background, so that cells of pinned columns get it too
    [`.kz-grid-row.${GRID_ROW_CLASSES.inserted}`]: { "--kz-grid-row-tint": alpha(theme.palette.success.main, 0.1) },
    [`.kz-grid-row.${GRID_ROW_CLASSES.deleted}`]: { "--kz-grid-row-tint": alpha(theme.palette.error.main, 0.1), textDecoration: "line-through" },
    [`.kz-grid-row.${GRID_ROW_CLASSES.conflict}`]: { "--kz-grid-row-tint": alpha(theme.palette.warning.main, 0.1) },
})

export const GridProvider = ({ children }: PropsWithChildren) => {
    const key = useLocaleKey()
    return (
        <GridLocaleProvider locale={GridLocaleOf(key)}>
            <GlobalStyles styles={gridVars} />
            {children}
        </GridLocaleProvider>
    )
}
