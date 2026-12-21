import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Autocomplete, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton, MenuItem, Stack, TextField, Tooltip, Typography,
    useMediaQuery,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import _ from "ansuko"
import type { AxiosError } from "axios"
import {
    CreateColumnTypeOf, CreateGeometryOf, IMPORT_COLUMN_TYPES, IMPORT_DEFAULT_GEOMETRY_COLUMN, type ImportColumnType, type ImportCreateGeometryType, type ImportPlanInput, type ImportTargets,
    IsReservedImportColumn, IsReservedSchemaName, ParseImportPlan,
} from "kazamap-shared/types/import"
import { FitImportTranslateRequest, type ImportTranslateResponse } from "kazamap-shared/types/import_assist"
import type { TableDetail, TableListItem } from "kazamap-shared/types/tables"
import { type ReactNode, useEffect, useMemo, useState } from "react"
import { useQuerySchemas, useQuerySettings } from "../query/state"
import { ExplorerTree } from "../table/explorer"
import { HasNonAscii } from "./auto_translate"
import { useImportJobQuery } from "./job_query"
import { ImportErrorText, ParseSrid, SridLabel } from "./plan"
import { useImportSubmit } from "./upload"

// Creates an empty kazamap table from scratch (dialog).
// What is sent is an import Plan (kind: "create"), run as an import job. After sending, waits for it to finish and opens /table/:uid (the import result screen is skipped).
// Marks use the same red and yellow as the import screen, and no button is disabled by them (the UI only warns; the API and PG decide in the end).
// Only a Plan that cannot be formed (e.g. an empty name) disables the button. initial holds the first values (AI draft). Copying a structure builds initial from the source table (copyPlanOf)

const NARROW_QUERY = "(max-width: 760px)"
/** Whether the DB structure on the right (table explorer tree) is open. Remembered in the browser */
const EXPLORER_KEY = "kazamap:create_table_explorer"
const readExplorerOpen = () => {
    try { return localStorage.getItem(EXPLORER_KEY) === "1" } catch { return false }
}
const writeExplorerOpen = (open: boolean) => {
    try { localStorage.setItem(EXPLORER_KEY, open ? "1" : "0") } catch { /* only failing to remember it */ }
}

const styles = {
    fields: {
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: "0.75rem",
    },
    columns: {
        display: "grid",
        gridTemplateColumns: "minmax(0, 1.2fr) minmax(0, 1.2fr) minmax(0, 1fr) auto",
        gap: "0.375rem 0.5rem",
        alignItems: "start",
    },
        /** Columns table when display names are not shown (column name, type, buttons) */
    columnsNoLabel: {
        display: "grid",
        gridTemplateColumns: "minmax(0, 1.6fr) minmax(0, 1fr) auto",
        gap: "0.375rem 0.5rem",
        alignItems: "start",
    },
    head: {
        paddingLeft: "0.25rem",
    },
    rowButtons: {
        display: "flex",
    },
    body: {
        display: "flex",
        gap: "1rem",
        alignItems: "stretch",
    },
    form: {
        flex: 1,
        minWidth: 0,
    },
    explorer: {
        width: "18rem",
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        height: "min(36rem, 70vh)",
        position: "sticky",
        top: 0,
    },
    explorerTree: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
    },
    geometry: {
        display: "flex",
        flexWrap: "wrap",
        gap: "0.75rem",
        alignItems: "flex-start",
    },
} satisfies StyleSet

/** Geometry choice (none, point, line, polygon, mixed + multi) */
type GeomChoice = "none" | ImportCreateGeometryType
const GEOM_CHOICES: GeomChoice[] = ["none", "point", "linestring", "polygon", "geometry"]

/** One row of the column table (key is the React key for reordering and removing). from is the original type when copying a structure replaced it with a close one (yellow) */
interface ColumnRow {
    key: number
    name: string
    label: string
    type: ImportColumnType
    from?: { type: string, to: ImportColumnType }
}

/** Input of the Plan to create (kind: "create") */
export type CreateTablePlanInput = Extract<ImportPlanInput, { kind: "create" }>

/** Row key of a column (assigned per row so that fields are not mixed up when rows are reordered or removed) */
let columnRowKey = 0
const rowOf = (c: { name: string, label?: string | null, type: ImportColumnType }, from?: ColumnRow["from"]): ColumnRow =>
    ({ key: columnRowKey++, name: c.name, label: c.label ?? "", type: c.type, ...from ? { from } : {} })

/** Initial columns when creating from scratch (remove them with "Clear columns" if not needed) */
const DEFAULT_COLUMNS: { name: string, type: ImportColumnType }[] = [{ name: "id", type: "integer" }, { name: "name", type: "text" }]

const inputGeometry = (g: CreateTablePlanInput["geometry"] | undefined) => g?.type === "column" ? g : null

/** Default schema: the import default (the first schema that can be created in if it is not in the list) */
const defaultSchemaOf = (targets: ImportTargets | null | undefined) => {
    const creatable = targets?.schemas ?? []
    return targets && creatable.includes(targets.default_schema) ? targets.default_schema : creatable[0] ?? targets?.default_schema ?? ""
}

/** Source of a structure copy (Info tab). labels are the display names of the columns (same as the Info tab: alias, comment, scenario) */
export interface CreateTableCopySource {
    detail: TableDetail
    labels: ReadonlyMap<string, string>
}

/** What a structure copy did not copy or replaced with a close one (yellow marks) */
interface CopyNotes {
        /** Original type of the geometry column (Z, M, geography, curves, etc. were replaced with a close one) */
    geometryFrom: string | null
        /** Geometry columns that were not copied (only one geometry column is copied) */
    droppedGeometry: string[]
}

/**
  * Structure copy: builds the initial values of the Plan from the columns and geometry of the source table. kz_ columns are not copied; column display names are.
  * The name is "xxx_copy" (_copy_2 if taken) and the display name is "<name> copy" ((2) if taken). The schema is the source's if it can be created in, otherwise the default
 */
const copyPlanOf = (
    { detail, labels }: CreateTableCopySource, tables: TableListItem[], targets: ImportTargets | null, copyLabel: (name: string, n: number) => string,
): { initial: CreateTablePlanInput, columnFrom: Map<string, ColumnRow["from"]>, notes: CopyNotes, showLabels: boolean } => {
    const schema = (targets?.schemas ?? []).includes(detail.table_schema) ? detail.table_schema : defaultSchemaOf(targets)
    const names = new Set(tables.filter(t => t.table_schema === schema).map(t => t.table_name))
    const base = `${detail.table_name}_copy`
    let table = base
    for (let n = 2; names.has(table); n++) { table = `${base}_${n}` }
    const shown = new Set(tables.map(t => t.display_name ?? t.table_name))
    const from = detail.display_name ?? detail.table_name
    let label = copyLabel(from, 1)
    for (let n = 2; shown.has(label); n++) { label = copyLabel(from, n) }

    const columnFrom = new Map<string, ColumnRow["from"]>()
    const columns: CreateTablePlanInput["columns"] = []
    const geoms: { name: string, type: string, shape: NonNullable<ReturnType<typeof CreateGeometryOf>> }[] = []
    for (const c of [...detail.columns ?? []].sort((a, b) => a.attnum - b.attnum)) {
        if (IsReservedImportColumn(c.name)) { continue }
        const shape = CreateGeometryOf(c.type)
        if (shape) {
            geoms.push({ name: c.name, type: c.type, shape })
            continue
        }
        const t = CreateColumnTypeOf(c.type)
        if (!t) { continue }
        const l = labels.get(c.name)
        columns.push({ name: c.name, type: t.type, ...l && l !== c.name ? { label: l } : {} })
        if (t.changed) { columnFrom.set(c.name, { type: c.type, to: t.type }) }
    }
        // Only one geometry column (the first). If its type has no SRID, use the SRID decided by the scan, otherwise empty (chosen on the screen)
    const g = geoms[0]
    const sampled = g ? detail.geom_columns?.find(x => x.name === g.name)?.srid : undefined
    const srid = g ? g.shape.srid ?? (sampled && sampled > 0 ? sampled : 0) : 0
    return {
        initial: {
            version: 1,
            kind: "create",
            target: { schema, table, if_exists: "error", label, ...detail.display_group ? { group: detail.display_group } : {} },
            columns,
            geometry: g ? { type: "column", column: g.name, geom_type: g.shape.geom_type, multi: g.shape.multi, srid } : { type: "none" },
            table_mode: detail.has_live ? "append" : "plain",
            copied_from: detail.uid,
        },
        columnFrom,
        notes: { geometryFrom: g?.shape.changed ? g.type : null, droppedGeometry: geoms.slice(1).map(x => x.name) },
                // If the source has display names (table, columns), show the display name fields from the start. Otherwise keep "<name> copy" filled in and hidden
        showLabels: !!detail.display_name || columns.some(c => !!c.label),
    }
}

interface CreateTableProps {
        /** Whether to show the DB structure on the right (also changes the dialog width) */
    explorerOpen?: boolean
    onExplorerToggle?: () => void
    initial?: CreateTablePlanInput
        /** Structure copy: original types of columns (yellow) and what was not copied */
    columnFrom?: Map<string, ColumnRow["from"]>
    copyNotes?: CopyNotes
        /** Whether to show the display name fields from the start (when omitted, whether initial has display names) */
    initialShowLabels?: boolean
        /** Title (a structure copy has a different one) */
    title?: string
        /** Shown above the fields (AI draft banner, source of a structure copy) */
    band?: ReactNode
        /** Created (before opening the table; marks the AI draft as executed) */
    onCreated?: (r: { importId: string, tableUid: string }) => void
    onClose: () => void
}

const CreateTableBody = ({ initial, initialShowLabels, columnFrom, copyNotes, title, band, onCreated, onClose, explorerOpen = false, onExplorerToggle }: CreateTableProps) => {
    const L = useImportLocale()
    const LC = L.create_table
    const P = L.steps.dest_dialog
    const { GetFirst, GetRows, PostFirst } = UseApiManager()
    const navigate = useNavigate()
    const submitImport = useImportSubmit()

    const targets = useQuery({ queryKey: ["imports", "targets"], queryFn: () => GetFirst<ImportTargets>("imports/targets").then(r => r ?? null) })
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })

        // DB structure on the right (the query table explorer tree; its contents come from GET /queries/catalog, so only users who can use SQL)
    const querySettings = useQuerySettings().data
    const canExplore = !!querySettings?.enabled && !(querySettings.sql_mode === "strict" && !querySettings.role_configured)
    const searchPath = useQuerySchemas(canExplore).data?.default_search_path ?? []
    const listByKey = useMemo(() => new Map((tables.data ?? []).map(t => [`${t.table_schema}.${t.table_name}`, t] as const)), [tables.data])

    const ig = inputGeometry(initial?.geometry)
        // null = not touched yet (show the default schema). Once touched, keep it even if empty (going back to the default after clearing would make the deleted text look like it came back)
    const [schemaInput, setSchemaInput] = useState<string | null>(initial?.target.schema ?? null)
    const [table, setTable] = useState(initial?.target.table ?? "")
    const [label, setLabel] = useState(initial?.target.label ?? "")
    const [group, setGroup] = useState(initial?.target.group ?? "")
    const [columns, setColumns] = useState<ColumnRow[]>(() => (initial ? initial.columns ?? [] : DEFAULT_COLUMNS).map(c => rowOf(c, columnFrom?.get(c.name))))
    const [geom, setGeom] = useState<GeomChoice>(initial ? ig?.geom_type ?? "none" : "point")
    const [multi, setMulti] = useState(ig?.multi ?? false)
        // SRID 0 means unknown (the copied type has no SRID). Leave it empty so the user chooses
    const [sridText, setSridText] = useState(ig?.srid === 0 ? "" : String(ig?.srid ?? 4326))
    const [geomColumn, setGeomColumn] = useState(ig?.column ?? IMPORT_DEFAULT_GEOMETRY_COLUMN)
    const [append, setAppend] = useState(initial?.table_mode === "append")
        // Display names (table, columns) are hidden by default and shown by a checkbox. Shown from the start if a draft or copy has them
    const [showLabels, setShowLabels] = useState(() => initialShowLabels ?? (!!initial?.target.label?.trim() || !!initial?.columns?.some(c => c.label?.trim())))
    const [translating, setTranslating] = useState(false)
    const [sending, setSending] = useState(false)
    const [importId, setImportId] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)

    const creatable = targets.data?.schemas ?? []
    const defaultSchema = defaultSchemaOf(targets.data)
    const schemaText = schemaInput ?? defaultSchema
    const shownSchema = schemaText.trim()
    const schemaOptions = _.uniq([...creatable, ...targets.data?.existing_schemas ?? []])
    const known = (targets.data?.existing_schemas ?? creatable).includes(shownSchema) || creatable.includes(shownSchema)
    const name = table.trim()
    const existing = tables.data?.find(t => t.table_schema === shownSchema && t.table_name === name) ?? null
    const groups = _.uniq((tables.data ?? []).map(t => t.properties?.group).filter((g): g is string => typeof g === "string" && !!g)).sort()

        // Marks on the destination (same text and colors as the destination dialog)
    const qualified = `${shownSchema}.${name}`
    const dest = !name || !shownSchema || !targets.data ? null
        : existing ? { text: LC.exists.replace("{name}", qualified), error: true }
            : IsReservedSchemaName(shownSchema) ? { text: P.schema_reserved.replace("{schema}", shownSchema), error: true }
                                // Can be pressed even if the schema is not one that can be created in (red is only a mark; the privilege is sometimes granted behind the scenes)
                : known && !creatable.includes(shownSchema) ? { text: P.schema_no_create.replace("{schema}", shownSchema), error: true }
                    : known ? { text: P.creates.replace("{name}", qualified), error: false }
                        : targets.data.can_create_schema === false ? { text: P.schema_denied.replace("{schema}", shownSchema), error: true }
                            : { text: P.creates_schema.replace("{schema}", shownSchema).replace("{name}", qualified), error: false }

    const srid = ParseSrid(sridText)
    const planInput: CreateTablePlanInput = {
        version: 1,
        kind: "create",
        target: {
            schema: shownSchema,
            create_schema: !!targets.data && !known,
            table: name,
            if_exists: "error",
            ...showLabels && label.trim() ? { label: label.trim() } : {},
            ...group.trim() ? { group: group.trim() } : {},
        },
        columns: columns.map(c => ({ name: c.name, type: c.type, ...showLabels && c.label.trim() ? { label: c.label.trim() } : {} })),
        geometry: geom === "none" ? { type: "none" } : { type: "column", column: geomColumn, geom_type: geom, multi: geom !== "geometry" && multi, srid: srid ?? 0 },
        table_mode: append ? "append" : "plain",
        ...initial?.copied_from ? { copied_from: initial.copied_from } : {},
    }
    const parsed = ParseImportPlan(planInput)
    const issueOf = (path: string) => {
        const i = parsed.ok ? null : parsed.issues.find(x => x.path.join(".") === path)
        return i ? (i.reason && Object.hasOwn(L.issues, i.reason) ? L.issues[i.reason as keyof typeof L.issues] : L.issues.generic) : undefined
    }
        // A column with an empty name gets "Enter a name" (before the identifier check)
    const columnIssue = (c: ColumnRow, i: number) => !c.name.trim() ? L.issues.required : issueOf(`columns.${i}.name`)

        // Translate Japanese names to English (same endpoint as the import translation; the original name moves to the display name)
    const ai = targets.data?.ai
    const nonAscii = [...HasNonAscii(name) ? [name] : [], ...columns.filter(c => HasNonAscii(c.name)).map(c => c.name)]
    const translate = async () => {
        setTranslating(true)
        try {
            const res = await PostFirst<ImportTranslateResponse>("imports/translate", FitImportTranslateRequest({
                tables: HasNonAscii(name) ? [name] : [],
                columns: _.uniq(columns.filter(c => HasNonAscii(c.name)).map(c => c.name)).map(n => ({ name: n, samples: [] })),
            }))
                        // The original name moves to the display name, so show display names
            setShowLabels(true)
            const t = res?.tables[name]
            if (t) {
                setTable(t)
                if (!label.trim()) { setLabel(name) }
            }
            setColumns(cs => cs.map(c => (n => n && !cs.some(x => x.name === n) ? { ...c, name: n, label: c.label.trim() ? c.label : c.name } : c)(res?.columns[c.name])))
        } catch (e) {
            console.warn("CREATE_TABLE_TRANSLATE", e)
            setError(LC.translate_failed)
        } finally {
            setTranslating(false)
        }
    }

        // After sending, wait for the job to finish and open the table. On failure show the reason, and the user can fix it and send again
    const job = useImportJobQuery(importId).data ?? null
    const jobFailed = !!job && job.status !== "queued" && job.status !== "running" && !(job.status === "succeeded" && job.table_uid)
    const waiting = sending || (!!importId && !jobFailed)
    const shownError = error ?? (jobFailed ? LC.failed.replace("{reason}", ImportErrorText(L, job.error?.reason)) : null)
    const canSubmit = parsed.ok && !waiting
    const createdUid = job?.status === "succeeded" ? job.table_uid : null
        // For append (keeps history), open the latest version (_live), same as "Open table" of the import (writing to the base does not rebuild _live)
    const openUid = (job?.plan.kind === "create" && job.plan.table_mode === "append" ? job.summary?.live_uid : null) ?? createdUid
    useEffect(() => {
        if (!createdUid || !importId) { return }
        onCreated?.({ importId, tableUid: createdUid })
        onClose()
        void navigate({ to: "/table/$uid", params: { uid: openUid ?? createdUid } })
                // Only once when created (onCreated and onClose are recreated by the caller every time)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [createdUid])

    const submit = async () => {
        if (!parsed.ok) { return }
        setSending(true)
        setError(null)
        try {
            setImportId(await submitImport(parsed.plan, null))
        } catch (e) {
            const data = (e as AxiosError<{ reason?: string, message?: string }>)?.response?.data
            setError(LC.failed.replace("{reason}", data?.reason ? ImportErrorText(L, data.reason) : data?.message ?? String((e as Error)?.message ?? e)))
        } finally {
            setSending(false)
        }
    }

    const setColumn = (i: number, patch: Partial<ColumnRow>) => setColumns(cs => cs.map((c, j) => j === i ? { ...c, ...patch } : c))
    const move = (i: number, d: -1 | 1) => setColumns(cs => {
        const next = [...cs]
        ;[next[i], next[i + d]] = [next[i + d], next[i]]
        return next
    })
    const addColumn = () => setColumns(cs => [...cs, rowOf({ name: "", type: "text" })])
        // Double-click in the tree: a schema or table goes to the schema field; a column adds a column with the same name and a close type (geometry columns and names that already exist are not added)
    const fromExplorer = (kind: "schema" | "table" | "column", target: { schema: string, column?: { name: string, type: string } }) => {
        if (kind !== "column") {
            setSchemaInput(target.schema)
            return
        }
        const c = target.column
        const type = c ? CreateColumnTypeOf(c.type) : null
        if (!c || !type) { return }
        setColumns(cs => cs.some(x => x.name === c.name) ? cs : [...cs.filter(x => x.name.trim()), rowOf({ name: c.name, type: type.type })])
    }

    const cell = { "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }
    return (
        <>
            <DialogTitle sx={{ fontSize: "1rem", borderBottom: 1, borderColor: "divider", display: "flex", alignItems: "center", gap: 1 }}>
                <Box component="span" sx={{ flex: 1 }}>{title ?? LC.title}</Box>
                {canExplore && onExplorerToggle && (
                    <Tooltip title={LC.explorer}>
                        <IconButton size="small" aria-label={LC.explorer} aria-pressed={explorerOpen} color={explorerOpen ? "primary" : "default"} onClick={onExplorerToggle}>
                            <Icon.SchemaTree sx={{ fontSize: 18 }} />
                        </IconButton>
                    </Tooltip>
                )}
            </DialogTitle>
            {band}
            <DialogContent>
                <Box style={styles.body} sx={{ pt: 2 }}>
                    <Stack spacing={2} style={styles.form}>
                        <Box>
                            <Box sx={{ display: "flex", justifyContent: "flex-end", mt: -1 }}>
                                <FormControlLabel
                                    control={<Checkbox size="small" checked={showLabels} onChange={e => setShowLabels(e.target.checked)} />}
                                    label={<Typography variant="body2">{LC.show_labels}</Typography>}
                                    sx={{ mr: 0 }}
                                />
                            </Box>
                            <Box style={styles.fields}>
                                <Autocomplete
                                    freeSolo
                                    size="small"
                                    options={schemaOptions}
                                    inputValue={schemaText}
                                    onInputChange={(_e, v) => setSchemaInput(v)}
                                    renderInput={params => <TextField {...params} label={P.schema} />}
                                />
                                <TextField
                                    size="small"
                                    label={P.table}
                                    value={table}
                                    onChange={e => setTable(e.target.value)}
                                    error={!!existing || (!!table && !!issueOf("target.table"))}
                                    autoFocus
                                    slotProps={{ htmlInput: { style: { fontFamily: "monospace" } } }}
                                />
                                {showLabels && <TextField size="small" label={LC.label} value={label} onChange={e => setLabel(e.target.value)} placeholder={name} />}
                                <Autocomplete
                                    freeSolo
                                    size="small"
                                    options={groups}
                                    inputValue={group}
                                    onInputChange={(_e, v) => setGroup(v)}
                                    renderInput={params => <TextField {...params} label={LC.group} />}
                                />
                            </Box>
                            {dest && <Typography variant="body2" sx={{ mt: 0.75, fontWeight: 700, color: dest.error ? "error.main" : "text.secondary" }}>{dest.text}</Typography>}
                            {targets.data && !creatable.length && !dest?.error && <Typography variant="body2" sx={{ mt: 0.5, color: "error.main" }}>{L.no_target}</Typography>}
                        </Box>

                        <Box>
                            <Typography variant="subtitle2" sx={{ mb: 0.75 }}>{LC.columns}</Typography>
                            {columns.length > 0 && (
                                <Box style={showLabels ? styles.columns : styles.columnsNoLabel}>
                                    <Typography variant="caption" style={styles.head} sx={{ color: "text.secondary" }}>{LC.column_name}</Typography>
                                    {showLabels && <Typography variant="caption" style={styles.head} sx={{ color: "text.secondary" }}>{LC.column_label}</Typography>}
                                    <Typography variant="caption" style={styles.head} sx={{ color: "text.secondary" }}>{LC.column_type}</Typography>
                                    <Box />
                                    {columns.map((c, i) => {
                                        const issue = columnIssue(c, i)
                                        return [
                                            <TextField
                                                key={`n${c.key}`}
                                                size="small"
                                                value={c.name}
                                                onChange={e => setColumn(i, { name: e.target.value })}
                                                error={!!issue}
                                                helperText={issue}
                                                autoFocus={!c.name && i === columns.length - 1}
                                                onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && i === columns.length - 1) { addColumn() } }}
                                                slotProps={{ htmlInput: { "aria-label": `${LC.column_name} ${i + 1}`, style: { fontFamily: "monospace" } } }}
                                                sx={cell}
                                            />,
                                            showLabels && (
                                                <TextField
                                                    key={`l${c.key}`}
                                                    size="small"
                                                    value={c.label}
                                                    onChange={e => setColumn(i, { label: e.target.value })}
                                                    slotProps={{ htmlInput: { "aria-label": `${LC.column_label} ${i + 1}` } }}
                                                    sx={cell}
                                                />
                                            ),
                                            <TextField
                                                key={`t${c.key}`}
                                                select
                                                size="small"
                                                value={c.type}
                                                onChange={e => setColumn(i, { type: e.target.value as ImportColumnType })}
                                                // Replaced with a close type by a structure copy (cleared when the type is chosen again)
                                                helperText={c.from && c.from.to === c.type ? FormatText(LC.copy_type_from, { type: c.from.type }) : undefined}
                                                slotProps={{ htmlInput: { "aria-label": `${LC.column_type} ${i + 1}` }, formHelperText: { sx: { color: "warning.main" } } }}
                                                sx={cell}
                                            >
                                                {IMPORT_COLUMN_TYPES.map(t => <MenuItem key={t} value={t} dense>{t}</MenuItem>)}
                                            </TextField>,
                                            <Box key={`b${c.key}`} style={styles.rowButtons}>
                                                <IconButton size="small" aria-label={LC.move_up} title={LC.move_up} disabled={i === 0} onClick={() => move(i, -1)}><Icon.MoveUp fontSize="small" /></IconButton>
                                                <IconButton size="small" aria-label={LC.move_down} title={LC.move_down} disabled={i === columns.length - 1} onClick={() => move(i, 1)}><Icon.MoveDown fontSize="small" /></IconButton>
                                                <IconButton size="small" aria-label={LC.remove} title={LC.remove} onClick={() => setColumns(cs => cs.filter((_c, j) => j !== i))}><Icon.Remove fontSize="small" /></IconButton>
                                            </Box>,
                                        ]
                                    })}
                                </Box>
                            )}
                            <Stack direction="row" sx={{ mt: 0.75, gap: 1, alignItems: "center", flexWrap: "wrap" }}>
                                <Button size="small" startIcon={<Icon.Add />} onClick={addColumn}>{LC.add_column}</Button>
                                {columns.length > 0 && <Button size="small" color="inherit" startIcon={<Icon.ClearAll />} onClick={() => setColumns([])}>{LC.clear_columns}</Button>}
                                {ai?.enabled && nonAscii.length > 0 && (
                                    <Button size="small" startIcon={<Icon.Translate />} disabled={translating} onClick={() => void translate()}>
                                        {translating ? LC.translating : LC.translate}
                                    </Button>
                                )}
                            </Stack>
                            <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{LC.columns_hint}</Typography>
                        </Box>

                        <Box>
                            <Typography variant="subtitle2" sx={{ mb: 0.75 }}>{LC.geometry}</Typography>
                            <Box style={styles.geometry}>
                                <TextField select size="small" label={LC.geometry_type} value={geom} onChange={e => setGeom(e.target.value as GeomChoice)} sx={{ minWidth: "9rem" }}>
                                    {GEOM_CHOICES.map(g => <MenuItem key={g} value={g}>{LC.geometry_types[g]}</MenuItem>)}
                                </TextField>
                                {geom !== "none" && geom !== "geometry" && (
                                    <FormControlLabel
                                        control={<Checkbox size="small" checked={multi} onChange={e => setMulti(e.target.checked)} />}
                                        label={<Typography variant="body2">{LC.multi}</Typography>}
                                        title={LC.multi_hint}
                                        sx={{ mt: 0.5 }}
                                    />
                                )}
                                {geom !== "none" && (
                                    <>
                                        <TextField
                                            size="small"
                                            label={LC.srid}
                                            value={sridText}
                                            onChange={e => setSridText(e.target.value)}
                                            error={!srid}
                                            helperText={srid ? SridLabel(L, srid) : LC.srid_hint}
                                            slotProps={{ htmlInput: { inputMode: "numeric" } }}
                                            sx={{ width: "14rem" }}
                                        />
                                        <TextField
                                            size="small"
                                            label={LC.geometry_column}
                                            value={geomColumn}
                                            onChange={e => setGeomColumn(e.target.value)}
                                            error={!!issueOf("geometry.column")}
                                            helperText={issueOf("geometry.column")}
                                            slotProps={{ htmlInput: { style: { fontFamily: "monospace" } } }}
                                            sx={{ width: "9rem" }}
                                        />
                                    </>
                                )}
                            </Box>
                            {copyNotes?.geometryFrom && geom !== "none" && (
                                <Typography variant="body2" sx={{ mt: 0.5, color: "warning.main" }}>{FormatText(LC.copy_geometry_from, { type: copyNotes.geometryFrom })}</Typography>
                            )}
                            {!!copyNotes?.droppedGeometry.length && (
                                <Typography variant="body2" sx={{ mt: 0.5, color: "warning.main" }}>{FormatText(LC.copy_geometry_dropped, { columns: copyNotes.droppedGeometry.join(", ") })}</Typography>
                            )}
                        </Box>

                        <Box>
                            <FormControlLabel
                                control={<Checkbox size="small" checked={append} onChange={e => setAppend(e.target.checked)} />}
                                label={<Typography variant="body2">{LC.append}</Typography>}
                            />
                            <Typography variant="caption" component="div" sx={{ color: "text.secondary", ml: 3.5 }}>{LC.append_hint}</Typography>
                        </Box>

                        {!columns.length && geom === "none" && <Alert severity="warning" sx={{ py: 0 }}>{LC.no_columns}</Alert>}
                        {!!issueOf("target.table") && !!table && <Alert severity="error" sx={{ py: 0 }}>{FormatText(LC.table_issue, { issue: issueOf("target.table") ?? "" })}</Alert>}
                        {shownError && <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>{shownError}</Alert>}
                    </Stack>
                    {explorerOpen && canExplore && (
                        <Box style={styles.explorer} sx={{ borderLeft: 1, borderColor: "divider", pl: 1 }}>
                            <Typography variant="caption" sx={{ color: "text.secondary", px: 0.5 }}>{LC.explorer_hint}</Typography>
                            <Box style={styles.explorerTree}>
                                <ExplorerTree
                                    enabled={canExplore}
                                    searchPath={searchPath}
                                    listByKey={listByKey}
                                    autoFocus={false}
                                    onInsert={(_text, kind, target) => fromExplorer(kind, target)}
                                />
                            </Box>
                        </Box>
                    )}
                </Box>
            </DialogContent>
            <DialogActions sx={{ borderTop: 1, borderColor: "divider" }}>
                <Button onClick={onClose}>{LC.cancel}</Button>
                <Button variant="contained" disabled={!canSubmit} onClick={() => void submit()}>{waiting ? LC.submitting : LC.submit}</Button>
            </DialogActions>
        </>
    )
}

/** Structure copy: after the lists of schemas and tables that can be created in arrive, builds the initial values from the source table and creates the fields */
const CopyTableBody = ({ copy, ...props }: CreateTableProps & { copy: CreateTableCopySource }) => {
    const L = useImportLocale()
    const LC = L.create_table
    const { GetFirst, GetRows } = UseApiManager()
    const targets = useQuery({ queryKey: ["imports", "targets"], queryFn: () => GetFirst<ImportTargets>("imports/targets").then(r => r ?? null) })
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
        // Build the initial values only once, when opened (do not recreate the fields if the lists change later)
    const [built, setBuilt] = useState<ReturnType<typeof copyPlanOf> | null>(null)
    if (!built && targets.isFetched && tables.isFetched) {
                // State update during render (the React-recommended pattern that avoids an effect)
        setBuilt(copyPlanOf(copy, tables.data ?? [], targets.data ?? null, (name, n) => FormatText(n > 1 ? LC.copy_label_n : LC.copy_label, { name, n: String(n) })))
    }
    if (!built) { return <DialogContent><Typography variant="body2" sx={{ color: "text.secondary", py: 2 }}>{LC.loading}</Typography></DialogContent> }
    const from = `${copy.detail.table_schema}.${copy.detail.table_name}`
    return (
        <CreateTableBody
            {...props}
            initial={built.initial}
            initialShowLabels={built.showLabels}
            columnFrom={built.columnFrom}
            copyNotes={built.notes}
            title={LC.copy_title}
            band={<Typography variant="body2" sx={{ px: 3, pt: 1.5, color: "text.secondary" }}>{FormatText(LC.copy_band, { table: from })}</Typography>}
        />
    )
}

/** Dialog to create an empty table (from "New table" in the data left pane, an AI draft, or "Copy structure" in the Info tab; fields are recreated every time it opens) */
export const CreateTableDialog = ({ open, copy, ...props }: CreateTableProps & { open: boolean, copy?: CreateTableCopySource }) => {
    const narrow = useMediaQuery(NARROW_QUERY)
        // Do not show the DB structure on the right on a narrow screen (a full-screen dialog has no room to put them side by side)
    const [explorerOpen, setExplorerOpen] = useState(readExplorerOpen)
    const shownExplorer = explorerOpen && !narrow
    const toggle = () => {
        writeExplorerOpen(!explorerOpen)
        setExplorerOpen(!explorerOpen)
    }
    return (
        <Dialog open={open} onClose={props.onClose} maxWidth={shownExplorer ? "lg" : "md"} fullWidth fullScreen={narrow}>
            {open && (copy
                ? <CopyTableBody {...props} copy={copy} explorerOpen={shownExplorer} onExplorerToggle={narrow ? undefined : toggle} />
                : <CreateTableBody {...props} explorerOpen={shownExplorer} onExplorerToggle={narrow ? undefined : toggle} />)}
        </Dialog>
    )
}
