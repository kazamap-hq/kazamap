import { AppDataContext } from "@_data/index"
import { useDataExportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Badge, Box, Button, Chip, IconButton, LinearProgress, Popover, Snackbar, Stack, Tooltip, Typography,
} from "@mui/material"
import { DATA_EXPORT_FINISHED_STATUSES, type DataExportError, type DataExportRecord, type DataExportStatus } from "kazamap-shared/types/data_export"
import { Fragment, useContext, useMemo, useState } from "react"
import { FormatBytes } from "../../common/format_bytes"
import { FormatDateTime } from "../../users/api"
import { ExportDownloadUrl, IsExportActive, IsExportDownloadable, useCancelExport, useMyExports } from "./api"
import { ListSeparator } from "@_locales/punct"

// List of data exports.
//   ExportItem: one export (state, progress, notices, download, cancel). Shared by the dialog, My account and the header icon
//   MyExportsPanel: "Exports" section of My account (all of the user's own; admins also see only their own, same as the api)
//   DataExportTray: header icon (shown only when something is waiting, running or downloadable). Pressing it opens the list. When one finishes, a notice appears at the lower right for a few seconds and the icon is marked

/** How long the lower-right notice stays */
const NOTICE_MS = 6000

const styles = {
    item: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        padding: "0.5rem 0",
        minWidth: 0,
    },
    row: { display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap", minWidth: 0 },
    name: { minWidth: 0, overflowWrap: "anywhere", fontWeight: 700 },
    popover: {
        width: "min(420px, calc(100vw - 32px))",
        maxHeight: "min(560px, calc(100vh - 96px))",
        overflowY: "auto",
        padding: "0.5rem 1rem",
    },
} satisfies StyleSet

type L = ReturnType<typeof useDataExportLocale>

const STATUS_COLORS: Record<DataExportStatus, "default" | "primary" | "success" | "error"> = {
    queued: "default", running: "primary", succeeded: "success", failed: "error", canceled: "default",
}

/** Original name (table or layer; "Query result" for a query) */
export const ExportSourceName = (r: DataExportRecord, L: L) => r.source_name ?? L.query_name

/** Text for the failure reason (a PG error in a query result is the user's own SQL mistake, so message is shown too) */
export const ExportErrorText = (error: DataExportError | null, L: L): string => {
    if (!error) { return L.errors.failed }
    const base = error.reason in L.errors ? L.errors[error.reason as keyof typeof L.errors] : L.errors.failed
    return error.message && error.message !== error.reason ? `${base}\n${error.message}` : base
}

/**
 * Text of the notices (they do not block; DataExportWarnings). Also says which geometry columns were dropped when a tabular format has no coordinates
 */
export const ExportWarningTexts = (r: DataExportRecord, L: L): string[] => {
    const w = r.warnings
    if (!w) { return [] }
    const W = L.warnings
    const n = (v: number) => v.toLocaleString()
    return [
        w.dropped_geometry_columns?.length ? W.dropped_geometry_columns.replace("{names}", w.dropped_geometry_columns.join(", ")) : null,
        w.unknown_srid ? W.unknown_srid : null,
        w.geometry_split?.length ? W.geometry_split.replace("{kinds}", w.geometry_split.map(k => W.geometry_kinds[k]).join(ListSeparator())) : null,
        w.skipped_rows ? W.skipped_rows.replace("{n}", n(w.skipped_rows)) : null,
        w.non_point_rows ? W.non_point_rows.replace("{n}", n(w.non_point_rows)) : null,
        w.invalid_values ? W.invalid_values.replace("{n}", n(w.invalid_values)) : null,
        w.emptied_cells ? W.emptied_cells.replace("{n}", n(w.emptied_cells)) : null,
        w.truncated_cells ? W.truncated_cells.replace("{n}", n(w.truncated_cells)) : null,
        w.text_number_columns?.length ? W.text_number_columns.replace("{names}", w.text_number_columns.join(", ")) : null,
        w.sheets && w.sheets > 1 ? W.sheets.replace("{n}", n(w.sheets)) : null,
        w.unmappable_chars ? W.unmappable_chars.replace("{n}", n(w.unmappable_chars)) : null,
        w.renamed_columns?.length ? W.renamed_columns.replace("{names}", w.renamed_columns.map(r => `${r.from} → ${r.to}`).join(", ")) : null,
        w.attributes_dropped ? W.attributes_dropped : null,
        w.prefixed_values ? W.prefixed_values.replace("{n}", n(w.prefixed_values)) : null,
        w.mixed_srid?.length ? W.mixed_srid.replace("{srids}", w.mixed_srid.join(", ")) : null,
    ].filter((t): t is string => !!t)
}

/** One export */
export const ExportItem = ({ record: r }: { record: DataExportRecord }) => {
    const L = useDataExportLocale()
    const cancel = useCancelExport()
    const [canceling, setCanceling] = useState(false)
    const active = IsExportActive(r)
    const downloadable = IsExportDownloadable(r)
    const warnings = r.status === "succeeded" ? ExportWarningTexts(r, L) : []
    const progress = r.status === "running" && r.progress
        ? r.progress.stage === "converting" ? L.list.converting
            : r.progress.bytes ? L.list.reading.replace("{size}", FormatBytes(r.progress.bytes)) : L.list.reading_plain
        : null

    return (
        <Box style={styles.item}>
            <Box style={styles.row}>
                <Typography variant="body2" style={styles.name}>{ExportSourceName(r, L)}</Typography>
                <Chip size="small" variant="outlined" label={L.formats[r.format]} />
                <Chip size="small" variant={active ? "filled" : "outlined"} color={STATUS_COLORS[r.status]} label={L.statuses[r.status]} />
            </Box>
            <Box style={styles.row} sx={{ color: "text.secondary" }}>
                <Typography variant="caption">{FormatDateTime(r.created_at)}</Typography>
                {r.row_count !== null && <Typography variant="caption">{L.list.rows.replace("{n}", r.row_count.toLocaleString())}</Typography>}
                {r.file_size !== null && r.status === "succeeded" && <Typography variant="caption">{FormatBytes(r.file_size)}</Typography>}
                {r.status === "succeeded" && (
                    <Typography variant="caption">{downloadable && r.expires_at ? L.list.expires.replace("{date}", FormatDateTime(r.expires_at)) : L.list.expired}</Typography>
                )}
                {progress && <Typography variant="caption">{progress}</Typography>}
            </Box>
            {active && <LinearProgress />}
            {r.status === "failed" && <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>{ExportErrorText(r.error, L)}</Alert>}
            {warnings.length > 0 && (
                <Alert severity="info" sx={{ py: 0, whiteSpace: "pre-line" }}>
                    {warnings.map((t, i) => <Fragment key={i}>{i > 0 && <br />}{t}</Fragment>)}
                </Alert>
            )}
            {(downloadable || active) && (
                <Box style={styles.row}>
                    {downloadable && (
                        <Button size="small" variant="contained" startIcon={<Icon.Download />} component="a" href={ExportDownloadUrl(r.uid)} download>
                            {L.list.download}
                        </Button>
                    )}
                    {active && (
                        <Button size="small" startIcon={<Icon.Stop />} disabled={canceling} onClick={() => { setCanceling(true); void cancel(r.uid) }}>
                            {L.list.cancel}
                        </Button>
                    )}
                </Box>
            )}
        </Box>
    )
}

/** List of exports (with divider lines) */
const ExportList = ({ records }: { records: DataExportRecord[] }) => (
    <Stack divider={<Box sx={{ borderTop: 1, borderColor: "divider" }} />}>
        {records.map(r => <ExportItem key={r.uid} record={r} />)}
    </Stack>
)

/** "Exports" section of My account */
export const MyExportsPanel = () => {
    const L = useDataExportLocale()
    const exports = useMyExports(true)
    return (
        <Stack spacing={1.5}>
            {/* The explanation is the "?" in the My account heading */}
            {exports.isPending && <LinearProgress />}
            {exports.isError && <Alert severity="error" sx={{ py: 0 }}>{L.list.load_failed}</Alert>}
            {exports.isSuccess && !exports.data.length && <Typography variant="body2" color="text.secondary">{L.list.empty}</Typography>}
            {!!exports.data?.length && <ExportList records={exports.data} />}
        </Stack>
    )
}

/**
 * Header icon. Shown only when there is an export that is waiting, running or downloadable. Pressing it opens the list (waiting, running and downloadable).
 * When one finishes while the screen is open, a notice appears at the lower right for a few seconds and the icon is marked until the list is opened. onShowAll: goes to the "Exports" section of My account
 */
export const DataExportTray = ({ onShowAll }: { onShowAll: () => void }) => {
    const L = useDataExportLocale()
    const { state } = useContext(AppDataContext)
    const exports = useMyExports(state.user?.canDataExport === true)
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    // Finished but the list has not been opened yet (the icon marker)
    const [unseen, setUnseen] = useState<string[]>([])
    const [notice, setNotice] = useState<DataExportRecord | null>(null)
    // Previously seen state (to notice that something finished; compared at render after the list is reloaded). Ones started before the screen was opened that were
    // already finished when first seen are not notified
    const [seen, setSeen] = useState<{ at: number, statuses: Record<string, DataExportStatus> }>({ at: 0, statuses: {} })
    const [openedAt] = useState(() => Date.now())
    if (exports.data && exports.dataUpdatedAt !== seen.at) {
        const finished = exports.data.filter(r => {
            const before = seen.statuses[r.uid]
            const wasActive = before ? !DATA_EXPORT_FINISHED_STATUSES.includes(before) : new Date(r.created_at).getTime() >= openedAt
            return wasActive && ["succeeded", "failed"].includes(r.status)
        })
        setSeen({ at: exports.dataUpdatedAt, statuses: Object.fromEntries(exports.data.map(r => [r.uid, r.status])) })
        if (finished.length) {
            setUnseen(u => [...u, ...finished.filter(r => r.status === "succeeded").map(r => r.uid)])
            setNotice(finished[0])
        }
    }

    const shown = useMemo(() => (exports.data ?? []).filter(r => IsExportActive(r) || IsExportDownloadable(r)), [exports.data])
    const active = shown.some(IsExportActive)
    const marked = unseen.some(uid => shown.some(r => r.uid === uid))

    return (
        <>
            {shown.length > 0 && (
                <Tooltip title={L.tray.open}>
                    <IconButton aria-label={L.tray.open} onClick={e => { setAnchor(e.currentTarget); setUnseen([]) }} color={active ? "primary" : "default"}>
                        <Badge color="primary" variant="dot" invisible={!marked}>
                            <Icon.Export />
                        </Badge>
                    </IconButton>
                </Tooltip>
            )}
            <Popover
                open={!!anchor && shown.length > 0}
                anchorEl={anchor}
                onClose={() => setAnchor(null)}
                anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
                transformOrigin={{ vertical: "top", horizontal: "right" }}
            >
                <Box style={styles.popover}>
                    <ExportList records={shown} />
                    <Box sx={{ display: "flex", justifyContent: "flex-end", pt: 0.5 }}>
                        <Button size="small" onClick={() => { setAnchor(null); onShowAll() }}>{L.tray.show_all}</Button>
                    </Box>
                </Box>
            </Popover>
            <Snackbar
                open={!!notice}
                autoHideDuration={NOTICE_MS}
                onClose={(_e, reason) => { if (reason !== "clickaway") { setNotice(null) } }}
                anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
            >
                {notice ? (
                    <Alert
                        severity={notice.status === "succeeded" ? "success" : "error"}
                        variant="filled"
                        onClose={() => setNotice(null)}
                        action={notice.status === "succeeded" && IsExportDownloadable(notice) ? (
                            <Button color="inherit" size="small" startIcon={<Icon.Download />} component="a" href={ExportDownloadUrl(notice.uid)} download
                                onClick={() => { setNotice(null); setUnseen(u => u.filter(uid => uid !== notice.uid)) }}>
                                {L.list.download}
                            </Button>
                        ) : undefined}
                    >
                        {(notice.status === "succeeded" ? L.tray.done : L.tray.failed).replace("{name}", ExportSourceName(notice, L))}
                    </Alert>
                ) : <span />}
            </Snackbar>
        </>
    )
}
