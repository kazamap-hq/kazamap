import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Button, IconButton, LinearProgress, Paper, Stack, Typography } from "@mui/material"
import { type ShouldBlockFn, useBlocker } from "@tanstack/react-router"
import { useImportJobQuery } from "./job_query"
import { DismissImportSending, useImportSendings } from "./sendings"

// Keeps showing, at the bottom right, the progress and result of imports that were being sent when the user left the screen.
// Once sending finishes and the import starts, it keeps watching the job, and on success offers to open the table view (/table/:uid) or the job (/import/:id) (removed after moving). Until then it stays until closed. While sending, closing the tab or reloading is stopped (beforeunload)

const styles = {
    dock: {
        position: "fixed",
        right: "1rem",
        bottom: "1rem",
        zIndex: 1300,
        width: "22rem",
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    item: {
        padding: "0.5rem 0.5rem 0.5rem 0.75rem",
    },
    file: {
        flex: 1,
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
} satisfies StyleSet

/** Navigation inside the app is not stopped (only beforeunload) */
const keepInApp: ShouldBlockFn = () => false

/** After the import has started: watches the job and on success offers to open the table (a raster has only its detail). Also used by the result of an import chosen from a list (index.tsx) */
export const StartedLine = ({ importId, onOpenJob, onOpenTable }: { importId: string, onOpenJob: () => void, onOpenTable: (uid: string) => void }) => {
    const L = useImportLocale()
    const record = useImportJobQuery(importId).data
    const status = record?.status
        // Same as "Open table" on the job screen. For append, show the latest version (_live) first
    const live = record?.plan.kind === "table" && record.plan.table_mode === "append" ? record.summary?.live_uid : null
    const tableUid = live ?? record?.table_uid
    return (
        <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <Typography variant="caption" noWrap sx={{ flex: 1 }} color={["failed", "canceled"].includes(status ?? "") ? "error" : "text.secondary"}>
                {status === "succeeded" ? `${L.job.succeeded}${record?.row_count != null && !record.raster_uid ? ` · ${FormatText(L.job.summary.rows, { n: record.row_count })}` : ""}` : status === "failed" ? L.job.failed : status === "canceled" ? L.job.canceled : L.dock.started}
            </Typography>
            {status === "succeeded" && !record?.raster_uid && tableUid && (
                <Button size="small" variant="contained" onClick={() => onOpenTable(tableUid)}>{live ? L.job.open_live : L.job.open}</Button>
            )}
            <Button size="small" onClick={onOpenJob}>{L.dock.open_job}</Button>
        </Stack>
    )
}

/** onOpenJob and onOpenTable resolve when the move is done (they do not resolve if a confirmation stopped it, so the item stays) */
/** shift: the amount to shift while a conversation sheet inside the screen is open (px; right is the width of the sheets placed side by side, bottom is the input field of the stacked sheet) */
export const ImportSendingDock = ({ onOpenJob, onOpenTable, shift }: {
    onOpenJob: (importId: string) => Promise<void>, onOpenTable: (uid: string) => Promise<void>, shift?: { right?: number, bottom?: number },
}) => {
    const L = useImportLocale()
    const items = useImportSendings().filter(s => s.detached)
    useBlocker({ shouldBlockFn: keepInApp, disabled: !items.some(s => s.state.kind === "sending") })
    if (!items.length) { return null }
    return (
        <div style={{ ...styles.dock, ...(shift?.right ? { right: `calc(1rem + ${shift.right}px)` } : {}), ...(shift?.bottom ? { bottom: `calc(1rem + ${shift.bottom}px)` } : {}) }}>
            {items.map(({ key, file, progress, state }) => (
                <Paper key={key} elevation={6} style={styles.item}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                        <Typography variant="body2" style={styles.file}>{file}</Typography>
                        {state.kind !== "sending" && (
                            <IconButton size="small" aria-label={L.dock.dismiss} onClick={() => DismissImportSending(key)}><Icon.Close fontSize="small" /></IconButton>
                        )}
                    </Stack>
                    {state.kind === "sending" && <>
                        <LinearProgress variant="determinate" value={progress * 100} />
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.uploading.replace("{p}", String(Math.round(progress * 100)))}</Typography>
                    </>}
                    {state.kind === "started" && (
                        <StartedLine
                            importId={state.importId}
                            onOpenJob={() => void onOpenJob(state.importId).then(() => DismissImportSending(key))}
                            onOpenTable={uid => void onOpenTable(uid).then(() => DismissImportSending(key))}
                        />
                    )}
                    {state.kind === "failed" && (
                        <Typography variant="caption" color="error">
                            {state.upload ? L.errors.upload_failed : L.dock.failed}{state.message ? ` ${state.message}` : ""}
                        </Typography>
                    )}
                </Paper>
            ))}
        </div>
    )
}
