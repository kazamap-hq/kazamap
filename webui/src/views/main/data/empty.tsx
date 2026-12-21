import UseApiManager from "@_manager/api"
import { FormatText, useDialogLocale, useImportLocale, useLocaleKey, useMainLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import {
    Alert, Box, Button, Card, CardActionArea, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Stack, TextField, Typography,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import type { AxiosError } from "axios"
import { type ImportMasterFill, type ImportPlanInput, type ImportTargets, MASTER_FILL_COLUMNS, MASTER_FILL_GEOMETRY } from "kazamap-shared/types/import"
import { type ReactNode, useEffect, useState } from "react"
import { useImportJobQuery } from "../import/job_query"
import { ImportErrorText } from "../import/plan"
import { useImportSubmit } from "../import/upload"
import { useAuthRoles } from "../auth_roles"

// Guide shown when the Data screen has no tables. Four cards:
// "Show {level} on the map" (builds a table from the top level of the region master; only when GET /imports/targets has master_fill), build from open data
// (only in builds that have open-data scenarios), import a file, read a DB table, create an empty table (same as the button in the header above).
// "Show {level} on the map" creates it without asking when the destination schema is decided (the default schema, or exactly one schema it can create in) and no table with that name exists,
// then opens the table (the table and map appear). It asks for the schema and table name only when undecided or the name is taken

type Ask = { schema: string, table: string, error?: string }

/** Plan that builds from a master level (kind: create with fill; columns and geometry are fixed) */
const masterPlan = (fill: ImportMasterFill, schema: string, table: string, label: string): ImportPlanInput => ({
    version: 1,
    kind: "create",
    target: { schema, table, label },
    columns: MASTER_FILL_COLUMNS.map(c => ({ ...c })),
    geometry: { ...MASTER_FILL_GEOMETRY },
    fill: { type: "master", master: fill.master, level: fill.level },
})

export const EmptyCard = ({ icon, title, body, onClick, busy, primary }: {
    icon: ReactNode, title: string, body: string, onClick: () => void, busy?: boolean, primary?: boolean,
}) => (
    <Card variant="outlined" sx={{ borderColor: primary ? "primary.main" : undefined }}>
        <CardActionArea onClick={onClick} disabled={busy} sx={{ height: "100%", p: 1.5 }}>
            <Stack direction="row" spacing={1.5} sx={{ alignItems: "flex-start" }}>
                <Box sx={{ color: primary ? "primary.main" : "text.secondary", display: "flex", pt: 0.25 }}>
                    {busy ? <CircularProgress size={24} /> : icon}
                </Box>
                <Box sx={{ minWidth: 0 }}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{title}</Typography>
                    <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{body}</Typography>
                </Box>
            </Stack>
        </CardActionArea>
    </Card>
)

/** Heading and card layout for the empty state (same shape in the Data, Layer and Map tabs) */
export const EmptyGuide = ({ title, children }: { title: string, children: ReactNode }) => (
    <Stack spacing={2} sx={{ py: 3, px: 1, alignItems: "center" }}>
        <Typography variant="body1" sx={{ color: "text.secondary" }}>{title}</Typography>
        <Box sx={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 1.5, width: "100%", maxWidth: 560 }}>
            {children}
        </Box>
    </Stack>
)

export const DataEmpty = ({ scanning, onScan, onImport, onPublic, onNewTable }: {
    scanning: boolean
    onScan: () => void
    onImport?: () => void
    onPublic?: () => void
    onNewTable: () => void
}) => {
    const { data: { empty: L } } = useMainLocale()
    const roles = useAuthRoles().data
    const LI = useImportLocale()
    const LD = useDialogLocale()
    const locale = useLocaleKey()
    const { GetFirst } = UseApiManager()
    const navigate = useNavigate()
    const submitImport = useImportSubmit()
    const targets = useQuery({ queryKey: ["imports", "targets"], queryFn: () => GetFirst<ImportTargets>("imports/targets").then(r => r ?? null) })
    const fill = targets.data?.master_fill ?? null
    const level = fill ? fill.label[locale] ?? fill.label.en_US ?? Object.values(fill.label)[0] ?? fill.level : ""

    const [ask, setAsk] = useState<Ask | null>(null)
    const [importId, setImportId] = useState<string | null>(null)
    const [sending, setSending] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const job = useImportJobQuery(importId).data ?? null
    const running = !!importId && (!job || job.status === "queued" || job.status === "running")
    const busy = sending || running

    // When done, open the table. On failure, show the reason (the state is updated during render, not inside an effect;
    // react-hooks/set-state-in-effect)
    const [openTableUid, setOpenTableUid] = useState<string | null>(null)
    if (job && importId && job.status !== "queued" && job.status !== "running") {
        setImportId(null)
        if (job.status === "succeeded" && job.table_uid) {
            setOpenTableUid(job.table_uid)
        } else {
            setError(FormatText(L.master_dialog.failed, { reason: ImportErrorText(LI, job.error?.reason) }))
        }
    }
    useEffect(() => {
        if (openTableUid) { void navigate({ to: "/table/$uid", params: { uid: openTableUid } }) }
    }, [openTableUid, navigate])

    const send = async (schema: string, table: string) => {
        if (!fill) { return }
        setSending(true)
        setError(null)
        try {
            setImportId(await submitImport(masterPlan(fill, schema, table, level), null))
            setAsk(null)
        } catch (e) {
            const reason = (e as AxiosError<{ reason?: string }>)?.response?.data?.reason
            const text = FormatText(L.master_dialog.failed, { reason: ImportErrorText(LI, reason) })
            // A table with the same name exists, or it cannot be made in the schema: ask for the destination again
            if (reason === "table_exists" || reason === "forbidden_schema") {
                setAsk({ schema, table, error: text })
            } else if (ask) {
                setAsk({ ...ask, error: text })
            } else {
                setError(text)
            }
        } finally {
            setSending(false)
        }
    }

    const startMaster = () => {
        const t = targets.data
        if (!t || !fill) { return }
        const schema = t.schemas.includes(t.default_schema) ? t.default_schema : t.schemas.length === 1 ? t.schemas[0] : null
        if (!schema) {
            setAsk({ schema: t.schemas[0] ?? "", table: fill.table })
            return
        }
        void send(schema, fill.table)
    }

    // A role is required but none is chosen (api required): every guide would give 403 role_required, so only ask to choose a role.
    // No role is usable at all (strict mode): nothing can be chosen, so say that it stays unavailable until an administrator grants one
    if (roles?.required) {
        return (
            <Stack spacing={2} sx={{ py: 3, px: 1, alignItems: "center" }}>
                <Typography variant="body1" sx={{ color: "text.secondary" }}>{roles.roles.length ? L.title_role_required : L.title_role_none}</Typography>
            </Stack>
        )
    }

    return (
        <Stack spacing={2} sx={{ py: 3, px: 1, alignItems: "center" }}>
            <Typography variant="body1" sx={{ color: "text.secondary" }}>{roles?.strict ? L.title_strict : L.title}</Typography>
            {error && <Alert severity="error" sx={{ py: 0, width: "100%", maxWidth: 560 }} onClose={() => setError(null)}>{error}</Alert>}
            <Box sx={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 1.5, width: "100%", maxWidth: 560 }}>
                {fill && (
                    <EmptyCard primary icon={<Icon.Region />} busy={busy} onClick={startMaster}
                        title={FormatText(L.cards.master.title, { level })} body={FormatText(L.cards.master.body, { level })} />
                )}
                {onPublic && <EmptyCard icon={<Icon.ImportPublicData />} onClick={onPublic} title={L.cards.public.title} body={L.cards.public.body} />}
                {onImport && <EmptyCard icon={<Icon.Import />} onClick={onImport} title={L.cards.import.title} body={L.cards.import.body} />}
                <EmptyCard icon={<Icon.Sync />} busy={scanning} onClick={onScan} title={L.cards.scan.title} body={L.cards.scan.body} />
                <EmptyCard icon={<Icon.Add />} onClick={onNewTable} title={L.cards.new_table.title} body={L.cards.new_table.body} />
            </Box>

            {ask && targets.data && (
                <Dialog open onClose={() => !busy && setAsk(null)} maxWidth="xs" fullWidth>
                    <DialogTitle>{FormatText(L.master_dialog.title, { level })}</DialogTitle>
                    <DialogContent>
                        <Stack spacing={2} sx={{ pt: 1 }}>
                            {ask.error && <Alert severity="error" sx={{ py: 0 }}>{ask.error}</Alert>}
                            <TextField select size="small" label={L.master_dialog.schema} value={ask.schema} onChange={e => setAsk({ ...ask, schema: e.target.value })}>
                                {targets.data.schemas.map(s => <MenuItem key={s} value={s}>{s}</MenuItem>)}
                            </TextField>
                            <TextField size="small" label={L.master_dialog.table} value={ask.table} onChange={e => setAsk({ ...ask, table: e.target.value })} />
                        </Stack>
                    </DialogContent>
                    <DialogActions>
                        <Button onClick={() => setAsk(null)} disabled={busy}>{LD.buttons.cancel}</Button>
                        <Button variant="contained" disableElevation disabled={busy || !ask.schema || !ask.table.trim()} onClick={() => void send(ask.schema, ask.table.trim())}>
                            {busy ? L.master_dialog.creating : L.master_dialog.create}
                        </Button>
                    </DialogActions>
                </Dialog>
            )}
        </Stack>
    )
}
