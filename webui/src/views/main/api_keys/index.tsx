import { GRID_AUTO_HEIGHT_STYLE } from "@_components/grid_styles"
import { GuideLink } from "@_components/guide"
import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useApiKeysLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { KazamapGrid, type KazamapColumnDef } from "@kazamap/grid"
import {
    Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, LinearProgress,
    MenuItem, Stack, TextField, Tooltip, Typography,
} from "@mui/material"
import { API_KEY_LABEL_MAX, API_KEY_MAX_PER_USER, type ApiKeyItem, type CreateApiKeyResult } from "kazamap-shared/types/api_keys"
import { AppDataContext } from "@_data/index"
import { useContext, useEffect, useMemo, useState } from "react"
import { useQuerySettings } from "../query/state"
import { FormatDateTime } from "../users/api"
import { API_KEY_ENV, ApiKeyCurlExample, ReasonOf, useApiKeys, useCreateApiKey } from "./api"
import { LabelSeparator } from "@_locales/punct"
import { useAuthRoles } from "../auth_roles"

// API keys. Opened from the API keys section of My account (my_page.tsx) and from user management.
//   List (GET /auth/api_keys), issue (POST /auth/api_key; the raw key is shown only then), revoke (DELETE /auth/api_key/:uid).
//   The seed cURL example reuses useCreateApiKey and IssuedApiKey to issue a key on the spot when there is none.
// SECURITY (API keys): the raw key exists only in the issue response and this component's state; it is never stored and is dropped
// when the panel closes. When changing: never persist or log it.

/** Expiry options. Labels are form.expires_options in the locale. none means no expiry */
const EXPIRES_OPTIONS = ["30m", "6h", "1d", "30d", "90d", "6mo", "1y", "none"] as const
type ExpiresOption = typeof EXPIRES_OPTIONS[number]
const DEFAULT_EXPIRES: ExpiresOption = "90d"

/** End of the last day of the month, months from now (23:59:59.999 that day, local time) */
const endOfMonthAfter = (now: Date, months: number): Date =>
    new Date(now.getFullYear(), now.getMonth() + months + 1, 0, 23, 59, 59, 999)

/** Turns the chosen expiry into a time. 6 months and 1 year run to the end of that month */
const expiresAtOf = (option: ExpiresOption): string | null => {
    const d = new Date()
    switch (option) {
        case "30m": d.setMinutes(d.getMinutes() + 30); break
        case "6h": d.setHours(d.getHours() + 6); break
        case "1d": d.setDate(d.getDate() + 1); break
        case "30d": d.setDate(d.getDate() + 30); break
        case "90d": d.setDate(d.getDate() + 90); break
        case "6mo": return endOfMonthAfter(d, 6).toISOString()
        case "1y": return endOfMonthAfter(d, 12).toISOString()
        case "none": return null
    }
    return d.toISOString()
}

/**
 * Copies text to the clipboard. When the Clipboard API is missing or not allowed (no navigator.clipboard on plain http other than
 * localhost, as in internal setups, or writes blocked by browser settings), selects a hidden text field and uses execCommand("copy").
 */
export const CopyText = async (text: string): Promise<boolean> => {
    try {
        await navigator.clipboard.writeText(text)
        return true
    } catch (e) {
        if (copyByCommand(text)) { return true }
        console.warn("[ApiKeys]", "copy failed", e)
        return false
    }
}

const copyByCommand = (text: string): boolean => {
    // Focus cannot leave a dialog or popover, so the text field is placed next to the clicked button (the focused element)
    const active = document.activeElement
    const host = active && active !== document.body ? active.parentElement ?? document.body : document.body
    const area = document.createElement("textarea")
    area.value = text
    area.setAttribute("readonly", "")
    area.style.position = "fixed"
    area.style.opacity = "0"
    host.appendChild(area)
    try {
        area.select()
        return document.execCommand("copy")
    } catch {
        return false
    } finally {
        area.remove()
    }
}

/** Shows the issued key for copying (once closed it can never be seen again) */
export const IssuedApiKey = ({ issued }: { issued: CreateApiKeyResult }) => {
    const L = useApiKeysLocale()
    const [copied, setCopied] = useState(false)
    return (
        <Stack spacing={1.5}>
            <Alert severity="warning">{L.issued.warning}</Alert>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                <TextField
                    value={issued.key}
                    size="small"
                    fullWidth
                    slotProps={{ input: { readOnly: true, sx: { fontFamily: "monospace" } } }}
                    onFocus={e => e.target.select()}
                />
                <Button startIcon={<Icon.Copy />} onClick={() => void CopyText(issued.key).then(setCopied)} sx={{ flexShrink: 0 }}>
                    {copied ? L.issued.copied : L.issued.copy}
                </Button>
            </Stack>
            <Typography variant="caption" color="text.secondary">{L.issued.example.replace("{env}", API_KEY_ENV)}</Typography>
            <Box component="pre" sx={{ m: 0, p: 1, bgcolor: "action.hover", borderRadius: 1, fontSize: "0.75rem", overflowX: "auto" }}>
                {ApiKeyCurlExample()}
            </Box>
        </Stack>
    )
}

/** Why the contents must not close. busy = sending (even the close button is off), issued = raw key shown (no close on backdrop or Esc) */
export type ApiKeysPanelLock = "busy" | "issued" | null

/**
 * API key list, issue and revoke (contents only). Used by the API keys section of My account (own keys) and ApiKeysDialog (user management).
 * With owner, only views and revokes another user's keys (only the user can issue their own).
 * Everything is dropped on close or when leaving the section (no raw key is left). onLock reports when it must not close (ApiKeysPanelLock).
 */
export const ApiKeysPanel = ({ owner, onLock }: {
    owner?: { uid: string, name: string }
    onLock?: (lock: ApiKeysPanelLock) => void
}) => {
    const L = useApiKeysLocale()
    const { DeleteFirst } = UseApiManager()
    // Whether the user can issue keys now (apiKeyIssuable from GET /auth/me). When api_key.access in app.yaml blocks it,
    // the issue form is hidden and only the list and revoke are shown.
    const issuable = useContext(AppDataContext).state.user?.apiKeyIssuable === true
    const stopped = !owner && !issuable
    const keys = useApiKeys(true, owner?.uid)
    const create = useCreateApiKey()
    const [label, setLabel] = useState("")
    const [expires, setExpires] = useState<ExpiresOption>(DEFAULT_EXPIRES)
    // Whether this key may write (off by default). Simple mode: query tab writes, shown only to users who can write now.
    // Strict mode: write endpoints (row edits, table and layer changes, imports and so on), shown to everyone.
    const [sqlWrite, setSqlWrite] = useState(false)
    const querySettings = useQuerySettings()
    const canWriteSql = querySettings.data?.sql_write?.allowed === true
    // An admin can change write access in user management, so it is read again on every open
    const refetchSettings = querySettings.refetch
    useEffect(() => { if (!owner) { void refetchSettings() } }, [owner, refetchSettings])
    // Role pinned to the key (the API takes role in the body), chosen from the allowed roles. Not chosen (null) means the current role.
    // The field is hidden when there is no choice (a single role that is the current one).
    const authRoles = useAuthRoles().data
    const [role, setRole] = useState<string | null>(null)
    const roleChoices = authRoles?.roles ?? []
    const strict = authRoles?.strict === true
    const canWrite = strict || canWriteSql
    const showRole = !owner && !!authRoles && !authRoles.api_key
        && (roleChoices.length >= 2 || (roleChoices.length === 1 && roleChoices[0] !== authRoles.active))
    // "None" is offered only in simple mode with no current role and no role required. In strict mode, and in simple mode for
    // regular users without chosen allowed roles, a key cannot be made without a role (role_required).
    const roleValue = role ?? authRoles?.active ?? ""
    const [submitting, setSubmitting] = useState(false)
    const [issued, setIssued] = useState<CreateApiKeyResult | null>(null)
    const [error, setError] = useState<string>()
    const lock: ApiKeysPanelLock = submitting ? "busy" : issued ? "issued" : null
    useEffect(() => { onLock?.(lock) }, [lock, onLock])
    // Release the lock when unmounted (closed or section left)
    useEffect(() => () => onLock?.(null), [onLock])

    const errorText = (reason: string) => L.errors[reason as keyof typeof L.errors] ?? L.errors.system_error

    // List columns (values are used for sorting; dates stay ISO and are formatted for display)
    const columns = useMemo<KazamapColumnDef<ApiKeyItem>[]>(() => [
        { id: "label", accessorFn: k => k.label ?? "", header: L.columns.label, size: 170, wrap: true },
        { id: "prefix", accessorFn: k => `${k.prefix}…`, header: L.columns.prefix, size: 110, cellStyle: { fontFamily: "monospace" } },
        // Role pinned to the key (null = the owner's default role)
        { id: "role", accessorFn: k => k.role ?? L.role_default, header: L.columns.role, size: 130 },
        // Whether the key allows writes (simple mode: query tab, effective only while the owner can write too; strict mode: write endpoints)
        {
            id: "sql_write", accessorFn: k => k.sql_write, header: strict ? L.columns.write : L.columns.sql_write, size: 140,
            cell: ({ row }) => row.original.sql_write
                ? <Tooltip title={strict ? L.write_on_hint : L.sql_write_on_hint} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}><Typography variant="body2" component="span" color="warning.main">{L.sql_write_on}</Typography></Tooltip>
                : L.sql_write_off,
        },
        { id: "created_at", accessorFn: k => k.created_at, header: L.columns.created_at, size: 130, cell: ({ row }) => FormatDateTime(row.original.created_at) },
        {
            id: "expires_at", accessorFn: k => k.expires_at ?? "", header: L.columns.expires_at, size: 130,
            cell: ({ row }) => row.original.expires_at ? FormatDateTime(row.original.expires_at) : L.no_expiry,
        },
    ], [L, strict])
    const atLimit = (keys.data?.length ?? 0) >= API_KEY_MAX_PER_USER

    const onCreate = async () => {
        if (submitting || atLimit) { return }
        setSubmitting(true)
        setError(undefined)
        setIssued(null)
        const expires_at = expiresAtOf(expires)
        const res = await create({
            label: label.trim() || undefined, expires_at, sql_write: canWrite && sqlWrite,
            role: showRole && roleValue ? roleValue : undefined,
        })
        setSubmitting(false)
        if (!res.ok) {
            setError(errorText(res.reason))
            return
        }
        setIssued(res.data)
        setLabel("")
        setSqlWrite(false)
        void keys.refetch()
    }

    const onRevoke = async (key: ApiKeyItem) => {
        setError(undefined)
        const name = key.label || `${key.prefix}…`
        if (!await getDialog().confirm(L.revoke_confirm.replace("{name}", name), { okLabel: L.revoke_ok, okProps: { color: "error" } })) { return }
        try {
            await DeleteFirst(`auth/api_key/${encodeURIComponent(key.uid)}`)
            // Hide the raw key shown if it was revoked (on failure it still works, so it stays visible)
            if (issued?.uid === key.uid) { setIssued(null) }
        } catch (e) {
            console.error("[ApiKeys]", "revoke", e)
            setError(errorText(ReasonOf(e)))
        }
        void keys.refetch()
    }

    return (
        <Box sx={{ position: "relative" }}>
            {/* Overlaid on top so the contents do not shift on every reload */}
            {keys.isFetching && <LinearProgress sx={{ position: "absolute", top: 0, left: 0, right: 0 }} />}
            <Stack spacing={2.5} sx={{ pt: 1 }}>
                {/* For the user, the help is the "?" on the My account heading. The description stays for admins viewing another user's keys */}
                {owner && <Typography variant="body2" color="text.secondary">{L.owner.description}</Typography>}
                {!owner && !stopped && <Box><GuideLink guide="mcp" label={L.mcp_guide} /></Box>}
                {keys.isError && <Alert severity="error">{L.load_failed}</Alert>}
                {error && <Alert severity="error" onClose={() => setError(undefined)}>{error}</Alert>}

                {issued && (
                    <Stack spacing={1}>
                        <Typography variant="subtitle2">{L.issued.title}{issued.label ? `${LabelSeparator()}${issued.label}` : ""}</Typography>
                        <IssuedApiKey issued={issued} />
                    </Stack>
                )}

                {stopped && <Alert severity="info" sx={{ whiteSpace: "pre-line" }}>{L.stopped}</Alert>}

                {!owner && !stopped && <Stack spacing={1}>
                    <Typography variant="subtitle2">{L.form.title}</Typography>
                    {atLimit && <Alert severity="info">{L.form.limit.replace("{max}", String(API_KEY_MAX_PER_USER))}</Alert>}
                    <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ alignItems: { sm: "flex-start" } }}>
                        <TextField
                            label={L.form.label}
                            placeholder={L.form.label_hint}
                            value={label}
                            onChange={e => setLabel(e.target.value)}
                            size="small"
                            fullWidth
                            disabled={submitting || atLimit}
                            slotProps={{ htmlInput: { maxLength: API_KEY_LABEL_MAX } }}
                        />
                        <TextField
                            select
                            label={L.form.expires}
                            value={expires}
                            onChange={e => setExpires(e.target.value as ExpiresOption)}
                            size="small"
                            sx={{ minWidth: 140 }}
                            disabled={submitting || atLimit}
                        >
                            {EXPIRES_OPTIONS.map(o => (
                                <MenuItem key={o} value={o}>{L.form.expires_options[o]}</MenuItem>
                            ))}
                        </TextField>
                        {showRole && (
                            <TextField
                                select
                                label={L.form.role}
                                value={roleValue}
                                onChange={e => setRole(e.target.value)}
                                size="small"
                                sx={{ minWidth: 160 }}
                                disabled={submitting || atLimit}
                            >
                                {!authRoles.active && !authRoles.strict && !authRoles.required && <MenuItem value="">{L.form.role_none}</MenuItem>}
                                {roleChoices.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                            </TextField>
                        )}
                        <Button
                            variant="contained"
                            onClick={() => void onCreate()}
                            disabled={submitting || atLimit || !keys.data}
                            startIcon={submitting ? <CircularProgress size={16} color="inherit" /> : undefined}
                            sx={{ flexShrink: 0, height: 40 }}
                        >
                            {L.form.submit}
                        </Button>
                    </Stack>
                    {canWrite && (
                        <Box>
                            <FormControlLabel
                                control={<Checkbox size="small" checked={sqlWrite} onChange={e => setSqlWrite(e.target.checked)} disabled={submitting || atLimit} />}
                                label={strict ? L.form.write : L.form.sql_write}
                            />
                            <Typography variant="caption" color={sqlWrite ? "warning.main" : "text.secondary"} sx={{ display: "block", ml: 4, whiteSpace: "pre-line" }}>
                                {strict ? L.form.write_hint : L.form.sql_write_hint}
                            </Typography>
                        </Box>
                    )}
                </Stack>}

                {keys.data && keys.data.length === 0 && <Typography variant="body2" color="text.secondary">{L.empty}</Typography>}
                {keys.data && keys.data.length > 0 && (
                    <KazamapGrid
                        mode="entity"
                        data={keys.data}
                        columns={columns}
                        getRowId={k => k.uid}
                        rowActions={[{ id: "revoke", label: L.revoke, icon: <Icon.Revoke fontSize="small" />, danger: true, onClick: k => void onRevoke(k) }]}
                        toolbar={false}
                        enableFloatingFilter={false}
                        enableColumnsToolPanel={false}
                        virtualized={false}
                        style={GRID_AUTO_HEIGHT_STYLE}
                        aria-label={owner ? L.owner.title.replace("{name}", owner.name) : L.title}
                    />
                )}
            </Stack>
        </Box>
    )
}

/** Dialog from user management (admin) to view another user's keys. Without owner, your own */
export const ApiKeysDialog = ({ open, onClose, owner }: {
    open: boolean
    onClose: () => void
    owner?: { uid: string, name: string }
}) => {
    const L = useApiKeysLocale()
    // No close while sending. While the raw key is shown, backdrop and Esc do not close it (only the Close button, so it is not lost before copying)
    const [lock, setLock] = useState<ApiKeysPanelLock>(null)
    const close = (_e?: unknown, reason?: "backdropClick" | "escapeKeyDown") => {
        if (lock === "busy" || (lock && reason)) { return }
        onClose()
    }
    return (
        <Dialog open={open} onClose={close} maxWidth="md" fullWidth>
            <DialogTitle>{owner ? L.owner.title.replace("{name}", owner.name) : L.title}</DialogTitle>
            <DialogContent>
                {/* Contents are dropped on close (no raw key or input is kept) */}
                {open && <ApiKeysPanel owner={owner} onLock={setLock} />}
            </DialogContent>
            <DialogActions>
                <Button variant="contained" onClick={() => close()} disabled={lock === "busy"}>{L.close}</Button>
            </DialogActions>
        </Dialog>
    )
}
