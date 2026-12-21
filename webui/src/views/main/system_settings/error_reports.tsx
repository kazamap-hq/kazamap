import { getDialog } from "@_components/useDialog"
import { ErrorReportSendDialog } from "@_components/error_report"
import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import {
    Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Stack, Table, TableBody, TableCell, TableHead, TableRow, Typography,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { ErrorReportDetail, ErrorReportSendRecord, ErrorReportSummary } from "kazamap-shared/types/error_report"
import { useState } from "react"
import { useFormatDate } from "../common/format_date"
import { Paren } from "@_locales/punct"

// Error records of system settings. List of local records (GET /error_reports), and per row the contents, send history, [Send] and [Delete].
// Sending is possible only with send: users (can_send in the contents). Sending uses the same dialog as other screens (no ticket = sent as admin).
// Send history is never overwritten, and failed sends are kept too. The list shows the success count and the last one; the contents
// show the whole history (newest first, up to 50 from the api).

const LIST_LIMIT = 200

type ErrorReportsLocale = ReturnType<typeof useSetupLocale>["settings"]["error_reports"]

/** Name of the source (unknown values as is) */
const sourceLabelOf = (source: string, L: ErrorReportsLocale) => (L.sources as Record<string, string | undefined>)[source] ?? source

/** Kind column (import failures get the reason) */
const kindLabelOf = (r: ErrorReportSummary) => r.code ? `${r.kind}${Paren(r.code)}` : r.import_reason ? `${r.kind}${Paren(r.import_reason)}` : r.kind

/** "Sent" column of the list (shows the failure if the last one failed) */
const sentLabelOf = (r: ErrorReportSummary, L: ErrorReportsLocale) =>
    r.last_send && !r.last_send.ok ? L.send_failed_short
        : r.sent_count > 1 ? L.sent_count.replace("{n}", String(r.sent_count))
            : r.sent_count ? L.sent_short : "-"

const ErrorReportDetailDialog = ({ uid, onClose, onChanged }: { uid: string, onClose: () => void, onChanged: () => void }) => {
    const L = useSetupLocale().settings.error_reports
    const { GetFirst, Delete } = UseApiManager()
    const formatDate = useFormatDate()
    const [sending, setSending] = useState(false)
    const detail = useQuery({
        queryKey: ["error_report", uid],
        queryFn: () => GetFirst<ErrorReportDetail>(`error_reports/${encodeURIComponent(uid)}`).then(r => r ?? null),
    })
    const d = detail.data
    const remove = async () => {
        if (!await getDialog().confirm(L.delete_confirm, { title: L.delete, okLabel: L.delete })) { return }
        await Delete(`error_reports/${encodeURIComponent(uid)}`)
        onChanged()
        onClose()
    }
    const rows: [string, string][] = d ? [
        [L.columns.uid, d.uid],
        [L.columns.source, sourceLabelOf(d.source, L)],
        [L.columns.kind, kindLabelOf(d)],
        [L.columns.version, d.version],
        [L.columns.count, String(d.count)],
        [L.columns.first_at, formatDate(d.first_at)],
        [L.columns.last_at, formatDate(d.last_at)],
    ] : []
    const sendLine = (s: ErrorReportSendRecord) => (s.ok ? L.sent_detail.replace("{receipt}", s.receipt ?? "-") : L.send_failed_detail.replace("{reason}", s.why ?? s.reason ?? "-"))
        .replace("{at}", formatDate(s.sent_at)).replace("{by}", s.sent_by)
    return (
        <Dialog open onClose={onClose} maxWidth="md" fullWidth>
            <DialogTitle>{L.detail_title}</DialogTitle>
            <DialogContent>
                {detail.isLoading && <LinearProgress />}
                {detail.isError && <Alert severity="error">{L.load_failed}</Alert>}
                {d && (
                    <Stack spacing={1.5}>
                        <Box sx={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", columnGap: 2, rowGap: 0.25 }}>
                            {rows.map(([k, v]) => [
                                <Typography key={`${k}-k`} variant="body2" color="text.secondary">{k}</Typography>,
                                <Typography key={`${k}-v`} variant="body2" sx={{ wordBreak: "break-all" }}>{v}</Typography>,
                            ])}
                        </Box>
                        <Box>
                            <Typography variant="body2" color="text.secondary">{L.sends_title}</Typography>
                            {d.sends.length
                                ? d.sends.map((s, i) => <Typography key={i} variant="body2" color={s.ok ? undefined : "error"} sx={{ wordBreak: "break-all" }}>{sendLine(s)}</Typography>)
                                : <Typography variant="body2">{L.not_sent}</Typography>}
                        </Box>
                        <Typography variant="caption" color="text.secondary">{L.payload_note}</Typography>
                        <Box component="pre" sx={{ m: 0, p: 1.5, maxHeight: 360, overflow: "auto", fontSize: 12, borderRadius: 1, bgcolor: "action.hover", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
                            {JSON.stringify(d.payload, null, 2)}
                        </Box>
                    </Stack>
                )}
            </DialogContent>
            <DialogActions>
                <Button color="error" onClick={remove} disabled={!d}>{L.delete}</Button>
                <Box sx={{ flex: 1 }} />
                <Button onClick={onClose}>{L.close}</Button>
                {d?.can_send && <Button variant="contained" onClick={() => setSending(true)}>{L.send}</Button>}
            </DialogActions>
            {sending && d && <ErrorReportSendDialog report={{ uid: d.uid, can_send: true }} open onClose={() => { setSending(false); onChanged(); void detail.refetch() }} />}
        </Dialog>
    )
}

export const ErrorReportsPanel = () => {
    const L = useSetupLocale().settings.error_reports
    const { GetRows } = UseApiManager()
    const formatDate = useFormatDate()
    const [open, setOpen] = useState<string>()
    const list = useQuery({
        queryKey: ["error_reports"],
        queryFn: () => GetRows<ErrorReportSummary>("error_reports", { limit: LIST_LIMIT }),
    })
    const rows = list.data ?? []
    return (
        <Box>
            {/* The heading and help ("?") come from the settings item (extraPages title and help) */}
            {list.isLoading && <LinearProgress />}
            {list.isError && <Alert severity="error">{L.load_failed}</Alert>}
            {list.isSuccess && !rows.length && <Typography variant="body2" color="text.secondary">{L.empty}</Typography>}
            {rows.length > 0 && (
                <Box sx={{ overflowX: "auto" }}>
                    <Table size="small">
                        <TableHead>
                            <TableRow>
                                <TableCell>{L.columns.last_at}</TableCell>
                                <TableCell align="right">{L.columns.count}</TableCell>
                                <TableCell>{L.columns.source}</TableCell>
                                <TableCell>{L.columns.kind}</TableCell>
                                <TableCell>{L.columns.sent}</TableCell>
                            </TableRow>
                        </TableHead>
                        <TableBody>
                            {rows.map(r => (
                                <TableRow key={r.uid} hover onClick={() => setOpen(r.uid)} sx={{ cursor: "pointer" }}>
                                    <TableCell sx={{ whiteSpace: "nowrap" }}>{formatDate(r.last_at)}</TableCell>
                                    <TableCell align="right">{r.count}</TableCell>
                                    <TableCell>{sourceLabelOf(r.source, L)}</TableCell>
                                    <TableCell sx={{ wordBreak: "break-all" }}>{kindLabelOf(r)}</TableCell>
                                    <TableCell sx={{ whiteSpace: "nowrap", color: r.last_send && !r.last_send.ok ? "error.main" : undefined }}>{sentLabelOf(r, L)}</TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </Box>
            )}
            {open && <ErrorReportDetailDialog uid={open} onClose={() => setOpen(undefined)} onChanged={() => void list.refetch()} />}
        </Box>
    )
}
