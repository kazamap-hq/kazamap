import type { CSSProperties } from "react"

// Styles passed to the outer frame of the grid (@kazamap/grid). App-wide settings are in grid.tsx.

/** Outer frame of a grid that fills a panel or tab (the parent has the frame, so the grid's border and rounded corners are removed). */
export const GRID_FLUSH_STYLE: CSSProperties = { border: 0, borderRadius: 0 }

/**
 * Outer frame of a grid with few rows (in dialogs and settings screens): the height fits the contents (the grid default fills the parent's height).
 * Virtual scrolling is turned off for it (virtualized={false}).
 */
export const GRID_AUTO_HEIGHT_STYLE: CSSProperties = { height: "auto" }

/** Color of secondary text (summaries, row numbers, etc.). */
export const GRID_MUTED_COLOR: CSSProperties = { color: "var(--kz-grid-text-muted)" }

/**
 * Class for a grid that shows a vertical line (3px) at the left edge of the selected row. The color is passed with gridSelectedMarkStyle
 * (the CSS is in GlobalStyles of grid.tsx).
 */
export const GRID_MARK_SELECTED_CLASS = "kz-app-grid-mark-selected"

/** Color of the selected row mark. Pass the same color as the map's selected highlight (useMapColors().highlight.selected). */
export const gridSelectedMarkStyle = (color: string) => ({ "--kz-app-grid-selected-mark": color }) as CSSProperties

/** Classes for row states (pending edits in the data tab). Returned from getRowClassName (the CSS is in GlobalStyles of grid.tsx). */
export const GRID_ROW_CLASSES = {
    inserted: "kz-app-grid-row-inserted",
    deleted: "kz-app-grid-row-deleted",
    conflict: "kz-app-grid-row-conflict",
} as const
