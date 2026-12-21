import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, LinearProgress, Typography } from "@mui/material"
import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { Separator } from "react-resizable-panels"
import { QueryGrid } from "../query/grid"
import { FormatBytes } from "../common/format_bytes"
import { type ImportPreview, PREVIEW_GRID_ROWS } from "./preview"
import type { ImportState } from "./use_import_state"

// Table that checks the contents on the import screen (below the right pane) and the dividers between panes.
// The map and SRID candidates are in the map dialog (map_dialog.tsx)

const styles = {
    grid: {
        height: "100%",
        display: "flex",
        flexDirection: "column",
    },
    gridHeader: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "0.5rem",
        padding: "0.25rem 0.75rem",
        minHeight: "32px",
    },
} satisfies StyleSet

const separatorSx = (orientation: "horizontal" | "vertical") => ({
    flexShrink: 0,
    ...(orientation === "horizontal" ? { width: "4px" } : { height: "4px" }),
    bgcolor: "divider",
    transition: "background-color .15s",
    "&[data-separator=hover], &[data-separator=active], &[data-separator=focus]": { bgcolor: "primary.main" },
})

/** Divider between the left and right panes and between the upper and lower panes (drag to resize) */
export const PaneSeparator = ({ orientation }: { orientation: "horizontal" | "vertical" }) => <Box component={Separator} sx={separatorSx(orientation)} />

/** Current stage of the preview (null if none) and the current time for the elapsed time (advanced every second while there is a stage) */
const usePreviewStage = (preview: ImportPreview) => {
    const stage = useSyncExternalStore(useCallback(l => preview.subscribeStage(l), [preview]), () => preview.stage)
    const [now, setNow] = useState(0)
    useEffect(() => {
        if (!stage) { return }
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
    }, [stage])
    return { stage, seconds: stage ? Math.max(0, Math.floor((now - stage.since) / 1000)) : 0 }
}

/** A bar that keeps moving, such as "Opening the file . big.geojson (2.1 GB) . 12 s" (no percentage is available; the stage of preview.ts) */
const PreviewStageLine = ({ preview }: { preview: ImportPreview }) => {
    const L = useImportLocale()
    const { stage, seconds } = usePreviewStage(preview)
    if (!stage) { return null }
    return (
        <Box>
            <LinearProgress />
            <Typography variant="caption" component="div" sx={{ color: "text.secondary", px: 1, py: 0.25 }}>
                {L.preview.stage_line
                    .replace("{stage}", L.preview.stage[stage.stage])
                    .replace("{file}", preview.file.name)
                    .replace("{size}", FormatBytes(preview.file.size))
                    .replace("{sec}", String(seconds))}
            </Typography>
        </Box>
    )
}

/** Check of the contents (the first rows of the input being shown; below the right pane) */
export const PreviewGrid = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const { preview, shownResult } = s
    if (!preview) { return null }
    return (
        <Box style={styles.grid}>
            <Box style={styles.gridHeader} sx={{ borderBottom: 1, borderColor: "divider" }}>
                <Typography variant="subtitle2">{L.preview.title}</Typography>
                {shownResult && (
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                        {[
                            shownResult.truncated ? FormatText(L.preview.truncated, { n: shownResult.rowCount }) : FormatText(L.preview.rows, { n: shownResult.rowCount }),
                            shownResult.headOnly ? L.preview.head_only : null,
                            shownResult.rowCount > PREVIEW_GRID_ROWS ? FormatText(L.preview.grid_rows, { n: PREVIEW_GRID_ROWS }) : null,
                        ].filter(Boolean).join(" · ")}
                    </Typography>
                )}
            </Box>
            <PreviewStageLine preview={preview} />
            <QueryGrid columns={s.gridColumns} rows={s.gridRows} resetKey={s.readKey} headerParts={s.gridHeaderParts} subLabels={s.gridSubLabels} />
        </Box>
    )
}

/** Table of the whole table (a tab under the detail of a merged table): the merged files joined vertically by column name. While reading, shows the stage of the table being shown */
export const TableWideGrid = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const { preview } = s
    const { grid, files } = s.tableWideView
    if (!preview) { return null }
    return (
        <Box style={styles.grid}>
            <Box style={styles.gridHeader} sx={{ borderBottom: 1, borderColor: "divider" }}>
                <Typography variant="subtitle2">{L.preview.title}</Typography>
                {grid && (
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                        {[
                            FormatText(L.preview.table_rows, { files, n: grid.total }),
                            grid.total > grid.rows.length ? FormatText(L.preview.table_grid_rows, { n: grid.rows.length }) : null,
                        ].filter(Boolean).join(" · ")}
                    </Typography>
                )}
            </Box>
            {!grid && <LinearProgress />}
            <QueryGrid columns={grid?.columns ?? []} rows={grid?.rows ?? []} resetKey={grid?.key ?? ""} />
        </Box>
    )
}
