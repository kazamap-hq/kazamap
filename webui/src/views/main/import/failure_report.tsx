import { ErrorReportNumber, ErrorReportSendDialog } from "@_components/error_report"
import { AppDataContext } from "@_data/index"
import { RecordImportErrorReport } from "@_manager/error_report"
import { useImportLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Box, Button, Stack, Typography } from "@mui/material"
import type { ErrorReportRef } from "kazamap-shared/types/error_report"
import type { ImportRecord } from "kazamap-shared/types/import"
import { useContext, useState } from "react"
import { useImportFailureAiDrafter } from "./failure_ai_draft"

// Entry points of the card of a failed import: "Send to the developer" and "Ask AI".
// A local record is made only when pressed. The screen sends only import_uid, and the API builds the contents from imports (values from the web UI are not trusted).
// Whether sending is possible (the admin set send: users) is known to the screen from errorReportSend of GET /auth/me: if it is possible, "Send to the developer" -> record ->
// the send dialog (with the source URL and a checkbox for the unmasked text); if not, "Report" -> record -> a report number and "Tell your administrator" only
// (same as the API's 5xx). The API checks again every time it is pressed (can_send), so what cannot be sent is not sent even if the flag is stale.
// "Ask AI" only when AI is available (onAskAi): opens the side sheet with the sentence "Tell me why import {uid} failed and how to fix it".
// The same entry is on the failed rows of the import list (My account). "Let AI write a draft" in the send dialog is failure_ai_draft.ts

export const ImportFailureActions = ({ importUid, record, onAskAi }: {
    importUid: string
        /** Record of the failed import (whether it has a source URL and a failure text decides which checkboxes the dialog shows. The failure text is given to the AI draft) */
    record: ImportRecord
        /** Opens the AI side sheet with a fixed sentence (only when AI is available) */
    onAskAi?: (prompt: string) => void
}) => {
    const L = useImportLocale().job
    const sendable = useContext(AppDataContext).state.user?.errorReportSend === true
    const aiDraft = useImportFailureAiDrafter(record)
        // undefined: not pressed yet / null: could not be recorded (someone else's, not failed, or not reachable)
    const [report, setReport] = useState<ErrorReportRef | null>()
    const [busy, setBusy] = useState(false)
    const [open, setOpen] = useState(false)

    const send = async () => {
        if (report) {
            if (report.can_send) { setOpen(true) }
            return
        }
        setBusy(true)
        const r = await RecordImportErrorReport(importUid)
        setBusy(false)
        setReport(r ?? null)
        if (r?.can_send) { setOpen(true) }
    }

    return (
        <Box>
            <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap" }}>
                <Button size="small" variant="outlined" startIcon={<Icon.ErrorReport />} onClick={() => void send()} disabled={busy}>{sendable ? L.report : L.report_local}</Button>
                {onAskAi && <Button size="small" startIcon={<Icon.AI />} onClick={() => onAskAi(L.ask_ai_text.replace("{uid}", importUid))}>{L.ask_ai}</Button>}
            </Stack>
            {report === null && <Typography variant="caption" component="div" sx={{ color: "error.main", mt: 0.5 }}>{L.report_failed}</Typography>}
            {/* When it cannot be sent, only the number and "Tell your administrator" (the number is kept also when it can be sent; it is in the dialog too) */}
            {report && <ErrorReportNumber report={report} hint={!report.can_send} sendable={false} />}
            {open && report && (
                <ErrorReportSendDialog
                    report={report}
                    open
                    onClose={() => setOpen(false)}
                    importChoices={{ origin: record.plan.source.type === "url", raw_message: !!record.error?.message }}
                    onAiDraft={aiDraft}
                />
            )}
        </Box>
    )
}
