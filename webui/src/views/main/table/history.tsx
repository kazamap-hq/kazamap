import UseApiManager from "@_manager/api"
import { useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    Checkbox,
    Chip,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    IconButton,
    LinearProgress,
    ListItemButton,
    MenuItem,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import type { AxiosError } from "axios"
import {
    type RowChangesErrorReason,
    type RowRevertErrorDetail,
    type RowRevertRequest,
    type RowRevertResult,
    ROW_REVERT_INVALID_CODES,
    type RowRevertInvalidCode,
    TABLE_CHANGES_DAYS_DEFAULT,
    TABLE_CHANGES_DAYS_MAX,
    type TableChange,
    type TableChangeKind,
    type TableChanges,
    type TableDetail,
    type TableRowVersion,
    type TableRowVersions,
    type TableVersionDetail,
    type TableVersionHead,
} from "kazamap-shared/types/tables"
import { useMemo, useState } from "react"
import { useFormatDate } from "../common/format_date"
import { useFormatCell } from "../common/format_cell"
import { ApiErrorReportNumber } from "@_components/error_report"

// History tab. For the _live view of an append table; TableView shows it only when versions can be read (append_history.select).
// - Left: the list of changes of the whole table (GET /tables/:uid/changes; the period is required). One row = one version.
// - Right: the versions of the chosen entity (kz_uid; ?key= in the URL) (GET /tables/:uid/rows/:key/versions). Each version shows the diff from the previous one.
// - Each version has View on map (overlays that version's shape and the previous one on the map) and Revert to this version (POST .../revert; a confirmation dialog shows now -> after reverting).
// Versions are referred to by kz_id. Privileges are decided by the API (PG); what is shown or hidden here is only for the UI.

/** Shapes overlaid on the map (GeoJSON, 4326). before is the previous version (gray), after is the chosen one (the selected row's color). seq changes on every press (so the same version is fitted again) */
export interface HistoryOverlay {
    before: unknown | null
    after: unknown | null
    seq: number
}

/** Row key (same shape as keys of GET rows) and kz_uid. The key of an append _live is the single column kz_uid */
export const HistoryKeyOf = (kzUid: string) => JSON.stringify([kzUid])
export const KzUidOfKey = (key: string): string | null => {
    const parsed = _.parseJSON(key)
    return Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === "string" ? parsed[0] : null
}

const DAY_MS = 24 * 60 * 60 * 1000

const styles = {
    root: {
        display: "flex",
        flexDirection: "row",
        height: "100%",
        minWidth: 0,
    },
    pane: {
        flex: "1 1 50%",
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        minHeight: 0,
    },
    bar: {
        display: "flex",
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.375rem 0.5rem",
    },
    list: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
    },
    change: {
        display: "flex",
        flexDirection: "column",
        alignItems: "stretch",
        gap: "0.125rem",
        padding: "0.25rem 0.5rem",
    },
    line: {
        display: "flex",
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "0.375rem",
        minWidth: 0,
    },
    version: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        padding: "0.375rem 0.5rem",
    },
    diff: {
        display: "grid",
        gridTemplateColumns: "minmax(4rem, max-content) 1fr",
        columnGap: "0.75rem",
        rowGap: "0.125rem",
        minWidth: 0,
    },
    value: {
        minWidth: 0,
        overflowWrap: "anywhere",
        whiteSpace: "pre-wrap",
        maxHeight: "4.5em",
        overflow: "hidden",
    },
    center: {
        padding: "1rem",
        textAlign: "center",
    },
    revertGrid: {
        display: "grid",
        gridTemplateColumns: "minmax(4rem, max-content) 1fr 1fr",
        columnGap: "0.75rem",
        rowGap: "0.25rem",
        alignItems: "start",
    },
} satisfies StyleSet

const errorReason = (e: unknown) => (e as AxiosError<{ reason?: string }>)?.response?.data?.reason
const errorStatus = (e: unknown) => (e as AxiosError)?.response?.status
/** Load failures that get a message per reason (same text as loading rows in the grid; others use each place's generic could-not-load message) */
const ACCESS_ERROR_REASONS = ["permission_denied", "role_not_configured", "role_required", "rescan_required"] as const
const useLoadErrorText = () => {
    const { grid: { errors: LG } } = useTableLocale()
    return (e: unknown, fallback: string) => {
        const reason = errorReason(e)
        return reason && (ACCESS_ERROR_REASONS as readonly string[]).includes(reason) ? LG[reason as typeof ACCESS_ERROR_REASONS[number]] : fallback
    }
}
const shouldRetry = (count: number, e: unknown) => {
    const status = errorStatus(e)
    return count < 1 && !(status && status >= 400 && status < 500)
}

/** Value of <input type="date"> (a local date) */
const toDateInput = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
const fromDateInput = (v: string): Date | null => {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00`) : null
    return d && !Number.isNaN(d.getTime()) ? d : null
}

/** Chip for the kind of version (a version added by a revert also gets Revert) */
const KIND_COLORS: Record<TableChangeKind, "success" | "default" | "error" | "info"> = { insert: "success", update: "default", delete: "error", restore: "info" }
const KindChips = ({ kind, reverted }: { kind: TableChangeKind; reverted: boolean }) => {
    const { history: L } = useTableLocale()
    return (
        <>
            <Chip size="small" variant="outlined" color={KIND_COLORS[kind]} label={L.kinds[kind]} sx={{ height: 18, fontSize: "0.6875rem" }} />
            {reverted && <Chip size="small" variant="outlined" color="warning" label={L.kinds.revert} sx={{ height: 18, fontSize: "0.6875rem" }} />}
        </>
    )
}

const useUserLabel = () => {
    const { history: L } = useTableLocale()
    return (h: TableVersionHead) => h.created_user_name ?? (h.created_user_uid ? h.created_user_uid.trim() : L.unknown_user)
}

/** All values of one version (GET /tables/:uid/versions/:kz_id). A version never changes, so it is not refetched */
const versionQuery = (Get: ReturnType<typeof UseApiManager>["GetFirst"], uid: string, kzId: string) => ({
    queryKey: ["table_version", uid, kzId],
    queryFn: () => Get<TableVersionDetail>(`tables/${encodeURIComponent(uid)}/versions/${encodeURIComponent(kzId)}`).then(r => r ?? null),
    staleTime: Infinity,
    retry: shouldRetry,
})

// ---- List of changes ----

const Changes = ({ detail, enabled, entity, onEntityChange }: {
    detail: TableDetail
    enabled: boolean
    entity: string | null
    onEntityChange: (kzUid: string) => void
}) => {
    const { history: { changes: L } } = useTableLocale()
    const { GetFirst } = UseApiManager()
    const formatDate = useFormatDate()
    const userLabel = useUserLabel()
    const loadErrorText = useLoadErrorText()
    const uid = detail.uid

    // The period is kept as local dates, and the request goes from 0:00 of the start day to 0:00 of the day after the end day (the default is TABLE_CHANGES_DAYS_DEFAULT days up to today)
    const [since, setSince] = useState(() => toDateInput(new Date(Date.now() - (TABLE_CHANGES_DAYS_DEFAULT - 1) * DAY_MS)))
    const [until, setUntil] = useState(() => toDateInput(new Date()))
    const [user, setUser] = useState("")
    const [deletedOnly, setDeletedOnly] = useState(false)
    const period = useMemo(() => {
        const s = fromDateInput(since)
        const u = fromDateInput(until)
        if (!s || !u) { return null }
        const end = new Date(u.getFullYear(), u.getMonth(), u.getDate() + 1)
        // Count days rounded, so a one-hour shift at a daylight saving change still passes
        return s.getTime() < end.getTime() && Math.round((end.getTime() - s.getTime()) / DAY_MS) <= TABLE_CHANGES_DAYS_MAX
            ? { since: s.toISOString(), until: end.toISOString() }
            : null
    }, [since, until])

    // Refetched by the grid's refresh button, saving and revert (invalidate of ['table', uid])
    const query = useInfiniteQuery({
        queryKey: ["table", uid, "changes", period?.since, period?.until, user, deletedOnly],
        queryFn: ({ pageParam }) => GetFirst<TableChanges>(`tables/${encodeURIComponent(uid)}/changes`, _.pickBy({
            since: period!.since,
            until: period!.until,
            user: user || undefined,
            deleted_only: deletedOnly ? "1" : undefined,
            before: pageParam ?? undefined,
        }, v => v !== undefined)).then(r => r ?? null),
        initialPageParam: null as string | null,
        getNextPageParam: last => last?.next ?? undefined,
        enabled: enabled && !!period,
        retry: shouldRetry,
    })
    const rows = useMemo(() => (query.data?.pages ?? []).flatMap(p => p?.changes ?? []), [query.data])

    // Choices of the author filter are the people who appeared in the loaded list (kept while filtering)
    const [users, setUsers] = useState<Record<string, string>>({})
    const found = rows.filter(r => r.created_user_uid && !(r.created_user_uid in users))
    if (found.length) {
        // State update during render (comparing with the previous value; React's recommended pattern that avoids an effect)
        setUsers({ ...users, ...Object.fromEntries(found.map(r => [r.created_user_uid!, userLabel(r)])) })
    }

    const reason = errorReason(query.error)
    const errorText = !period ? L.invalid_period.replace("{n}", String(TABLE_CHANGES_DAYS_MAX))
        : !query.isError ? null
            : reason === "invalid_period" ? L.invalid_period.replace("{n}", String(TABLE_CHANGES_DAYS_MAX))
                : reason === "statement_timeout" ? L.timeout
                    : loadErrorText(query.error, L.load_failed)
    const dateSx = { width: 150, "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }

    return (
        <Box style={styles.pane} sx={{ borderRight: 1, borderColor: "divider" }}>
            <Box style={styles.bar} sx={{ borderBottom: 1, borderColor: "divider" }}>
                <TextField type="date" size="small" label={L.since} value={since} onChange={e => setSince(e.target.value)} slotProps={{ inputLabel: { shrink: true } }} sx={dateSx} />
                <TextField type="date" size="small" label={L.until} value={until} onChange={e => setUntil(e.target.value)} slotProps={{ inputLabel: { shrink: true } }} sx={dateSx} />
                <TextField
                    select size="small" label={L.user} value={user} onChange={e => setUser(e.target.value)}
                    slotProps={{ inputLabel: { shrink: true }, select: { displayEmpty: true } }}
                    sx={{ minWidth: 120, "& .MuiSelect-select": { py: 0.5, fontSize: "0.8125rem" } }}
                >
                    <MenuItem value="">{L.user_all}</MenuItem>
                    {Object.entries(users).map(([k, name]) => <MenuItem key={k} value={k}>{name}</MenuItem>)}
                </TextField>
                <FormControlLabel
                    control={<Checkbox size="small" checked={deletedOnly} onChange={e => setDeletedOnly(e.target.checked)} sx={{ py: 0 }} />}
                    label={<Typography variant="caption">{L.deleted_only}</Typography>}
                    sx={{ mx: 0 }}
                />
                <Tooltip title={L.reload}>
                    <span>
                        <IconButton size="small" onClick={() => void query.refetch()} disabled={!period || query.isFetching}>
                            <Icon.Reload fontSize="small" />
                        </IconButton>
                    </span>
                </Tooltip>
            </Box>
            {query.isFetching && <LinearProgress />}
            {errorText && <Alert severity={period && reason === "statement_timeout" ? "warning" : "error"} sx={{ borderRadius: 0, py: 0 }}>{errorText}</Alert>}
            {detail.append_history && !detail.append_history.created_at_index && <Alert severity="info" sx={{ borderRadius: 0, py: 0, whiteSpace: "pre-line" }}>{L.no_index}</Alert>}
            <Box style={styles.list}>
                {query.isSuccess && rows.length === 0 && (
                    <Typography variant="body2" style={styles.center} sx={{ color: "text.secondary" }}>{L.empty}</Typography>
                )}
                {rows.map((c: TableChange) => (
                    <ListItemButton
                        key={c.kz_id}
                        selected={c.kz_uid === entity}
                        onClick={() => onEntityChange(c.kz_uid)}
                        style={styles.change}
                        sx={{ borderBottom: 1, borderColor: "divider" }}
                    >
                        <Box style={styles.line}>
                            <Typography variant="caption" sx={{ fontVariantNumeric: "tabular-nums" }}>{formatDate(c.kz_created_at)}</Typography>
                            <KindChips kind={c.kind} reverted={!!c.reverted_from_kz_id} />
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>{userLabel(c)}</Typography>
                        </Box>
                        <Box style={styles.line}>
                            <Typography variant="caption" noWrap sx={{ color: "text.secondary", fontFamily: "monospace" }}>{c.kz_uid}</Typography>
                            {!_.isEmpty(c.changed) && <Typography variant="caption" noWrap>{c.changed!.join(", ")}</Typography>}
                        </Box>
                    </ListItemButton>
                ))}
                {query.hasNextPage && (
                    <Box style={styles.center}>
                        <Button size="small" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>{L.more}</Button>
                    </Box>
                )}
            </Box>
        </Box>
    )
}

// ---- Revert confirmation (shows the now -> after-revert diff before writing) ----

const REVERT_ERROR_REASONS = ["conflict", "permission_denied", "locked", "role_required"] as const

const RevertDialog = ({ uid, entity, to, latestKzId, pending, onClose, onDone, onConflict }: {
    uid: string
    entity: string
    /** Version to revert to */
    to: TableRowVersion
    /** Latest version seen on the screen (the base of the revert) */
    latestKzId: string
    /** Number of pending direct edits (discarded when the revert succeeds; reverting refetches the grid, so the pending old values would no longer match) */
    pending: number
    onClose: () => void
    onDone: (result: RowRevertResult) => void
    /** Someone else's change came in first (reread the versions) */
    onConflict: () => void
}) => {
    const formatCell = useFormatCell()
    const { history: { revert: L } } = useTableLocale()
    const { GetFirst, Post } = UseApiManager()
    const formatDate = useFormatDate()
    const loadErrorText = useLoadErrorText()
    const target = useQuery(versionQuery(GetFirst, uid, to.kz_id))
    const latest = useQuery(versionQuery(GetFirst, uid, latestKzId))
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    // API error when it could not be reverted (for a 5xx, shows the report number)
    const [failure, setFailure] = useState<unknown>(null)

    // Values are compared in JSON form (geometry as a summary plus GeoJSON; for a shape with too many vertices, only the summary)
    const diff = useMemo(() => {
        if (!target.data || !latest.data) { return null }
        const now = new Map(latest.data.columns.map((c, i) => [c, latest.data!.values[i]]))
        return target.data.columns
            .map((c, i) => ({ column: c, now: now.get(c), after: target.data!.values[i] }))
            .filter(d => JSON.stringify(d.now ?? null) !== JSON.stringify(d.after ?? null))
    }, [target.data, latest.data])
    const failed = target.isError || latest.isError || target.data === null || latest.data === null

    const submit = async () => {
        setSubmitting(true)
        setError(null)
        setFailure(null)
        try {
            const res = await Post<{ rows?: RowRevertResult[]; reason?: RowChangesErrorReason | "role_required"; message?: string; detail?: RowRevertErrorDetail }, true>(
                `tables/${encodeURIComponent(uid)}/rows/${encodeURIComponent(HistoryKeyOf(entity))}/revert`,
                { to: to.kz_id, base: latestKzId } satisfies RowRevertRequest,
                { responseRaw: true, validateStatus: s => s < 500 },
            )
            const body = res.data
            if (res.status === 200 && body?.rows?.[0]) {
                onDone(body.rows[0])
                return
            }
            const code = body?.reason === "invalid_revert" && body.detail && "code" in body.detail ? body.detail.code : null
            const known = code && (ROW_REVERT_INVALID_CODES as readonly string[]).includes(code) ? L.errors[code as RowRevertInvalidCode]
                : (REVERT_ERROR_REASONS as readonly string[]).includes(body?.reason ?? "") ? L.errors[body!.reason as typeof REVERT_ERROR_REASONS[number]]
                    : null
            // For an unknown failure (a constraint violation, for example), also show PG's message
            setError(known ?? [L.errors.failed, body?.message].filter(Boolean).join("\n"))
            if (body?.reason === "conflict") { onConflict() }
        } catch (e) {
            console.error("[TABLE_HISTORY]", "revert failed", e)
            setError(L.errors.failed)
            setFailure(e)
        } finally {
            setSubmitting(false)
        }
    }

    return (
        <Dialog open onClose={submitting ? undefined : onClose} maxWidth="md" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title}</DialogTitle>
            <DialogContent>
                <Typography variant="body2" sx={{ mb: 1 }}>{L.description.replace("{at}", formatDate(to.kz_created_at))}</Typography>
                {(target.isFetching || latest.isFetching) && <LinearProgress />}
                {failed && <Alert severity="error" sx={{ py: 0 }}>{loadErrorText(target.error ?? latest.error, L.load_failed)}</Alert>}
                {pending > 0 && <Alert severity="warning" sx={{ py: 0, mb: 1 }}>{L.discard_pending.replace("{n}", String(pending))}</Alert>}
                {!failed && !diff && <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.loading}</Typography>}
                {latest.data?.kz_deleted_at && <Alert severity="info" sx={{ py: 0, mb: 1 }}>{L.restores}</Alert>}
                {/* If the latest is a deleted version, reverting is meaningful even with equal values (the deleted row comes back). The "no difference" text would not fit, so the sentences are split */}
                {diff && diff.length === 0 && <Typography variant="body2" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{latest.data?.kz_deleted_at ? L.same_deleted : L.same}</Typography>}
                {diff && diff.length > 0 && (
                    <Box style={styles.revertGrid}>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.column}</Typography>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.now}</Typography>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.after}</Typography>
                        {diff.flatMap(d => [
                            <Typography key={`${d.column}:c`} variant="caption" sx={{ fontFamily: "monospace" }}>{d.column}</Typography>,
                            <Typography key={`${d.column}:n`} variant="caption" style={styles.value} sx={{ color: "text.secondary" }}>{formatCell(d.now)}</Typography>,
                            <Typography key={`${d.column}:a`} variant="caption" style={styles.value}>{formatCell(d.after)}</Typography>,
                        ])}
                    </Box>
                )}
                {error && <Alert severity="error" sx={{ py: 0, mt: 1, whiteSpace: "pre-line" }}>{error}<ApiErrorReportNumber error={failure} /></Alert>}
            </DialogContent>
            <DialogActions>
                <Button size="small" onClick={onClose} disabled={submitting}>{L.cancel}</Button>
                <Button size="small" variant="contained" color="warning" onClick={() => void submit()} disabled={submitting || !diff}
                    startIcon={submitting ? <CircularProgress size={12} color="inherit" /> : <Icon.RevertToVersion fontSize="small" />}>
                    {pending > 0 ? L.submit_discard : L.submit}
                </Button>
            </DialogActions>
        </Dialog>
    )
}

// ---- Versions of one entity ----

const Versions = ({ detail, enabled, entity, onClose, canRevert, pending, onOverlayChange, onReverted }: {
    detail: TableDetail
    enabled: boolean
    entity: string | null
    onClose: () => void
    canRevert: boolean
    pending: number
    onOverlayChange: (overlay: HistoryOverlay | null) => void
    onReverted: () => void
}) => {
    const formatCell = useFormatCell()
    const { history: LH } = useTableLocale()
    const L = LH.versions
    const { GetFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const formatDate = useFormatDate()
    const userLabel = useUserLabel()
    const loadErrorText = useLoadErrorText()
    const uid = detail.uid

    // A 404 (versions cannot be read, or the entity does not exist) gives null (not found) instead of throwing
    const query = useInfiniteQuery({
        queryKey: ["table", uid, "versions", entity],
        queryFn: ({ pageParam }) => GetFirst<TableRowVersions>(
            `tables/${encodeURIComponent(uid)}/rows/${encodeURIComponent(HistoryKeyOf(entity!))}/versions`,
            pageParam ? { before: pageParam } : undefined,
        ).then(r => r ?? null, (e: unknown) => {
            if (errorStatus(e) === 404) { return null }
            throw e
        }),
        initialPageParam: null as string | null,
        getNextPageParam: last => last?.next ?? undefined,
        enabled: enabled && !!entity,
        retry: shouldRetry,
    })
    const first = query.data?.pages[0]
    const columns = useMemo(() => first?.columns ?? [], [first])
    const latestKzId = first?.latest_kz_id ?? null
    const versions = useMemo(() => (query.data?.pages ?? []).flatMap(p => p?.versions ?? []), [query.data])
    const byId = useMemo(() => new Map(versions.map(v => [v.kz_id, v])), [versions])
    const geomColumns = useMemo(() => (detail.geom_columns ?? []).map(g => g.name).filter(n => columns.includes(n)), [detail.geom_columns, columns])

    const [reverting, setReverting] = useState<TableRowVersion | null>(null)
    const [notice, setNotice] = useState<{ severity: "success" | "info" | "error"; text: string } | null>(null)
    const [shown, setShown] = useState<{ kzId: string; seq: number } | null>(null)
    const [mapLoading, setMapLoading] = useState<string | null>(null)

    /** Overlays that version's shape (and the previous version's shape if it changed) on the map. A deleted version shows the shape before it was removed, in gray */
    const showOnMap = async (v: TableRowVersion, prev: TableRowVersion | undefined) => {
        const column = geomColumns.find(c => v.changed?.includes(c)) ?? _.first(geomColumns)
        if (!column) { return }
        setMapLoading(v.kz_id)
        setNotice(null)
        try {
            const geojsonOf = async (kzId: string) => {
                const d = await queryClient.fetchQuery(versionQuery(GetFirst, uid, kzId))
                const value = d?.values[d.columns.indexOf(column)] as { geojson?: unknown } | null | undefined
                return value?.geojson ?? null
            }
            const own = await geojsonOf(v.kz_id)
            const before = v.kz_deleted_at ? own : prev && v.changed?.includes(column) ? await geojsonOf(prev.kz_id) : null
            const after = v.kz_deleted_at ? null : own
            if (!before && !after) {
                setNotice({ severity: "info", text: L.map_no_geom })
                onOverlayChange(null)
                setShown(null)
                return
            }
            const seq = (shown?.seq ?? 0) + 1
            setShown({ kzId: v.kz_id, seq })
            onOverlayChange({ before, after, seq })
        } catch (e) {
            console.warn("[TABLE_HISTORY]", "version geometry failed", e)
            setNotice({ severity: "error", text: L.map_failed })
        } finally {
            setMapLoading(null)
        }
    }

    const close = () => {
        onOverlayChange(null)
        setShown(null)
        setNotice(null)
        onClose()
    }

    return (
        <Box style={styles.pane}>
            <Box style={styles.bar} sx={{ borderBottom: 1, borderColor: "divider", minHeight: 40 }}>
                <Typography variant="subtitle2">{L.title}</Typography>
                {entity && <Typography variant="caption" noWrap sx={{ color: "text.secondary", fontFamily: "monospace", flex: 1 }}>{entity}</Typography>}
                {entity && (
                    <IconButton size="small" onClick={close} aria-label={L.close} sx={{ marginInlineStart: "auto" }}>
                        <Icon.Close fontSize="small" />
                    </IconButton>
                )}
            </Box>
            {query.isFetching && <LinearProgress />}
            {query.isError && <Alert severity="error" sx={{ borderRadius: 0, py: 0 }}>{loadErrorText(query.error, L.load_failed)}</Alert>}
            {notice && <Alert severity={notice.severity} sx={{ borderRadius: 0, py: 0 }} onClose={() => setNotice(null)}>{notice.text}</Alert>}
            <Box style={styles.list}>
                {!entity && <Typography variant="body2" style={styles.center} sx={{ color: "text.secondary" }}>{L.choose}</Typography>}
                {entity && query.isSuccess && versions.length === 0 && (
                    <Typography variant="body2" style={styles.center} sx={{ color: "text.secondary" }}>{L.empty}</Typography>
                )}
                {versions.map((v, i) => {
                    // Newest first, so the next older version is i + 1 (absent if the rest has not been loaded; changed is decided by the API reading one extra)
                    const prev = versions[i + 1]
                    const kind: TableChangeKind = v.changed === null ? "insert" : v.kz_deleted_at ? "delete" : prev?.kz_deleted_at ? "restore" : "update"
                    const from = v.reverted_from_kz_id ? byId.get(v.reverted_from_kz_id) : undefined
                    const valueOf = (ver: TableRowVersion, column: string) => ver.values[columns.indexOf(column)]
                    // The first version shows all columns that have a value; others show only changed columns (before -> after)
                    const shownColumns = v.changed === null ? columns.filter(c => valueOf(v, c) !== null) : v.changed
                    const isLatest = v.kz_id === latestKzId
                    return (
                        <Box key={v.kz_id} style={styles.version} sx={{ borderBottom: 1, borderColor: "divider", ...(shown?.kzId === v.kz_id ? { bgcolor: "action.selected" } : {}) }}>
                            <Box style={styles.line}>
                                <Typography variant="caption" sx={{ fontVariantNumeric: "tabular-nums", fontWeight: 600 }}>{formatDate(v.kz_created_at)}</Typography>
                                <KindChips kind={kind} reverted={!!v.reverted_from_kz_id} />
                                {isLatest && <Chip size="small" color="primary" label={L.latest} sx={{ height: 18, fontSize: "0.6875rem" }} />}
                                <Typography variant="caption" sx={{ color: "text.secondary" }}>{userLabel(v)}</Typography>
                            </Box>
                            {v.reverted_from_kz_id && (
                                <Typography variant="caption" sx={{ color: "warning.main" }}>
                                    {from ? L.reverted_from.replace("{at}", formatDate(from.kz_created_at)) : L.reverted_from_unknown}
                                </Typography>
                            )}
                            {v.kz_deleted_at
                                ? <Typography variant="caption" sx={{ color: "error.main" }}>{L.deleted}</Typography>
                                : (
                                    <>
                                        {v.changed === null && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.first}</Typography>}
                                        {v.changed !== null && shownColumns.length === 0 && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.no_change}</Typography>}
                                        {shownColumns.length > 0 && (
                                            <Box style={styles.diff}>
                                                {shownColumns.flatMap(c => [
                                                    <Typography key={`${c}:c`} variant="caption" sx={{ color: "text.secondary", fontFamily: "monospace" }}>{c}</Typography>,
                                                    <Typography key={`${c}:v`} variant="caption" style={styles.value}>
                                                        {v.changed !== null && prev && (
                                                            <Box component="span" sx={{ color: "text.disabled" }}>{`${formatCell(valueOf(prev, c))} → `}</Box>
                                                        )}
                                                        {formatCell(valueOf(v, c))}
                                                    </Typography>,
                                                ])}
                                            </Box>
                                        )}
                                    </>
                                )}
                            <Box style={styles.line}>
                                {geomColumns.length > 0 && (
                                    <Tooltip title={L.map_hint}>
                                        <span>
                                            <Button size="small" startIcon={mapLoading === v.kz_id ? <CircularProgress size={12} /> : <Icon.Map fontSize="small" />}
                                                onClick={() => void showOnMap(v, prev)} disabled={mapLoading !== null} sx={{ py: 0 }}>
                                                {L.show_on_map}
                                            </Button>
                                        </span>
                                    </Tooltip>
                                )}
                                {canRevert && latestKzId && !isLatest && !v.kz_deleted_at && (
                                    <Button size="small" color="warning" startIcon={<Icon.RevertToVersion fontSize="small" />} onClick={() => setReverting(v)} sx={{ py: 0 }}>
                                        {L.revert}
                                    </Button>
                                )}
                            </Box>
                        </Box>
                    )
                })}
                {query.hasNextPage && (
                    <Box style={styles.center}>
                        <Button size="small" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>{L.more}</Button>
                    </Box>
                )}
            </Box>
            {reverting && entity && latestKzId && (
                <RevertDialog
                    uid={uid}
                    entity={entity}
                    to={reverting}
                    latestKzId={latestKzId}
                    pending={pending}
                    onClose={() => setReverting(null)}
                    onConflict={() => void query.refetch()}
                    onDone={() => {
                        setNotice({ severity: "success", text: LH.revert.done.replace("{at}", formatDate(reverting.kz_created_at)) })
                        setReverting(null)
                        // The shape overlaid on the map is from before the revert, so remove it. TableView refetches versions, the list of changes, the grid and the map tiles (same as after saving an edit)
                        onOverlayChange(null)
                        setShown(null)
                        onReverted()
                    }}
                />
            )}
        </Box>
    )
}

/**
 * History tab.
 * entity: the open entity (kz_uid; ?key= in the URL). active: whether the tab is selected (data is fetched when it is first opened)
 */
export const TableHistory = ({ detail, active, entity, onEntityChange, canRevert, pending, onOverlayChange, onReverted }: {
    detail: TableDetail
    active: boolean
    entity: string | null
    onEntityChange: (kzUid: string | null) => void
    /** Whether reverting is allowed (same privilege as editing; for the UI. PG makes the final decision) */
    canRevert: boolean
    /** Number of pending direct edits (if any remain, the confirmation dialog says they are discarded) */
    pending: number
    onOverlayChange: (overlay: HistoryOverlay | null) => void
    /** After a revert (discard pending edits, refetch rows, map tiles and versions) */
    onReverted: () => void
}) => {
    // Once opened, stay enabled (do not refetch when leaving the tab)
    const [enabled, setEnabled] = useState(active)
    if (active && !enabled) {
        // State update during render (comparing with the previous value; React's recommended pattern that avoids an effect)
        setEnabled(true)
    }
    return (
        <Box style={styles.root}>
            <Changes detail={detail} enabled={enabled} entity={entity} onEntityChange={onEntityChange} />
            <Versions
                // When the entity changes, drop the notice shown and the marker of the version overlaid on the map
                key={entity ?? ""}
                detail={detail}
                enabled={enabled}
                entity={entity}
                onClose={() => onEntityChange(null)}
                canRevert={canRevert}
                pending={pending}
                onOverlayChange={onOverlayChange}
                onReverted={onReverted}
            />
        </Box>
    )
}
