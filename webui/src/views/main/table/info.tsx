import { GRID_AUTO_HEIGHT_STYLE } from "@_components/grid_styles"
import { GuideLink } from "@_components/guide"
import UseApiManager from "@_manager/api"
import { useImportLocale, useMainLocale, useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { KazamapGrid, type KazamapColumnDef } from "@kazamap/grid"
import * as Icon from "@_resources/icons"
import { GeomKindIcon } from "../common/geom_avatar"
import {
    Alert,
    Autocomplete,
    Box,
    Button,
    Chip,
    CircularProgress,
    FormControlLabel,
    IconButton,
    LinearProgress,
    Stack,
    Switch,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import { ColumnLabelsOf, ParseKzComment, ParseKzSchemaGroup } from "kazamap-shared/helpers/kz_comment"
import {
    ColumnFiltersOf,
    TABLE_GROUP_MAX_LENGTH,
    TABLE_KEY_COLUMNS_MAX,
    TABLE_LABEL_MAX_LENGTH,
    TABLE_TAGS_MAX,
    TABLE_TAG_MAX_LENGTH,
    type TableColumn,
    type TableColumnFilterKind,
    type TableDetail,
    type TableGeomColumn,
    type TableHistoryEntry,
    type TableListItem,
    type TableMetaUpdate,
    type TablePrivileges,
    type TableType,
} from "kazamap-shared/types/tables"
import { IMPORT_LIVE_SUFFIX, ImportCodeJoinMasterOf, ImportSourceMetaOf } from "kazamap-shared/types/import"
import { type ReactNode, lazy, Suspense, useMemo, useState } from "react"
import { type MetaMessage, useColumnHeaders, useSaveTableMeta } from "./column_label"
import { ColumnLabelDialog } from "./column_label_dialog"
import { useFormatDate } from "../common/format_date"
import { TableStatusChips } from "../panels"
import { Paren } from "@_locales/punct"

// The screen to add a geometry later uses DuckDB-WASM, so it is loaded when opened (same as the import screen)
const AddGeometryDialog = lazy(() => import("../import/add_geometry").then(m => ({ default: m.AddGeometryDialog })))
const TableImportSection = lazy(() => import("../import/table_sync").then(m => ({ default: m.TableImportSection })))
const CreateTableDialog = lazy(() => import("../import/create_table").then(m => ({ default: m.CreateTableDialog })))
const SplitTableDialog = lazy(() => import("../import/split_table").then(m => ({ default: m.SplitTableDialog })))
const TableSourceSection = lazy(() => import("../import/table_source").then(m => ({ default: m.TableSourceSection })))
const TableMasterSourceSection = lazy(() => import("../import/table_source").then(m => ({ default: m.TableMasterSourceSection })))

// Info tab. Shows columns, PK, geometry columns, privileges, estimated rows and the update history,
// and edits the display settings (key_columns, hidden columns, tags, display name, group and column display names).
// A table that was imported (type = 'kazamap') gets Add geometry and Decide SRID.

/** table_type for which key_columns can be specified (same as the API's KEY_COLUMNS_TABLE_TYPES) */
const KEY_COLUMNS_TABLE_TYPES: TableType[] = ["view"]
const PRIVILEGE_KEYS: (keyof TablePrivileges)[] = ["select", "insert", "update", "delete"]
const COLUMN_PRIVILEGES = [["select", "S"], ["insert", "I"], ["update", "U"]] as const
/** Row height of the column and geometry column lists (the info tab shows them compactly) */
const INFO_ROW_HEIGHT = 28

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "1.25rem",
        padding: "0.75rem 1rem 1.5rem",
        maxWidth: "1200px",
    },
    section: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        minWidth: 0,
    },
    grid: {
        display: "grid",
        gridTemplateColumns: "max-content 1fr",
        columnGap: "1rem",
        rowGap: "0.375rem",
        alignItems: "center",
    },
    inline: {
        display: "flex",
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "0.375rem",
    },
    actions: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.5rem",
    },
    nameCell: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.25rem",
        whiteSpace: "nowrap",
    },
    historyItem: {
        display: "flex",
        flexDirection: "column",
        gap: "0.125rem",
        padding: "0.375rem 0",
    },
} satisfies StyleSet

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
    <Box component="section" style={styles.section}>
        <Typography variant="subtitle2" sx={{ fontWeight: 600, borderBottom: 1, borderColor: "divider", pb: 0.25 }}>{title}</Typography>
        {children}
    </Box>
)

const Label = ({ children }: { children: ReactNode }) => (
    <Typography variant="caption" sx={{ color: "text.secondary" }}>{children}</Typography>
)

const Roles = ({ roles, empty }: { roles: string[] | null | undefined; empty: string }) => (
    <Box style={styles.inline}>
        {_.isEmpty(roles)
            ? <Typography variant="body2" sx={{ color: "text.disabled" }}>{empty}</Typography>
            : roles!.map(r => (
                <Chip key={r} size="small" variant="outlined" label={r} icon={r === "PUBLIC" ? <Icon.PublicRole /> : undefined} />
            ))}
    </Box>
)

const Allowed = ({ ok, label }: { ok: boolean; label: string }) => (
    <Chip
        size="small"
        variant="outlined"
        color={ok ? "success" : "default"}
        icon={ok ? <Icon.Done /> : <Icon.NotAllowed />}
        label={label}
        sx={{ opacity: ok ? 1 : 0.6 }}
    />
)

const keyColumnsOf = (properties: Record<string, unknown> | null): string[] => {
    const v = properties?.key_columns
    return Array.isArray(v) ? v.filter(_.isString) : []
}

const quoteIdent = (s: string) => `"${s.replaceAll('"', '""')}"`

/** String value of properties (label, group). Empty string if absent (the value of the draft's field) */
const textProp = (properties: Record<string, unknown> | null, key: string): string => {
    const v = properties?.[key]
    return typeof v === "string" ? v : ""
}

/**
 * Editor of the display settings. The draft is built from detail, so the parent rebuilds it with key={detail.updated_at}
 * (when updated_at changes by saving or a scan, the draft is rebuilt with the latest values; no effect is used to sync state).
 * The parent holds the message so it does not disappear on rebuild
 */
const MetaEditor = ({ detail, message, setMessage }: {
    detail: TableDetail
    message: MetaMessage | undefined
    setMessage: (m: MetaMessage | undefined) => void
}) => {
    const { info: L } = useTableLocale()
    const queryClient = useQueryClient()
    const save = useSaveTableMeta(detail)

    const initial = useMemo(() => ({
        is_hidden: detail.is_hidden === true,
        tags: detail.tags ?? [],
        key_columns: keyColumnsOf(detail.properties),
        label: textProp(detail.properties, "label"),
        group: textProp(detail.properties, "group"),
    }), [detail])
    const [draft, setDraft] = useState(initial)
    const [saving, setSaving] = useState(false)

    const canEdit = detail.can_edit_meta
    const keyColumnsEditable = KEY_COLUMNS_TABLE_TYPES.includes(detail.table_type)
    const columnNames = useMemo(() => (detail.columns ?? []).map(c => c.name), [detail.columns])
    // Tag candidates come from the list cache (the list is always opened first, but if not, there are no candidates)
    const allTags = useMemo(() => {
        const list = queryClient.getQueryData<TableListItem[]>(["tables"]) ?? []
        return _.sortBy(_.uniq(_.flatMap(list, t => t.tags ?? [])))
    }, [queryClient])
    // Group candidates also come from the list cache (to make it easy to use the same name as other tables)
    const allGroups = useMemo(() => {
        const list = queryClient.getQueryData<TableListItem[]>(["tables"]) ?? []
        return _.uniq(list.map(t => t.display_group).filter(_.isString)).sort((a, b) => a.localeCompare(b))
    }, [queryClient])
    // Value when the alias is emptied (kz[group,name] in the comment, kz[group] in the schema)
    const fromComment = useMemo(() => {
        const parsed = ParseKzComment(detail.comment)
        return { label: parsed.name, group: parsed.group ?? ParseKzSchemaGroup(detail.schema_comment) }
    }, [detail.comment, detail.schema_comment])

    const changed = {
        is_hidden: draft.is_hidden !== initial.is_hidden,
        tags: !_.isEqual(draft.tags, initial.tags),
        key_columns: !_.isEqual(draft.key_columns, initial.key_columns),
        label: draft.label.trim() !== initial.label.trim(),
        group: draft.group.trim() !== initial.group.trim(),
    }
    const dirty = Object.values(changed).some(Boolean)

    const onSave = async () => {
        // Send only changed items (partial update). An empty display name or group is removed (goes back to the comment's value)
        const body: Omit<TableMetaUpdate, "base_updated_at"> = {}
        if (changed.is_hidden) body.is_hidden = draft.is_hidden
        if (changed.tags) body.tags = draft.tags
        if (changed.key_columns) body.key_columns = _.isEmpty(draft.key_columns) ? null : draft.key_columns
        if (changed.label) body.label = draft.label.trim() || null
        if (changed.group) body.group = draft.group.trim() || null
        setSaving(true)
        setMessage(undefined)
        const res = await save(body)
        setSaving(false)
        setMessage(res.ok ? { severity: "success", text: L.meta.saved } : res.message)
    }

    return (
        <Section title={L.sections.meta}>
            {!canEdit && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.meta.readonly}</Typography>}
            <Box style={styles.grid}>
                <Label>{L.meta.label}</Label>
                <TextField
                    size="small"
                    value={draft.label}
                    disabled={!canEdit || saving}
                    placeholder={fromComment.label ?? detail.table_name}
                    onChange={e => setDraft(d => ({ ...d, label: e.target.value }))}
                    helperText={fromComment.label ? `${L.meta.label_hint}${Paren(L.meta.label_from_comment.replace("{value}", fromComment.label))}` : L.meta.label_hint}
                    slotProps={{ htmlInput: { maxLength: TABLE_LABEL_MAX_LENGTH } }}
                    sx={{ maxWidth: 560 }}
                />

                <Label>{L.meta.group}</Label>
                <Autocomplete
                    freeSolo
                    size="small"
                    options={allGroups}
                    inputValue={draft.group}
                    disabled={!canEdit || saving}
                    onInputChange={(_e, v) => setDraft(d => ({ ...d, group: v.slice(0, TABLE_GROUP_MAX_LENGTH) }))}
                    renderInput={params => (
                        <TextField
                            {...params}
                            placeholder={fromComment.group ?? undefined}
                            helperText={fromComment.group ? `${L.meta.group_hint}${Paren(L.meta.group_from_comment.replace("{value}", fromComment.group))}` : L.meta.group_hint}
                        />
                    )}
                    sx={{ maxWidth: 560 }}
                />
                <Box />
                <Box><GuideLink guide="table-display-names" section="3" label={L.meta.comment_guide} /></Box>

                <Label>{L.meta.hidden}</Label>
                <FormControlLabel
                    sx={{ m: 0, justifySelf: "start" }}
                    control={<Switch size="small" checked={draft.is_hidden} disabled={!canEdit || saving}
                        onChange={e => setDraft(d => ({ ...d, is_hidden: e.target.checked }))} />}
                    label={<Typography variant="caption" sx={{ color: "text.secondary" }}>{L.meta.hidden_hint}</Typography>}
                />

                <Label>{L.meta.tags}</Label>
                <Autocomplete
                    multiple
                    freeSolo
                    size="small"
                    options={allTags}
                    value={draft.tags}
                    disabled={!canEdit || saving}
                    // Trim spaces, and drop empty, too long and duplicate ones (the API validates the same way)
                    onChange={(_e, v) => setDraft(d => ({
                        ...d,
                        tags: _.uniq(v.map(t => t.trim()).filter(t => t && t.length <= TABLE_TAG_MAX_LENGTH)).slice(0, TABLE_TAGS_MAX),
                    }))}
                    renderInput={params => <TextField {...params} placeholder={canEdit ? L.meta.tags_placeholder : undefined} />}
                    sx={{ maxWidth: 560 }}
                />

                {keyColumnsEditable && (
                    <>
                        <Label>{L.meta.key_columns}</Label>
                        <Box>
                            <Autocomplete
                                multiple
                                size="small"
                                options={columnNames}
                                value={draft.key_columns}
                                disabled={!canEdit || saving}
                                onChange={(_e, v) => setDraft(d => ({ ...d, key_columns: v.slice(0, TABLE_KEY_COLUMNS_MAX) }))}
                                renderInput={params => <TextField {...params} placeholder={canEdit ? L.meta.key_columns_placeholder : undefined} />}
                                sx={{ maxWidth: 560 }}
                            />
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.meta.key_columns_hint}</Typography>
                        </Box>
                    </>
                )}
            </Box>
            {canEdit && (
                <Box style={styles.actions}>
                    <Button size="small" variant="contained" disabled={!dirty || saving} onClick={onSave}
                        startIcon={saving ? <CircularProgress size={14} /> : undefined}>
                        {L.meta.save}
                    </Button>
                    <Button size="small" disabled={!dirty || saving} onClick={() => { setDraft(initial); setMessage(undefined) }}>
                        {L.meta.reset}
                    </Button>
                </Box>
            )}
            {message && <Alert severity={message.severity} sx={{ py: 0 }} onClose={() => setMessage(undefined)}>{message.text}</Alert>}
        </Section>
    )
}

/** Describes in words what changed compared with the previous (older) row */
const useDescribeChange = () => {
    const { data: LD } = useMainLocale()
    const { info: { history: L } } = useTableLocale()
    const list = (v: string[] | null | undefined) => (_.isEmpty(v) ? L.empty : v!.join(", "))
    return (h: TableHistoryEntry, prev: TableHistoryEntry | undefined): string[] => {
        if (h.first) return [L.changes.first]
        if (!prev) return []
        const out: string[] = []
        if (h.deleted) out.push(L.changes.deleted)
        if (h.table_schema !== prev.table_schema || h.table_name !== prev.table_name) {
            out.push(`${L.changes.renamed}: ${prev.table_schema}.${prev.table_name} → ${h.table_schema}.${h.table_name}`)
        }
        if (h.table_type !== prev.table_type) {
            out.push(`${L.changes.table_type}: ${LD.table_types[prev.table_type] ?? prev.table_type} → ${LD.table_types[h.table_type] ?? h.table_type}`)
        }
        if (h.structure_changed) out.push(L.changes.structure)
        if (h.comment_changed) out.push(L.changes.comment)
        if (!_.isEqual(h.read_roles ?? [], prev.read_roles ?? [])) out.push(`${L.changes.read_roles}: ${list(prev.read_roles)} → ${list(h.read_roles)}`)
        if (!_.isEqual(h.write_roles ?? [], prev.write_roles ?? [])) out.push(`${L.changes.write_roles}: ${list(prev.write_roles)} → ${list(h.write_roles)}`)
        if (!_.isEqual(h.tags ?? [], prev.tags ?? [])) out.push(`${L.changes.tags}: ${list(prev.tags)} → ${list(h.tags)}`)
        if ((h.is_hidden === true) !== (prev.is_hidden === true)) out.push(h.is_hidden ? L.changes.hidden_on : L.changes.hidden_off)
        const keys = keyColumnsOf(h.properties)
        const prevKeys = keyColumnsOf(prev.properties)
        if (!_.isEqual(keys, prevKeys)) out.push(`${L.changes.key_columns}: ${list(prevKeys)} → ${list(keys)}`)
        // Display name, group and column display names (only kazamap aliases; changes of comments are not part of the structure)
        const text = (v: string) => v || L.empty
        for (const key of ["label", "group"] as const) {
            const now = textProp(h.properties, key), before = textProp(prev.properties, key)
            if (now !== before) out.push(`${L.changes[key]}: ${text(before)} → ${text(now)}`)
        }
        const labels = ColumnLabelsOf(h.properties), prevLabels = ColumnLabelsOf(prev.properties)
        const changedColumns = _.uniq([...Object.keys(labels), ...Object.keys(prevLabels)]).filter(c => labels[c] !== prevLabels[c])
        if (!_.isEmpty(changedColumns)) {
            out.push(`${L.changes.column_labels}: ${changedColumns.map(c => `${c}${Paren(`${text(prevLabels[c] ?? "")} → ${text(labels[c] ?? "")}`)}`).join(", ")}`)
        }
        // Kind of column filter (select, search; none is the default = search)
        const filters = ColumnFiltersOf(h.properties), prevFilters = ColumnFiltersOf(prev.properties)
        const changedFilters = _.uniq([...Object.keys(filters), ...Object.keys(prevFilters)]).filter(c => filters[c] !== prevFilters[c])
        if (!_.isEmpty(changedFilters)) {
            const kind = (v: TableColumnFilterKind | undefined) => L.changes.column_filter_kinds[v ?? "search"]
            out.push(`${L.changes.column_filters}: ${changedFilters.map(c => `${c}${Paren(`${kind(prevFilters[c])} → ${kind(filters[c])}`)}`).join(", ")}`)
        }
        if ((h.status ?? "") !== (prev.status ?? "")) out.push(`${L.changes.status}: ${prev.status ?? "-"} → ${h.status ?? "-"}`)
        return _.isEmpty(out) ? [L.changes.none] : out
    }
}

const History = ({ uid, enabled }: { uid: string; enabled: boolean }) => {
    const { info: L } = useTableLocale()
    const { GetRows } = UseApiManager()
    const formatDate = useFormatDate()
    const describe = useDescribeChange()
    // Fetched when the info tab is first opened (once fetched, the cache is used even after leaving the tab).
    // Refetched by the grid's refresh button (invalidate of ['table', uid]) and by saving
    const query = useQuery({
        queryKey: ["table", uid, "history"],
        queryFn: () => GetRows<TableHistoryEntry>(`tables/${encodeURIComponent(uid)}/history`),
        enabled,
    })
    const rows = query.data ?? []

    return (
        <Section title={L.sections.history}>
            {query.isFetching && <LinearProgress />}
            {query.isError && <Alert severity="error" sx={{ py: 0 }}>{L.history.load_failed}</Alert>}
            {query.isPending && enabled && <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.history.loading}</Typography>}
            {rows.map((h, i) => {
                // Newest first, so the next older row is i + 1
                const prev = rows[i + 1]
                const lines = describe(h, prev)
                return (
                    <Box key={`${h.created_at}-${i}`} style={styles.historyItem} sx={{ borderBottom: 1, borderColor: "divider" }}>
                        <Box style={styles.inline}>
                            <Typography variant="caption" sx={{ fontVariantNumeric: "tabular-nums" }}>{formatDate(h.created_at)}</Typography>
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>
                                {h.created_user_name ?? (h.created_user_uid ? h.created_user_uid.trim() : L.history.unknown_user)}
                            </Typography>
                        </Box>
                        {_.isEmpty(lines)
                            ? <Typography variant="body2" sx={{ color: "text.disabled" }}>{L.history.truncated}</Typography>
                            : lines.map(line => <Typography key={line} variant="body2">{line}</Typography>)}
                    </Box>
                )
            })}
        </Section>
    )
}

/** Tables that can get a geometry later (tables imported by kazamap, and the _live view of an append table; the api decides in the end) */
const canAddGeometry = (detail: TableDetail) => detail.type === "kazamap"
    && (detail.table_type === "table" || (detail.table_type === "mview" && detail.table_name.endsWith(IMPORT_LIVE_SUFFIX)))

/**
 * Info tab. detail is what TableView fetched with useQuery(['table', uid]), used as is.
 * active: whether the tab is selected (the update history is fetched when first opened)
 */
export const TableInfo = ({ detail, active }: { detail: TableDetail; active: boolean }) => {
    const { data: LD } = useMainLocale()
    const { info: L } = useTableLocale()
    const { add_geometry: LA, sync: LS, table_source: LT, split_table: LSP, create_table: LCT } = useImportLocale()
    const formatDate = useFormatDate()
    const [addGeometry, setAddGeometry] = useState<"add" | "srid" | null>(null)
    // Create a new table split by world grid square (also for tables not imported by kazamap, if they have a geometry column)
    const [splitOpen, setSplitOpen] = useState(false)
    // Create a new kazamap table by copying the structure (external tables and views too; the source is not changed)
    const [copyOpen, setCopyOpen] = useState(false)
    // Once opened, keep the history enabled (do not refetch when leaving the tab)
    const [historyEnabled, setHistoryEnabled] = useState(active)
    if (active && !historyEnabled) {
        // State update during render (comparing with the previous value; React's recommended pattern that avoids an effect)
        setHistoryEnabled(true)
    }

    const [metaMessage, setMetaMessage] = useState<MetaMessage>()
    // Column display names (the api's alias and comment, then the scenario), and the column of the dialog that changes the alias
    const headers = useColumnHeaders(detail)
    const [labelColumn, setLabelColumn] = useState<string | null>(null)

    // Attribution of a table imported by a scenario of open data
    const source = useMemo(() => ImportSourceMetaOf(detail.properties), [detail.properties])
    // A table joined by code_join with a region master also shows the attribution of the boundaries
    const codeJoinMaster = useMemo(() => ImportCodeJoinMasterOf(detail.properties), [detail.properties])
    // A table made from a master level uses the same attribution field, with only the description text changed
    const fromMaster = (detail.properties as { created?: { type?: string } } | null | undefined)?.created?.type === "master"

    const primary = detail.primary_columns ?? []
    const geomColumns = detail.geom_columns ?? []
    const columnPrivileges = useMemo(() => _.keyBy(detail.column_privileges ?? [], c => c.name), [detail.column_privileges])
    const columns = useMemo(() => _.sortBy(detail.columns ?? [], c => c.attnum), [detail.columns])
    const hasColumnGrants = columns.some(c => !_.isEmpty(c.read_roles) || !_.isEmpty(c.write_roles))

    // Column list (can be filtered by name and type)
    const columnDefs = useMemo<KazamapColumnDef<TableColumn>[]>(() => {
        const primary = detail.primary_columns ?? []
        const keyColumns = keyColumnsOf(detail.properties)
        const geomNames = (detail.geom_columns ?? []).map(g => g.name)
        return [
            {
                id: "name", accessorKey: "name", header: L.columns.name, size: 220, floatingFilter: { operator: "contains" },
                cell: ({ row }) => {
                    const c = row.original
                    return (
                        <Box style={styles.nameCell}>
                            {primary.includes(c.name) && (
                                <Tooltip title={L.columns.primary}><Icon.PrimaryKey sx={{ fontSize: 14, color: "warning.main" }} /></Tooltip>
                            )}
                            {keyColumns.includes(c.name) && (
                                <Tooltip title={L.columns.key}><Icon.PrimaryKey sx={{ fontSize: 14, color: "info.main" }} /></Tooltip>
                            )}
                            {geomNames.includes(c.name) && (
                                <Tooltip title={L.columns.geometry}><GeomKindIcon geomType={detail.geom_columns?.find(g => g.name === c.name)?.geom_type ?? null} sx={{ fontSize: 14, color: "success.main" }} /></Tooltip>
                            )}
                            <span>{c.name}</span>
                        </Box>
                    )
                },
            },
            {
                id: "display_name", accessorFn: c => headers.labels.get(c.name) ?? "", header: L.columns.display_name, size: 220, floatingFilter: { operator: "contains" },
                cell: ({ row }) => {
                    const c = row.original
                    const label = headers.labels.get(c.name)
                    const source = headers.sources.get(c.name)
                    return (
                        <Box style={styles.nameCell}>
                            {/* Names that are not kazamap aliases (comment, scenario) are shown faded, with the source in a tooltip */}
                            <Tooltip title={source ? L.columns.display_sources[source] : ""}>
                                <Box component="span" sx={{ color: source === "label" ? "text.primary" : "text.secondary", overflow: "hidden", textOverflow: "ellipsis" }}>
                                    {label ?? ""}
                                </Box>
                            </Tooltip>
                            {detail.can_edit_meta && (
                                <Tooltip title={L.columns.edit_label}>
                                    <IconButton size="small" sx={{ p: 0.25, ml: "auto" }} aria-label={`${L.columns.edit_label}: ${c.name}`} onClick={() => setLabelColumn(c.name)}>
                                        <Icon.Rename sx={{ fontSize: 14 }} />
                                    </IconButton>
                                </Tooltip>
                            )}
                        </Box>
                    )
                },
            },
            { id: "type", accessorKey: "type", header: L.columns.type, size: 180, floatingFilter: { operator: "contains" }, cellStyle: { fontFamily: "monospace" } },
            {
                id: "not_null", accessorKey: "not_null", header: L.columns.not_null, size: 100, dataType: "boolean",
                cell: ({ row }) => row.original.not_null ? <Icon.Done sx={{ fontSize: 16, verticalAlign: "middle" }} /> : "",
            },
            {
                id: "default", accessorFn: c => c.default ?? "", header: L.columns.default, size: 220, floatingFilter: { operator: "contains" },
                cellStyle: { fontFamily: "monospace" },
                cell: ({ row }) => row.original.default === null ? "" : <Tooltip title={row.original.default}><span>{row.original.default}</span></Tooltip>,
            },
            { id: "comment", accessorFn: c => c.comment ?? "", header: L.columns.comment, size: 260, floatingFilter: { operator: "contains" } },
            ...(hasColumnGrants ? [{
                id: "grants", header: L.columns.grants, size: 240, floatingFilter: { operator: "contains" },
                accessorFn: c => [
                    _.isEmpty(c.read_roles) ? null : `${L.columns.grant_read}: ${c.read_roles!.join(", ")}`,
                    _.isEmpty(c.write_roles) ? null : `${L.columns.grant_write}: ${c.write_roles!.join(", ")}`,
                ].filter(Boolean).join(" / "),
            } satisfies KazamapColumnDef<TableColumn>] : []),
            {
                id: "effective", size: 110, enableSorting: false, floatingFilter: false, cellStyle: { fontFamily: "monospace" },
                accessorFn: c => COLUMN_PRIVILEGES.map(([k, label]) => columnPrivileges[c.name]?.[k] ? label : "-").join(""),
                header: () => <Tooltip title={L.columns.privilege_hint}><span>{L.columns.effective}</span></Tooltip>,
                cell: ({ row }) => {
                    const priv = columnPrivileges[row.original.name]
                    return priv
                        ? COLUMN_PRIVILEGES.map(([k, label]) => (
                            <Box key={k} component="span" sx={{ color: priv[k] ? "text.primary" : "text.disabled", mr: 0.5 }}>
                                {priv[k] ? label : "-"}
                            </Box>
                        ))
                        : "-"
                },
            },
        ]
    }, [L, detail.primary_columns, detail.properties, detail.geom_columns, detail.can_edit_meta, hasColumnGrants, columnPrivileges, headers])

    const geomColumnDefs = useMemo<KazamapColumnDef<TableGeomColumn>[]>(() => [
        { id: "name", accessorKey: "name", header: L.geometry.name, size: 220 },
        { id: "geom_type", accessorKey: "geom_type", header: L.geometry.geom_type, size: 180 },
        {
            id: "srid", accessorKey: "srid", header: L.geometry.srid, size: 180,
            cell: ({ row }) => (
                <Box style={styles.inline}>
                    <span>{row.original.srid ? row.original.srid : L.geometry.unknown}</span>
                    {row.original.srid_sampled && (
                        <Tooltip title={L.geometry.sampled_hint}>
                            <Chip size="small" variant="outlined" color="warning" label={L.geometry.sampled} />
                        </Tooltip>
                    )}
                </Box>
            ),
        },
        { id: "dims", accessorFn: g => g.dims ?? "-", header: L.geometry.dims, size: 100 },
    ], [L])

    return (
        <Box style={styles.root}>
            <MetaEditor key={detail.updated_at} detail={detail} message={metaMessage} setMessage={setMetaMessage} />

            <Section title={L.sections.overview}>
                <Box style={styles.grid}>
                    {/* The rest of the comment with kz[...] removed */}
                    {detail.description && (
                        <>
                            <Label>{L.overview.description}</Label>
                            <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>{detail.description}</Typography>
                        </>
                    )}
                    <Label>{L.overview.table_type}</Label>
                    <Typography variant="body2">{LD.table_types[detail.table_type] ?? detail.table_type}</Typography>
                    <Label>{L.overview.estimated_rows}</Label>
                    <Typography variant="body2">{detail.reltuples === null ? "-" : detail.reltuples.toLocaleString()}</Typography>
                    <Label>{L.overview.primary_key}</Label>
                    <Box style={styles.inline}>
                        {_.isEmpty(primary)
                            ? <Typography variant="body2">{L.overview.primary_kinds.none}</Typography>
                            : (
                                <>
                                    {primary.map(c => <Chip key={c} size="small" icon={<Icon.PrimaryKey />} label={c} />)}
                                    {detail.primary_kind && (
                                        <Typography variant="caption" sx={{ color: detail.primary_kind === "unique" ? "warning.main" : "text.secondary" }}>
                                            {L.overview.primary_kinds[detail.primary_kind]}
                                        </Typography>
                                    )}
                                </>
                            )}
                    </Box>
                    <Label>{L.overview.status}</Label>
                    <Box style={styles.inline}>
                        {detail.status === "ready" ? <Typography variant="body2">ready</Typography> : <TableStatusChips status={detail.status} />}
                    </Box>
                    {detail.effective_role && (
                        <>
                            <Label>{L.overview.effective_role}</Label>
                            <Typography variant="body2">{detail.effective_role}</Typography>
                        </>
                    )}
                    <Label>{L.overview.created_at}</Label>
                    <Typography variant="body2">{formatDate(detail.created_at)}</Typography>
                    <Label>{L.overview.updated_at}</Label>
                    <Typography variant="body2">{formatDate(detail.updated_at)}</Typography>
                </Box>
            </Section>

            <Section title={L.sections.privileges}>
                <Box style={styles.grid}>
                    <Label>{L.privileges.read_roles}</Label>
                    <Roles roles={detail.read_roles} empty={L.privileges.none} />
                    <Label>{L.privileges.write_roles}</Label>
                    <Roles roles={detail.write_roles} empty={L.privileges.none} />
                    <Label>{L.privileges.effective}</Label>
                    {detail.privileges
                        ? (
                            <Box style={styles.inline}>
                                {PRIVILEGE_KEYS.map(k => <Allowed key={k} ok={detail.privileges![k]} label={k.toUpperCase()} />)}
                            </Box>
                        )
                        : <Typography variant="body2" sx={{ color: "warning.main" }}>{L.privileges.gone}</Typography>}
                </Box>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.privileges.roles_hint}</Typography>
            </Section>

            <Section title={L.sections.columns}>
                {!_.isEmpty(columns) && (
                    <Box style={styles.inline}>
                        <Button size="small" variant="outlined" startIcon={<Icon.Duplicate />} onClick={() => setCopyOpen(true)}>{LCT.copy_open}</Button>
                    </Box>
                )}
                {copyOpen && (
                    <Suspense fallback={null}>
                        <CreateTableDialog open copy={{ detail, labels: headers.labels }} onClose={() => setCopyOpen(false)} />
                    </Suspense>
                )}
                {_.isEmpty(columns)
                    ? <Typography variant="body2" sx={{ color: "text.disabled" }}>{L.columns.none}</Typography>
                    : (
                        // When narrow, scroll sideways inside the grid. A table with many columns can be filtered by name and type
                        <KazamapGrid
                            data={columns}
                            columns={columnDefs}
                            getRowId={c => c.name}
                            rowHeight={INFO_ROW_HEIGHT}
                            toolbar={false}
                            enableColumnsToolPanel={false}
                            virtualized={false}
                            style={GRID_AUTO_HEIGHT_STYLE}
                            aria-label={L.sections.columns}
                        />
                    )}
                {labelColumn && (
                    <ColumnLabelDialog
                        key={labelColumn}
                        detail={detail}
                        column={labelColumn}
                        fallback={headers.fallbacks.get(labelColumn)}
                        onClose={() => setLabelColumn(null)}
                    />
                )}
            </Section>

            {(!_.isEmpty(geomColumns) || canAddGeometry(detail)) && (
                <Section title={L.sections.geometry}>
                    <Box style={styles.inline}>
                        {canAddGeometry(detail) && (
                            <>
                                <Button size="small" variant="outlined" startIcon={<Icon.AddGeometry />} onClick={() => setAddGeometry("add")}>{LA.open}</Button>
                                {geomColumns.some(g => !g.srid) && (
                                    <Button size="small" variant="outlined" color="warning" onClick={() => setAddGeometry("srid")}>{LA.open_srid}</Button>
                                )}
                            </>
                        )}
                        {!_.isEmpty(geomColumns) && (
                            <Button size="small" variant="outlined" startIcon={<Icon.WorldMesh />} onClick={() => setSplitOpen(true)}>{LSP.open}</Button>
                        )}
                    </Box>
                    {addGeometry && (
                        <Suspense fallback={null}>
                            <AddGeometryDialog detail={detail} mode={addGeometry} open onClose={() => setAddGeometry(null)} />
                        </Suspense>
                    )}
                    {splitOpen && (
                        <Suspense fallback={null}>
                            <SplitTableDialog detail={detail} open onClose={() => setSplitOpen(false)} />
                        </Suspense>
                    )}
                    {!_.isEmpty(geomColumns) && (
                        <KazamapGrid
                            data={geomColumns}
                            columns={geomColumnDefs}
                            getRowId={g => g.name}
                            rowHeight={INFO_ROW_HEIGHT}
                            toolbar={false}
                            enableFloatingFilter={false}
                            enableColumnsToolPanel={false}
                            virtualized={false}
                            style={GRID_AUTO_HEIGHT_STYLE}
                            aria-label={L.sections.geometry}
                        />
                    )}
                </Section>
            )}

            {(source || codeJoinMaster) && (
                <Section title={LT.section}>
                    <Suspense fallback={null}>
                        <Stack spacing={2}>
                            {source && <TableSourceSection source={source} formatDate={formatDate} />}
                            {codeJoinMaster && <TableMasterSourceSection master={codeJoinMaster} hint={!source} fromMaster={fromMaster} />}
                        </Stack>
                    </Suspense>
                </Section>
            )}

            {/* Import history, re-import and schedule. For tables imported by kazamap (for append, also from _live) */}
            {detail.type === "kazamap" && (
                <Section title={LS.section}>
                    <Suspense fallback={null}>
                        <TableImportSection detail={detail} enabled={historyEnabled} formatDate={formatDate} />
                    </Suspense>
                </Section>
            )}

            {/* An append _live without the index for the change list (History tab): shows the statement for the owner to run (kazamap does not add it) */}
            {detail.append_history?.select && !detail.append_history.created_at_index && detail.table_name.endsWith(IMPORT_LIVE_SUFFIX) && (
                <Alert severity="info" sx={{ py: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>{L.changes_index.title}</Typography>
                    <Typography variant="body2">{L.changes_index.body}</Typography>
                    <Typography component="pre" variant="caption" sx={{ fontFamily: "monospace", whiteSpace: "pre-wrap", wordBreak: "break-all", m: 0, mt: 0.5 }}>
                        {`CREATE INDEX CONCURRENTLY ON ${quoteIdent(detail.table_schema)}.${quoteIdent(detail.table_name.slice(0, -IMPORT_LIVE_SUFFIX.length))} (kz_created_at);`}
                    </Typography>
                </Alert>
            )}

            <History uid={detail.uid} enabled={historyEnabled} />
        </Box>
    )
}
