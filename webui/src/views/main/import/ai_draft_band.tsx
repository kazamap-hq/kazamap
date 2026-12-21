import { useAiDraftLocale } from "@_src/locales/helper"
import { Alert, Box, Button } from "@mui/material"
import { AiDraftBand } from "../ai/draft"
import type { ImportState } from "./use_import_state"

// Banner at the top of the import screen (under the header) while an AI import draft is open.
// It shows the draft banner (role, executed; AiDraftBand in ai_draft.tsx) and how the draft is applied: waiting for the user to choose a file (upload),
// fetching a sample of the URL, applied (target; "Don't use the draft" returns to before applying, same as the saved scenario banner),
// no import target to apply to, and whether to register a schedule too.

export const ImportDraftBand = ({ s }: { s: ImportState }) => {
    const L = useAiDraftLocale()
    const d = s.aiDraft
    if (!d) { return null }
    const source = d.plan.source
    const target = `${d.plan.target.schema}.${d.plan.target.table}`
        // Name of the import target in the applied list (the current name, even if the table was renamed later)
    const listTable = d.tableId ? s.multi?.tables.find(t => t.id === d.tableId)?.table ?? d.plan.target.table : null
        // A schedule can be registered only for sources that can be fetched again (URL, open data)
    const schedule = d.schedule && source.type !== "upload" && d.state !== "cancelled" ? d.schedule : null
    return (
        <Box sx={{ display: "flex", flexDirection: "column" }}>
            <AiDraftBand draft={d.draft} onClose={s.closeDraft} />
            {d.state === "pending" && source.type === "upload" && <Alert severity="info" sx={{ borderRadius: 0 }}>{L.import_upload.replace("{file}", source.filename)}</Alert>}
            {d.state === "pending" && source.type === "url" && <Alert severity="info" sx={{ borderRadius: 0 }}>{L.import_url}</Alert>}
            {d.state === "applied" && source.type !== "scenario" && (
                <Alert severity="success" sx={{ borderRadius: 0 }} action={d.before && !d.executed && <Button color="inherit" size="small" onClick={s.cancelDraft}>{L.import_cancel}</Button>}>
                    {listTable ? L.import_applied_list.replace("{table}", listTable) : L.import_applied.replace("{target}", target)}
                </Alert>
            )}
            {d.state === "missed" && <Alert severity="warning" sx={{ borderRadius: 0 }}>{L.import_missed}</Alert>}
            {/* Open data has no schedule field at the entry, so the button to not register one is here (for URL it can be turned off in the schedule field of step 3) */}
            {schedule && (
                <Alert severity="info" sx={{ borderRadius: 0 }} action={source.type === "scenario" && !d.executed && <Button color="inherit" size="small" onClick={s.dropDraftSchedule}>{L.import_schedule_drop}</Button>}>
                    {L.import_schedule.replace("{pattern}", schedule.pattern).replace("{timezone}", schedule.timezone)}
                </Alert>
            )}
        </Box>
    )
}
