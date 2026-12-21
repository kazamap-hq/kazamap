import { useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, IconButton, Tooltip, Typography, useTheme } from "@mui/material"
import _ from "ansuko"
import { EDIT_GEOM_MAX_VERTICES } from "kazamap-shared/types/tables"
import {
    DrawDeleteButton, DrawJoinButton, DrawJoinOnSnapButton, DrawModeButton, DrawPickCycleButton, DrawRedoButton, DrawSeparator, DrawSnapButton, DrawSplitChoice,
    DrawSplitConfirmButton, DrawSplitPickButton, DrawSplitSelectionButton, DrawSubtractButton, DrawToolbar, DrawUndoButton, DrawUnionButton,
    SummarizeSelection, type DrawButtonRenderer, type DrawToolbarIcons,
} from "@kazamap/react-maplibre-draw"
// Look of the open triangle and popup column of a tool group (DrawToolGroup) and of the split choice (DrawSplitChoice)
import "@kazamap/react-maplibre-draw/style.css"
import { type GeomEditor, LINE_TYPES, POLYGON_TYPES, ToolsOf } from "./editor"

// Toolbar of the shape editing screen (geom_edit/index.tsx), built with MUI. State and keys are in geom_edit/editor.ts

const styles = {
    drawer: {
        display: "flex",
        flexDirection: "column",
        gap: "2px",
        padding: "4px 8px",
        flexShrink: 0,
        // Show the popup column of a tool group above the map below
        position: "relative",
        zIndex: 2,
    },
    status: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.5rem",
        minHeight: "24px",
    },
} satisfies StyleSet

// Icons follow MUI (the order, behavior and tooltip keys stay those of the library parts)
const TOOL_ICONS: Partial<DrawToolbarIcons> = {
    select: <Icon.DrawSelect fontSize="small" />,
    point: <Icon.GeomPoint fontSize="small" />,
    line: <Icon.DrawLine fontSize="small" />,
    polygon: <Icon.GeomPolygon fontSize="small" />,
    rectangle: <Icon.DrawRectangle fontSize="small" />,
    split: <Icon.SplitByLine fontSize="small" />,
    undo: <Icon.Undo fontSize="small" />,
    redo: <Icon.Redo fontSize="small" />,
    delete: <Icon.Delete fontSize="small" />,
    join: <Icon.JoinLines fontSize="small" />,
    union: <Icon.Union fontSize="small" />,
    subtract: <Icon.Subtract fontSize="small" />,
    splitSelection: <Icon.SplitBySelection fontSize="small" />,
    confirm: <Icon.Done fontSize="small" />,
    pickCycle: <Icon.PickCycle fontSize="small" />,
    splitPick: <Icon.SplitPick fontSize="small" />,
    snap: <Icon.Snap fontSize="small" />,
    joinOnSnap: <Icon.JoinOnSnap fontSize="small" />,
}

/** Draws a toolbar button with MUI's IconButton (the library's class is not added: it brings sizes and lines meant for MapLibre controls) */
const renderButton: DrawButtonRenderer = ({ props, icon, pressed, disabled }) => (
    <Tooltip title={props.title ?? ""} disableInteractive>
        <IconButton
            {..._.omit(props, ["title", "className", "color"])}
            size="small"
            sx={pressed
                ? { bgcolor: "primary.main", color: "primary.contrastText", "&:hover": { bgcolor: "primary.dark" } }
                : disabled ? { opacity: 0.38, cursor: "default", "&:hover": { bgcolor: "transparent" } } : undefined}
        >
            {icon}
        </IconButton>
    </Tooltip>
)

/**
 * Toolbar. The first row has the tools; the second has hints and information about the selection. Placed over the map.
 * It has no Save button (Apply returns to the grid, and saving is only the grid's Save button)
 */
export const GeomEditDrawer = ({ editor }: { editor: GeomEditor }) => {
    const { map: { edit: L } } = useTableLocale()
    const { draw, state, drawLocale } = editor
    const labels = drawLocale.labels
    const t = editor.column?.geom_type ?? ""
    const { palette, typography } = useTheme()
    const tools = ToolsOf(editor)
    const drawTools = tools.filter(m => m !== "split")
    const canSplit = tools.includes("split")
    const hasLines = LINE_TYPES.includes(t)
    const hasPolygons = POLYGON_TYPES.includes(t)
    // Operations on the selected shape (join, align, subtract, cut) rewrite the geometry, so they need UPDATE
    const ops = (hasLines || hasPolygons) && editor.privileges.update

    const hint = (() => {
        const r = editor.rejected
        if (r) { return { text: "draw" in r ? drawLocale.formatReject(r.draw) : L.refused[r.refusal].replace("{max}", EDIT_GEOM_MAX_VERTICES.toLocaleString()), error: true } }
        if (editor.loadError) { return { text: L.load_errors[editor.loadError], error: true } }
        if (!state) { return { text: "", error: false } }
        if (state.mode !== "select") { return { text: drawLocale.formatHint(state) ?? "", error: false } }
        if (editor.loading) { return { text: L.loading, error: false } }
        if (state.selection.length) { return { text: drawLocale.formatSelection(SummarizeSelection(state.selection)), error: false } }
        // A row without geometry gets its geometry by drawing (createId in editor.ts). Show nothing while the row is not loaded
        return { text: !editor.rowKey ? "" : editor.vertices === 0 ? L.hint_empty : L.hint_row, error: false }
    })()

    return (
        <Box
            style={styles.drawer}
            sx={{
                bgcolor: "background.paper", borderBottom: 1, borderColor: "divider",
                // Colors of the library's CSS (popup column, split choice) come from the theme
                "--rmd-bg": palette.background.paper, "--rmd-fg": palette.text.primary, "--rmd-muted": palette.text.secondary,
                "--rmd-border": palette.divider, "--rmd-hover": palette.action.hover, "--rmd-focus": palette.primary.main,
                "--rmd-shadow": palette.divider, "--rmd-font": `12px/1.4 ${typography.fontFamily}`,
                "& .rmd-toolbar.rmd-horizontal": { flexWrap: "wrap", alignItems: "center", gap: "2px", minHeight: "32px" },
                "& .rmd-separator": { width: "1px", alignSelf: "stretch", height: "auto", margin: "4px", border: 0, bgcolor: "divider" },
                "& .rmd-group + .rmd-group": { borderLeft: 0 },
                "& .rmd-flyout": { padding: "2px" },
                // The split choice goes in one line of the second-row hint (wrapping would shrink the map)
                "& .rmd-split-choice": { maxWidth: "none", flexWrap: "nowrap", padding: "0 4px", boxShadow: "none" },
            }}
            role="region"
            aria-label={L.toolbar}
        >
            <DrawToolbar draw={draw} state={state} labels={labels} orientation="horizontal" icons={TOOL_ICONS} renderButton={renderButton}>
                {/* The library's default button order (DefaultToolbarButtons) without the buttons that do not fit the column type and privileges (they are not shown) */}
                {/* All buttons are listed instead of using a group (DrawToolGroup): no text accompanies them, so icons at the same place must not swap */}
                {drawTools.map(m => <DrawModeButton key={m} tool={m} />)}
                <DrawSeparator />
                <DrawUndoButton />
                <DrawRedoButton />
                <DrawDeleteButton />
                {(ops || canSplit) && <DrawSeparator />}
                {ops && hasPolygons && <DrawUnionButton />}
                {ops && hasPolygons && <DrawSubtractButton />}
                {ops && hasLines && <DrawJoinButton />}
                {ops && <DrawSplitSelectionButton />}
                {canSplit && <DrawModeButton tool="split" />}
                <DrawSplitConfirmButton />
                <DrawPickCycleButton />
                <DrawSeparator />
                <DrawSnapButton />
                {ops && <DrawJoinOnSnapButton />}
                {canSplit && <DrawSplitPickButton />}
            </DrawToolbar>
            <Box style={styles.status}>
                <DrawSplitChoice draw={draw} state={state} messages={drawLocale.splitChoice} formatReject={drawLocale.formatReject} />
                <Typography variant="caption" aria-live="polite" sx={{ flex: 1, minWidth: 0, color: hint.error ? "error.main" : "text.secondary" }} noWrap title={hint.text}>
                    {hint.text}
                </Typography>
            </Box>
        </Box>
    )
}
