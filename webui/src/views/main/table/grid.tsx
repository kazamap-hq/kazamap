import { GRID_FLUSH_STYLE, GRID_MARK_SELECTED_CLASS, GRID_MUTED_COLOR, GRID_ROW_CLASSES, gridSelectedMarkStyle } from "@_components/grid_styles"
import UseApiManager from "@_manager/api"
import { getDialog } from "@_src/components/useDialog"
import { useDataExportLocale, useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import {
    type CellEditorProps,
    type CellRenderContext,
    type CellValueChangeParams,
    type EditBuffer as GridEdits,
    type GridApi,
    type GridDataSource,
    type GridHeaderMenuAction,
    type GridQuery as GridConditions,
    type GridRowAction,
    type GridToolbarContext,
    KazamapGrid,
    type KazamapColumnDef,
    type KazamapGridPlugin,
    type LoadDistinctValues,
    useGridLocale,
} from "@kazamap/grid"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    CircularProgress,
    Chip,
    IconButton,
    MenuItem,
    Popover,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import type { AxiosError } from "axios"
import {
    GeomEditBlocker,
    IsTruncatedCell,
    ROWS_BLOCK_SIZE,
    ROWS_FILTER_OPS,
    ROWS_LIST_OPS,
    ROWS_TEXT_OPS,
    ROWS_UNARY_OPS,
    type BinaryCellSummary,
    type CellEditKind,
    type GeometryCellSummary,
    type RowsBlock,
    type RowsDistinct,
    type RowsErrorReason,
    type RowsFilter,
    type RowsFilterOp,
    type TableColumn,
    type TableColumnFilterKind,
    type TableRowDetail,
    type TruncatedCellSummary,
    type TableDetail,
    type TableRefreshErrorReason,
    type TableRefreshStatus,
    type TableRowGeom,
    type TablesScanResult,
    UNSORTABLE_TYPE_PREFIXES,
    cellEditKind,
} from "kazamap-shared/types/tables"
import { IsReservedImportColumn } from "kazamap-shared/types/import"
import { type Dispatch, type RefObject, type SetStateAction, createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { CellEditor, ValueDialog } from "./cell_editor"
import { type MetaMessage, useColumnHeaders, useSaveTableMeta } from "./column_label"
import { ColumnLabelDialog } from "./column_label_dialog"
import {
    EMPTY_BUFFER,
    type EditBuffer,
    IsEditableTable,
    addInsert,
    dropConflicts,
    formatTimestamptz,
    isLongValue,
    pendingCount,
    rebaseConflicts,
    removeInsert,
    setCell,
    setInsertCell,
    toggleDelete,
} from "./edit_buffer"
import { type EditSaver, type SaveError } from "./edit_save"
import { CountVertices, GeomEditPrivilegesOf, RowGeomPath } from "../geom_edit/editor"
import {
    DATE_FILTER_KINDS, EXTRA_FILTERS_COLUMN, type GridFilterKind, type GridJump, type GridQuery, type HoverChannel, NO_TEXT_TYPE_PREFIXES, isNumberType,
    toFilters, toGridQuery,
} from "./grid_state"
import { useMapColors } from "../map/utils"
import { AreaErrorBoundary, ErrorReportNumber } from "@_components/error_report"
import { Paren } from "@_locales/punct"

// Grid of the data tab. @kazamap/grid (Sheet Mode) draws it; this file connects it to kazamap's data:
// - Rows: read per block through dataSource. Fetching is cached per block of 100 rows with TanStack Query.
//   queryKey = ['rows', uid, sort, dir, filter, block] (['rows', uid] is reset after saving and REFRESH).
// - Sort and filter: the grid owns the conditions (clicking a heading, the filter row under the heading). It notifies TableView on every change,
//   and they are also used for the map's filter and the rank. Conditions the filter row cannot express (the toolbar's Add filter)
//   are kept in the same place as the filter of a hidden column (EXTRA_FILTERS_COLUMN).
// - Direct editing: the pending buffer (EditBuffer, edit_buffer.ts) is the source of truth. It is passed to the grid as values to overlay for display, and confirmations arrive in onCellValueChange.

const ROW_HEIGHT = 26
/** Row number column (position in the current order; "+" for an added row) */
const ROWNUM_COLUMN = "__kz_rownum"
/** Prefix of the id of a column group (the upper row above the headings). The rest is the name of the first column of the group */
const GROUP_COLUMN = "__kz_group_"
/** dataType of cells (the renderer and editor come from the plugins below). Numbers use the grid's number (the filter row becomes a number input); boolean stays the grid's default */
const VALUE_TYPE = "kz-value"
const GEOMETRY_TYPE = "kz-geometry"
const BINARY_TYPE = "kz-binary"
const NUMBER_TYPE = "number"
const BOOLEAN_TYPE = "boolean"
/** Date and date-time columns (make the filter row the grid's range of days; the renderer and editor stay kazamap's plugins) */
const DATE_TYPE = "date"
/** Prefix of the row id of rows without a key (an order where even ctid is unavailable). Keeps them from colliding with row keys and ids of added rows */
const NO_KEY_PREFIX = "\u0000row-"
/** A block whose neighbor is not at hand (read by OFFSET) is read only after scrolling has stopped for this long */
const SCROLL_SETTLE_MS = 150

type CellKind = "geometry" | "binary" | "number" | "boolean" | "timestamptz" | "other"

/** One grid row. cells follow the order of gridColumns (an added row is empty and its values are overlaid from the pending buffer) */
interface GridRow {
    id: string
    /** Row key (keys of GET rows; null for an added row or a row without a key) */
    key: string | null
    /** Position in the current order (for an added row, the position among added rows) */
    index: number
    insert: boolean
    cells: unknown[]
}

/** meta of a column definition (what the cell renderer and editor need) */
interface CellMeta {
    name: string
    type: string
    kind: CellKind
    editKind: CellEditKind | null
    hasDefault: boolean
}
const metaOf = (column: { meta?: unknown }) => column.meta as CellMeta

/** Writable table_type (VIEW / MVIEW / foreign tables are read-only) */
/** Interval to check the status while a REFRESH is running (REFRESH is asynchronous) */
const REFRESH_POLL_MS = 1000

const styles = {
    root: {
        position: "relative",
        height: "100%",
        minHeight: 0,
    },
    toolbar: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem",
        minHeight: "36px",
    },
    total: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.25rem",
        marginInlineStart: "auto",
    },
    // Text for when there are no rows (laid over just below the headings and the filter row; operations pass through to the grid below)
    empty: {
        position: "absolute",
        insetInline: 0,
        top: "8.5rem",
        textAlign: "center",
        pointerEvents: "none",
    },
    filterForm: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        padding: "1rem",
        width: "280px",
    },
    geomAction: {
        padding: "1px",
    },
} satisfies StyleSet

// "View on map" and "Edit shape" of a geometry cell (shown only on hover), and the border of a conflicted cell
const GEOM_ACTIONS_CLASS = "kz-table-grid-geom-actions"
const CONFLICT_CELL_CLASS = "kz-table-grid-cell-conflict"
const rootSx = {
    [`& .${GEOM_ACTIONS_CLASS}`]: {
        position: "absolute",
        right: "2px",
        top: "50%",
        transform: "translateY(-50%)",
        display: "flex",
        flexDirection: "row",
        borderRadius: "4px",
        bgcolor: "background.paper",
        // While hidden, make it transparent instead of using visibility so Tab still reaches it (pointer-events is also off so it cannot be pressed). It shows when focused
        opacity: 0,
        pointerEvents: "none",
    },
    [`& .kz-grid-td:hover .${GEOM_ACTIONS_CLASS}, & .${GEOM_ACTIONS_CLASS}:focus-within`]: { opacity: 1, pointerEvents: "auto" },
    [`& .kz-grid-td:has(> .${CONFLICT_CELL_CLASS})`]: { outline: 1, outlineColor: "error.main", outlineOffset: "-1px" },
} as const

const isSortableType = (type: string) => !UNSORTABLE_TYPE_PREFIXES.some(p => type.startsWith(p))

/** Operators usable for a column type (same as the server's check) */
const opsFor = (column: TableColumn): RowsFilterOp[] => ROWS_FILTER_OPS.filter(op => !ROWS_LIST_OPS.includes(op)) .filter(op =>
    ROWS_UNARY_OPS.includes(op)
    || (ROWS_TEXT_OPS.includes(op) ? !NO_TEXT_TYPE_PREFIXES.some(p => column.type.startsWith(p)) : isSortableType(column.type)))


/** reason of the API's error response (ResponseApiError). undefined if it cannot be read */
const errorReason = (e: unknown): RowsErrorReason | undefined =>
    ((e as AxiosError<{ reason?: RowsErrorReason }>)?.response?.data?.reason)

/** 4xx fails the same way, so do not retry */
const shouldRetry = (count: number, e: unknown) => {
    const status = (e as AxiosError)?.response?.status
    return count < 1 && !(status && status >= 400 && status < 500)
}

/**
 * Decides total (block 0's total plus what the loaded blocks reveal)
 * - If a block has fewer than 100 rows, that is the end (it is settled for both an estimate and an exact count)
 * - For an estimate, extend it to the row after the last full block (scrolling reads the next block to confirm)
 */
const resolveTotal = (blocks: RowsBlock[]): { total: number | null, estimated: boolean } => {
    const first = blocks.find(b => b.block === 0)
    if (!first) { return { total: null, estimated: false } }
    const ends = blocks.filter(b => b.data.length < ROWS_BLOCK_SIZE).map(b => b.block * ROWS_BLOCK_SIZE + b.data.length)
    if (ends.length) { return { total: Math.min(...ends), estimated: false } }
    const estimated = first.total_estimated === true || first.total == null
    if (!estimated) { return { total: first.total ?? 0, estimated } }
    const filled = Math.max(...blocks.map(b => (b.block + 1) * ROWS_BLOCK_SIZE + 1))
    return { total: Math.max(first.total ?? 0, filled), estimated }
}

/** Whether the boundary key of the neighboring block can be used (the rest can be read by keyset) */
const keyedBlock = (b: RowsBlock | undefined): b is RowsBlock =>
    !!b && b.key_kind !== "offset" && b.data.length === ROWS_BLOCK_SIZE

/** Waits ms. Rejects if signal is aborted meanwhile (the grid ignores the results of aborted reads) */
const settle = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
        clearTimeout(timer)
        reject(new DOMException("aborted", "AbortError"))
    }, { once: true })
})

// ---- Cells ----

/** Text of a cell (the unit per column kind) */
interface CellLabels {
    points: string
    bytes: string
}

/** Text of a cell value. NULL and columns omitted from an added row are shown by the caller */
const formatCell = (value: unknown, kind: CellKind, labels: CellLabels): { text: string, muted?: boolean } => {
    if (value === null || value === undefined) { return { text: "NULL", muted: true } }
    if (kind === "timestamptz" && typeof value === "string") { return { text: formatTimestamptz(value) } }
    if (kind === "geometry") {
        // An unsaved geometry (GeoJSON edited on the map) is shown in the same form, counting its vertices
        const g = "coordinates" in (value as object)
            ? { type: (value as { type: string }).type.toUpperCase(), points: CountVertices(value) }
            : value as GeometryCellSummary
        return { text: `${g.type} · ${g.points.toLocaleString()} ${labels.points}`, muted: true }
    }
    if (kind === "binary") {
        return { text: `<${(value as BinaryCellSummary).bytes.toLocaleString()} ${labels.bytes}>`, muted: true }
    }
    // A long value cut at one block. Editing fetches the full text again
    if (IsTruncatedCell(value)) { return { text: `${value.__kazamap_truncated}…` } }
    if (typeof value === "object") { return { text: JSON.stringify(value) } }
    return { text: String(value) }
}

/** What cells and editors (drawn inside the grid) read from TableGrid */
interface TableGridContextValue {
    edits: EditBuffer
    labels: CellLabels
    /** Full text of a value cut at one block (the full text if fetched, otherwise the value as is) */
    fullOf: (key: string | null, column: string, raw: unknown) => unknown
    /** Fetches the full text. undefined if it cannot be fetched */
    loadFull: (key: string, column: string, summary: TruncatedCellSummary) => Promise<unknown>
    /** Geometry column that can be fitted on the map -> whether its shape can be edited (edit: existing row = UPDATE, insert: added row = INSERT) */
    mapActions: ReadonlyMap<string, { edit: boolean, insert: boolean }>
    onShowOnMap?: (key: string, column: string) => void
    onEditGeom?: (key: string, column: string) => void
}
const TableGridContext = createContext<TableGridContextValue | null>(null)

/** Whether that row has a pending value in that column */
const isChanged = (edits: EditBuffer, row: GridRow, column: string) => row.insert
    ? column in (edits.inserts.find(i => i.id === row.id)?.values ?? {})
    : !!row.key && column in (edits.updates[row.key]?.set ?? {})

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation()

/** Value cell (number, text, date-time, json, geometry, binary; boolean uses the grid's default checkbox) */
const TableCell = ({ value: shown, row, column, columnId }: CellRenderContext<GridRow>) => {
    const { grid: L } = useTableLocale()
    const g = use(TableGridContext)
    if (!g) { return null }
    const { kind, hasDefault } = metaOf(column)
    const changed = isChanged(g.edits, row, columnId)
    const value = changed ? shown : g.fullOf(row.key, columnId, shown)
    // A column of an added row with no value uses the default
    const { text, muted } = row.insert && !changed ? { text: hasDefault ? "DEFAULT" : "NULL", muted: true } : formatCell(value, kind, g.labels)
    const isNull = muted && ["NULL", "DEFAULT"].includes(text)
    const deleted = !!row.key && g.edits.deletes.includes(row.key)
    // A cell that was changed in a conflicted row (shows the current value in the title)
    const conflict = row.key && row.key in g.edits.conflicts ? g.edits.conflicts[row.key] : undefined
    const current = conflict && changed ? conflict[columnId] : undefined
    const mapAction = !row.insert && row.key && g.onShowOnMap ? g.mapActions.get(columnId) : undefined
    // For an added row, the shape is drawn in the shape editing screen (no button to fit the map)
    const insertEdit = row.insert && g.onEditGeom && g.mapActions.get(columnId)?.insert
    return (
        <>
            <span
                className={conflict !== undefined && changed ? CONFLICT_CELL_CLASS : undefined}
                style={muted ? { ...GRID_MUTED_COLOR, fontStyle: isNull ? "italic" : undefined } : undefined}
                title={current !== undefined ? `${L.edit.current_value}: ${formatCell(current, kind, g.labels).text}` : text}
            >
                {text}
            </span>
            {mapAction && (
                // Do not pass it on to the row's click (select / deselect) and double click (edit)
                <span className={GEOM_ACTIONS_CLASS} onClick={stop} onDoubleClick={stop}>
                    <Tooltip title={L.cell.show_on_map}>
                        <IconButton size="small" style={styles.geomAction} onClick={() => g.onShowOnMap!(row.key!, columnId)} aria-label={L.cell.show_on_map}>
                            <Icon.ZoomTo sx={{ fontSize: 14 }} />
                        </IconButton>
                    </Tooltip>
                    {mapAction.edit && !deleted && g.onEditGeom && (
                        <Tooltip title={L.cell.edit_geom}>
                            <IconButton size="small" style={styles.geomAction} onClick={() => g.onEditGeom!(row.key!, columnId)} aria-label={L.cell.edit_geom} data-tour="table.geom.edit">
                                <Icon.EditGeometry sx={{ fontSize: 14 }} />
                            </IconButton>
                        </Tooltip>
                    )}
                </span>
            )}
            {insertEdit && (
                <span className={GEOM_ACTIONS_CLASS} onClick={stop} onDoubleClick={stop}>
                    <Tooltip title={L.cell.edit_geom}>
                        <IconButton size="small" style={styles.geomAction} onClick={() => g.onEditGeom!(row.id, columnId)} aria-label={L.cell.edit_geom}>
                            <Icon.EditGeometry sx={{ fontSize: 14 }} />
                        </IconButton>
                    </Tooltip>
                </span>
            )}
        </>
    )
}

/**
 * Cell editor. json and long text use a dialog; others use an input over the cell.
 * A long value cut at one block is opened after fetching the full text with GET /tables/:uid/rows/:pk (using the cut value as old would conflict; it does not open if it cannot be fetched)
 */
const TableCellEditor = ({ value: shown, row, column, columnId, onCommit, onCancel }: CellEditorProps<GridRow>) => {
    const g = use(TableGridContext)
    const { type, editKind } = metaOf(column)
    const changed = !!g && isChanged(g.edits, row, columnId)
    const known = !g || changed ? shown : g.fullOf(row.key, columnId, shown)
    const pending = !row.insert && !changed && IsTruncatedCell(known) ? known : null
    const loadFull = g?.loadFull
    const key = row.key
    useEffect(() => {
        if (!pending || !key || !loadFull) { return }
        let alive = true
        void loadFull(key, columnId, pending).then(full => { if (alive && full === undefined) { onCancel() } })
        return () => { alive = false }
        // Only once at open (pending becomes null when the full text arrives)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
    // A column of an added row with no value starts empty
    const value = row.insert && !changed ? null : known
    const [expanded, setExpanded] = useState(false)
    if (!g || !editKind || pending) { return null }
    const props = { kind: editKind, type, column: columnId, value, onCommit, onCancel }
    // Even if a cell's editor crashes, the table and pending edits remain (the dialog stops editing when closed)
    return expanded || isLongValue(editKind, value)
        ? <AreaErrorBoundary onClose={onCancel}><ValueDialog {...props} /></AreaErrorBoundary>
        : <AreaErrorBoundary variant="row"><CellEditor {...props} onExpand={() => setExpanded(true)} /></AreaErrorBoundary>
}

// Not recreated on every render (the grid recreates the editor)
const PLUGINS: KazamapGridPlugin[] = [{
    name: "kazamap-table-cell",
    dataTypes: [VALUE_TYPE, GEOMETRY_TYPE, BINARY_TYPE, NUMBER_TYPE, DATE_TYPE],
    renderCell: ctx => <TableCell {...(ctx as CellRenderContext<GridRow>)} />,
    // NULL and columns omitted from an added row (DEFAULT) are also drawn here
    renderNull: true,
    editor: TableCellEditor,
}]

/**
 * Popover to add a filter
 */
/**
 * Heading rows: adjacent columns with the same text in the upper row become one column group (column groups of kazamap-grid; the order of columns is not changed).
 * A group with a single column is not made a group
 */
const groupColumns = (leaves: KazamapColumnDef<GridRow>[], labels: Map<string, string> | undefined): KazamapColumnDef<GridRow>[] => {
    if (!labels?.size) { return leaves }
    const defs: KazamapColumnDef<GridRow>[] = []
    for (let i = 0; i < leaves.length;) {
        const label = labels.get(leaves[i].id ?? "")
        let end = i + 1
        while (label !== undefined && end < leaves.length && labels.get(leaves[end].id ?? "") === label) { end++ }
        if (end - i > 1) {
            defs.push({ id: `${GROUP_COLUMN}${leaves[i].id}`, header: label, columns: leaves.slice(i, end) })
        } else {
            defs.push(leaves[i])
        }
        i = end
    }
    return defs
}

const FilterEditor = ({ columns, anchor, onClose, onAdd }: {
    columns: TableColumn[]
    anchor: HTMLElement | null
    onClose: () => void
    onAdd: (filter: RowsFilter) => void
}) => {
    const { grid: L } = useTableLocale()
    const [column, setColumn] = useState(columns[0]?.name ?? "")
    const [op, setOp] = useState<RowsFilterOp>("eq")
    const [value, setValue] = useState("")
    const target = columns.find(c => c.name === column)
    const ops = target ? opsFor(target) : []
    const unary = ROWS_UNARY_OPS.includes(op)
    const canApply = !!target && ops.includes(op) && (unary || value !== "")

    const apply = () => {
        if (!canApply) { return }
        onAdd(unary ? { column, op } : { column, op, value })
        setValue("")
    }

    return (
        <Popover open={!!anchor} anchorEl={anchor} onClose={onClose} anchorOrigin={{ vertical: "bottom", horizontal: "left" }}>
            <Box style={styles.filterForm} component="form" onSubmit={e => { e.preventDefault(); apply() }}>
                <TextField select size="small" label={L.filter.column} value={column} onChange={e => {
                    const next = columns.find(c => c.name === e.target.value)
                    setColumn(e.target.value)
                    // If the operator cannot be used for the column type, move to the first usable one
                    if (next && !opsFor(next).includes(op)) { setOp(_.first(opsFor(next)) ?? "is_null") }
                }}>
                    {columns.map(c => <MenuItem key={c.name} value={c.name}>{c.name}</MenuItem>)}
                </TextField>
                <TextField select size="small" label={L.filter.op} value={op} onChange={e => setOp(e.target.value as RowsFilterOp)}>
                    {ops.map(o => <MenuItem key={o} value={o}>{L.filter.ops[o]}</MenuItem>)}
                </TextField>
                {!unary && (
                    <TextField size="small" label={L.filter.value} value={value} onChange={e => setValue(e.target.value)} autoFocus />
                )}
                <Button type="submit" variant="contained" size="small" disabled={!canApply}>{L.filter.apply}</Button>
            </Box>
        </Popover>
    )
}

/**
 * Grid of the data tab. The grid owns the sort and filter conditions and tells the parent (TableView) through onConditionsChange on every change
 * (they are also used for the map's filter and the rank). Changing conditions from outside and jumping to a row go through apiRef (setQuery, scrollToIndex)
 */
export const TableGrid = ({ detail, apiRef, conditions, onConditionsChange, filterKinds, jump, selected, onSelectedChange, hover, edits, onEditsChange, saver, onShowOnMap, onEditGeom, onShowHistory, onExport }: {
    detail: TableDetail
    /** Operations on the grid (owned by TableView; it calls setQuery when narrowing to one row from the map) */
    apiRef: RefObject<GridApi | null>
    /** Current conditions of the grid (the ones notified through onConditionsChange) */
    conditions: GridConditions
    onConditionsChange: (conditions: GridConditions) => void
    /** Column -> kind of input in the filter row under the heading (TableView also uses it to turn conditions into the API's shape) */
    filterKinds: ReadonlyMap<string, GridFilterKind>
    jump: GridJump | null
    /** Key of the selected row (owned by TableView and shared with the map; the shape of TABLE_LAYER_KEY_PROPERTY) */
    selected: string | null
    onSelectedChange: (key: string | null) => void
    /** Tells the map the key of the hovered row */
    hover?: HoverChannel
    /** Pending buffer of direct editing (owned by TableView) */
    edits: EditBuffer
    onEditsChange: Dispatch<SetStateAction<EditBuffer>>
    /** Saving (owned by TableView and shared with the map toolbar; edit_save.ts) */
    saver: EditSaver
    /** From a geometry cell to the map (fits the map to the row's shape; with edit, opens shape editing and selects the row) */
    onShowOnMap?: (key: string, column: string) => void
    /** Opens the shape editing screen from a geometry cell (the cell's button and double click) */
    onEditGeom?: (key: string, column: string) => void
    /** Opens the history of the selected row (history tab). Not passed if history cannot be read */
    onShowHistory?: (key: string) => void
    /** Opens the data export dialog (the argument is the columns visible now, in this order). Not passed without export privilege */
    onExport?: (columns: string[]) => void
}) => {
    const { grid: L, column_label: LC, column_filter: LF } = useTableLocale()
    const LE = L.edit
    const LX = useDataExportLocale()
    const { messages: LG } = useGridLocale()
    const { GetFirst, Post } = UseApiManager()
    const queryClient = useQueryClient()
    const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null)
    // The marker of the selected row uses the same color as the map's selected
    const selectedColor = useMapColors().highlight.selected

    // Columns readable by the effective role (column_privileges of GET /tables/:uid). The server narrows columns by the same check
    const gridColumns = useMemo(() => {
        const readable = detail.column_privileges ? new Set(detail.column_privileges.filter(c => c.select).map(c => c.name)) : null
        return (detail.columns ?? []).filter(c => !readable || readable.has(c.name))
    }, [detail.columns, detail.column_privileges])

    const cellKinds = useMemo(() => {
        const geoms = new Set((detail.geom_columns ?? []).map(g => g.name))
        return new Map<string, CellKind>(gridColumns.map(c => [c.name,
            geoms.has(c.name) ? "geometry"
                : c.type === "bytea" ? "binary"
                    : isNumberType(c.type) ? "number"
                        : cellEditKind(c.type) === "boolean" ? "boolean"
                            : cellEditKind(c.type) === "timestamptz" ? "timestamptz" : "other"]))
    }, [gridColumns, detail.geom_columns])

    // ---- Fetching blocks ----
    const query = useMemo<GridQuery>(() => toGridQuery(conditions, filterKinds), [conditions, filterKinds])
    const rowsKeyOf = (q: GridQuery) => ["rows", detail.uid, q.sort, q.dir, q.filters.length ? JSON.stringify(q.filters) : null] as const
    const rowsKey = rowsKeyOf(query)

    // Keyset if the boundary key of the neighboring block is known, otherwise OFFSET (when jumping far)
    const fetchBlock = async (q: GridQuery, block: number): Promise<RowsBlock> => {
        const key = rowsKeyOf(q)
        const prev = block > 0 ? queryClient.getQueryData<RowsBlock>([...key, block - 1]) : undefined
        const next = queryClient.getQueryData<RowsBlock>([...key, block + 1])
        const params = _.pickBy({
            block,
            sort: q.sort ?? undefined,
            dir: q.dir ?? undefined,
            filter: q.filters.length ? JSON.stringify(q.filters) : undefined,
            total: block === 0 ? "1" : undefined,
            after: keyedBlock(prev) ? JSON.stringify(prev.last_key) : undefined,
            before: !keyedBlock(prev) && keyedBlock(next) ? JSON.stringify(next.first_key) : undefined,
        }, v => v !== undefined)
        const res = await GetFirst<RowsBlock>(`tables/${encodeURIComponent(detail.uid)}/rows`, params)
        if (!res) { throw new Error("empty rows response") }
        return res
    }
    const loadBlock = (q: GridQuery, block: number) => queryClient.fetchQuery({
        queryKey: [...rowsKeyOf(q), block],
        queryFn: () => fetchBlock(q, block),
        staleTime: Infinity,
        retry: shouldRetry,
    })

    // Block 0 holds total and the kind of key (key_kind), so subscribe to the one for the current conditions (also used to decide whether editing is possible).
    // When saving, REFRESH or the refresh button resets ['rows', uid], it is refetched and the effect below makes the grid reread too
    const first = useQuery({ queryKey: [...rowsKey, 0], queryFn: () => fetchBlock(query, 0), staleTime: Infinity, retry: shouldRetry })
    const block0 = first.data
    const [loadError, setLoadError] = useState<unknown>(null)

    // Added rows (before saving) show at the top of the grid. A row's index shifts by the number of added rows
    const insertCount = edits.inserts.length

    // Current values read by dataSource (which is not recreated)
    const latest = useRef({ inserts: edits.inserts, gridColumns, filterKinds, loadBlock, rowsKeyOf })
    useEffect(() => { latest.current = { inserts: edits.inserts, gridColumns, filterKinds, loadBlock, rowsKeyOf } })

    const dataSource = useMemo<GridDataSource<GridRow>>(() => ({
        blockSize: ROWS_BLOCK_SIZE,
        getRows: async ({ startRow, endRow, filters, sorting, signal }) => {
            const { inserts, gridColumns: columns, filterKinds: kinds, loadBlock: load, rowsKeyOf: keyOf } = latest.current
            const q = toGridQuery({ filters, sorting }, kinds)
            const key = keyOf(q)
            const cached = (block: number) => queryClient.getQueryData<RowsBlock>([...key, block])
            // Range of server rows shifted by the number of added rows (to is exclusive)
            const from = Math.max(0, startRow - inserts.length)
            const to = endRow - inserts.length
            // Block 0 holds total, so always read it
            const blocks = _.uniq([0, ...(to > from ? _.range(Math.floor(from / ROWS_BLOCK_SIZE), Math.floor((to - 1) / ROWS_BLOCK_SIZE) + 1) : [])])
            // While the scrollbar is dragged far, blocks that are only passed over are not fetched by OFFSET (the grid aborts passed-over reads).
            // Only blocks whose neighbor is at hand (cheap to read by keyset) are read at once
            if (blocks.some(b => b !== 0 && !cached(b) && !keyedBlock(cached(b - 1)) && !keyedBlock(cached(b + 1)))) {
                await settle(SCROLL_SETTLE_MS, signal)
            }
            const loaded = new Map((await Promise.all(blocks.map(b => load(q, b)))).map(b => [b.block, b]))
            setLoadError((prev: unknown) => prev === null ? prev : null)

            const all = queryClient.getQueriesData<RowsBlock>({ queryKey: key }).flatMap(([, b]) => b ? [b] : [])
            // If the MVIEW generation (relfilenode) differs between blocks, it was REFRESHed elsewhere, so drop the block cache
            if (_.uniq(all.map(b => b.generation).filter(g => g !== null)).length > 1) {
                void queryClient.resetQueries({ queryKey: ["rows", detail.uid] })
            }

            const rows: GridRow[] = inserts.slice(startRow, endRow).map((insert, i) => ({ id: insert.id, key: null, index: startRow + i, insert: true, cells: [] }))
            const indexes = new Map<RowsBlock, number[]>()
            for (let i = from; i < to; i++) {
                const block = loaded.get(Math.floor(i / ROWS_BLOCK_SIZE))
                const data = block?.data[i % ROWS_BLOCK_SIZE]
                if (!block || !data) { break }
                const at = indexes.get(block) ?? columns.map(c => block.columns.indexOf(c.name))
                indexes.set(block, at)
                const rowKey = block.keys?.[i % ROWS_BLOCK_SIZE] ?? null
                rows.push({ id: rowKey ?? `${NO_KEY_PREFIX}${i}`, key: rowKey, index: i, insert: false, cells: at.map(j => data[j]) })
            }
            return { rows, totalCount: (resolveTotal(all).total ?? 0) + inserts.length }
        },
    }), [queryClient, detail.uid])

    // When ['rows', uid] is reset and block 0 is fetched again, make the grid reread its rows at the current position too (when conditions change, the grid reads from the top)
    const firstLoaded = useRef({ key: "", at: 0 })
    const rowsKeyText = JSON.stringify(rowsKey)
    useEffect(() => {
        // Right after a reset (not arrived yet) it is 0. Compared with the previous time when it arrives
        if (!first.dataUpdatedAt) { return }
        const prev = firstLoaded.current
        firstLoaded.current = { key: rowsKeyText, at: first.dataUpdatedAt }
        if (prev.key === rowsKeyText && prev.at !== first.dataUpdatedAt) { void apiRef.current?.refresh() }
    }, [rowsKeyText, first.dataUpdatedAt, apiRef])

    // When the number of added rows changes, row positions shift, so reread (blocks are only rebuilt from the cache at hand)
    const insertIds = edits.inserts.map(i => i.id).join("\n")
    const shownInsertIds = useRef(insertIds)
    useEffect(() => {
        if (shownInsertIds.current === insertIds) { return }
        shownInsertIds.current = insertIds
        void apiRef.current?.refresh()
    }, [insertIds, apiRef])

    // Jump from the map. If the neighbor of the target block is not cached, it is read by OFFSET (once, with the same scan as the rank's count).
    // The number of added rows is read through a ref (so adding a row does not jump again)
    const insertCountRef = useRef(insertCount)
    useEffect(() => { insertCountRef.current = insertCount }, [insertCount])
    useEffect(() => {
        if (jump) { apiRef.current?.scrollToIndex(jump.index + insertCountRef.current, { align: "center" }) }
    }, [jump, apiRef])

    // ---- Direct editing ----
    // Editing is possible only when the table is structurally writable (is_writable: table / partitioned with a PK), the key is the PK and the effective role has the privilege.
    // For the _live view of an append table, which INSERTs a version into the base and REFRESHes _live, it needs INSERT on the base and REFRESH of _live.
    // kz_ columns are written by kazamap. PG makes the final decision on privileges (the API returns 403); this is for the UI
    const append = detail.append_edit
    const editable = block0?.key_kind === "primary" && IsEditableTable(detail)
    const appendInsert = useMemo(() => new Map((append?.columns ?? []).map(c => [c.name, c.insert && !IsReservedImportColumn(c.name)])), [append])
    const columnPrivileges = useMemo(() => new Map((detail.column_privileges ?? []).map(c => [c.name, c])), [detail.column_privileges])
    const editKinds = useMemo(() => {
        const geoms = new Set((detail.geom_columns ?? []).map(g => g.name))
        return new Map(gridColumns.map(c => [c.name, geoms.has(c.name) ? null : cellEditKind(c.type)]))
    }, [gridColumns, detail.geom_columns])
    // Geometry columns that can be fitted on the map (only columns the geometry fetch API can read; see below) and whether the shape of that column can be edited (UPDATE)
    const mapActions = useMemo(() => new Map((detail.geom_columns ?? [])
        .filter(g => GeomEditBlocker(g) === null)
        .map(g => {
            const p = GeomEditPrivilegesOf(detail, g.name)
            return [g.name, { edit: p.update, insert: p.insert }]
        })), [detail])
    const geomColumnNames = useMemo(() => new Set((detail.geom_columns ?? []).map(g => g.name)), [detail.geom_columns])
    const canUpdate = (column: string) => editable && !!editKinds.get(column) && (append ? appendInsert.get(column) === true : columnPrivileges.get(column)?.update === true)
    const canInsertColumn = (column: string) => editable && !!editKinds.get(column) && (append ? appendInsert.get(column) === true : columnPrivileges.get(column)?.insert === true)
    const canInsert = editable && (append ? append.insert : detail.privileges?.insert === true)
    const canDelete = editable && (append ? append.insert : detail.privileges?.delete === true)
    const canEdit = canInsert || canDelete || gridColumns.some(c => canUpdate(c.name))
    const pending = pendingCount(edits)
    const conflictCount = Object.keys(edits.conflicts).length
    const { saving, saveError, setSaveError, saved, setSaved, save, refreshLayers } = saver

    /** Whether the cell can be edited (called from editable of the column definition; the definitions are not recreated, so current values are read through a ref) */
    const canEditCell = (row: GridRow, column: string) =>
        !(row.key && edits.deletes.includes(row.key)) && (row.insert ? canInsertColumn(column) : canUpdate(column) && !!row.key)
    const canEditCellRef = useRef(canEditCell)
    useEffect(() => { canEditCellRef.current = canEditCell })

    // Heading display names and the upper row: display name of a column (kazamap alias, then kz[name] of the column comment), then the scenario of open data.
    // The upper row is the scenario's text. A column with a display name shows the display name in the heading and the column name below it (headerSubLabel of the grid; clicking copies it)
    const headers = useColumnHeaders(detail)
    // Change display name in the right-click menu of a heading (headerMenuActions of the grid). Only for those who can change the display settings, and only for table columns
    const [labelColumn, setLabelColumn] = useState<string | null>(null)
    const gridColumnNames = useMemo(() => new Set(gridColumns.map(c => c.name)), [gridColumns])
    // Kind of filter for text columns (properties.column_filters). When switched, an old-shape filter on that column is removed
    const saveMeta = useSaveTableMeta(detail)
    const [metaMessage, setMetaMessage] = useState<MetaMessage | null>(null)
    const setColumnFilter = async (id: string, kind: TableColumnFilterKind) => {
        const res = await saveMeta({ column_filters: { [id]: kind === "search" ? null : kind } })
        if (!res.ok) { setMetaMessage(res.message); return }
        apiRef.current?.setQuery({ filters: conditions.filters.filter(f => f.id !== id) })
    }
    const headerMenuActions: GridHeaderMenuAction[] | undefined = detail.can_edit_meta ? [{
        id: "column_label", label: LC.menu, icon: <Icon.Rename sx={{ fontSize: 16 }} />,
        hidden: id => !gridColumnNames.has(id), onClick: setLabelColumn,
    }, {
        id: "column_filter_select", label: LF.select, icon: <Icon.PickFromList sx={{ fontSize: 16 }} />,
        hidden: id => filterKinds.get(id) !== "text", onClick: id => void setColumnFilter(id, "select"),
    }, {
        id: "column_filter_search", label: LF.search, icon: <Icon.Search sx={{ fontSize: 16 }} />,
        hidden: id => filterKinds.get(id) !== "select", onClick: id => void setColumnFilter(id, "search"),
    }] : undefined
    // Clicking a heading copies the real name (column name). Sorting is only around the marker at the right end (onHeaderClick of the grid)
    const copyColumnName = async (id: string) => {
        if (!gridColumnNames.has(id) || !navigator.clipboard) return false
        return navigator.clipboard.writeText(id).then(() => true, () => false)
    }

    // List of values to choose from for a column (GET .../rows/distinct). Passes the filters of other columns (given by the grid; its own column is not included) in the API's shape
    const loadDistinctValues = useCallback<LoadDistinctValues>(async ({ columnId, search, filters, signal }) => {
        const filter = toFilters(filters, latest.current.filterKinds)
        const res = await GetFirst<RowsDistinct>(`tables/${encodeURIComponent(detail.uid)}/rows/distinct`, _.pickBy({
            column: columnId,
            search: search || undefined,
            filter: filter.length ? JSON.stringify(filter) : undefined,
        }, v => v !== undefined), { signal })
        return res?.values ?? []
    }, [GetFirst, detail.uid])

    const columns = useMemo<KazamapColumnDef<GridRow>[]>(() => [
        {
            id: ROWNUM_COLUMN, header: "", accessorFn: row => row.insert ? "+" : (row.index + 1).toLocaleString(), size: 64, pinned: "left",
            enableSorting: false, enableResizing: false, enablePinning: false, hideInToolPanel: true, floatingFilter: false,
            cellStyle: { textAlign: "end", ...GRID_MUTED_COLOR },
        },
        // Where the conditions of Add filter are kept (a column that is not shown; hidden by initialColumnState)
        { id: EXTRA_FILTERS_COLUMN, header: "", accessorFn: () => "", enableSorting: false, enableHiding: false, hideInToolPanel: true, floatingFilter: false },
        ...groupColumns(gridColumns.map((c, i): KazamapColumnDef<GridRow> => {
            const kind = cellKinds.get(c.name) ?? "other"
            const filterKind = filterKinds.get(c.name)
            const label = headers.labels.get(c.name)
            return {
                id: c.name,
                ...(label ? { header: label, headerSubLabel: c.name } : { header: c.name }),
                // Pending values are overlaid for display, so rows are held by position in the row (accessorKey)
                accessorKey: `cells.${i}`,
                dataType: filterKind && DATE_FILTER_KINDS.includes(filterKind) ? DATE_TYPE
                    : ({ geometry: GEOMETRY_TYPE, binary: BINARY_TYPE, number: NUMBER_TYPE, boolean: BOOLEAN_TYPE } as Partial<Record<CellKind, string>>)[kind] ?? VALUE_TYPE,
                meta: { name: c.name, type: c.type, kind, editKind: editKinds.get(c.name) ?? null, hasDefault: !!c.default } satisfies CellMeta,
                size: kind === "number" ? 110 : kind === "geometry" ? 170 : 160,
                minSize: 60,
                enableSorting: isSortableType(c.type),
                enableMultiSort: false,
                sortDescFirst: false,
                floatingFilter: filterKind === "text" ? { operator: "contains" }
                    : filterKind === "select" ? { distinct: true, loadDistinctValues }
                        : !!filterKind,
                editable: row => canEditCellRef.current(row, c.name),
                nullable: !c.not_null,
                cellStyle: kind === "number" ? { textAlign: "end" } : undefined,
            }
        }), headers.groups),
    ], [gridColumns, cellKinds, editKinds, filterKinds, headers, loadDistinctValues])

    // Turns the pending buffer into the shape the grid overlays (row id -> column id -> value). The buffer is the source of truth, so original is not used
    const gridEdits = useMemo<GridEdits>(() => {
        const names = new Set(gridColumns.map(c => c.name))
        const overlay = (values: Record<string, unknown>) =>
            Object.fromEntries(Object.entries(values).filter(([name]) => names.has(name)).map(([name, value]) => [name, { value, original: undefined }]))
        return {
            ...Object.fromEntries(Object.entries(edits.updates).map(([key, u]) => [key, overlay(u.set)])),
            ...Object.fromEntries(edits.inserts.map(i => [i.id, overlay(i.values)])),
        }
    }, [edits.updates, edits.inserts, gridColumns])

    /**
     * Full text of a long value cut at one block. Fetched with GET /tables/:uid/rows/:pk when editing starts (using the cut value as old would conflict).
     * Kept together with the cut value (summary) at that time, and not used if rereading the block shows a changed value
     */
    const [fullCells, setFullCells] = useState<Record<string, Record<string, { summary: TruncatedCellSummary, value: unknown }>>>({})
    const fullOf = (key: string | null | undefined, column: string, raw: unknown): unknown => {
        if (!key || !IsTruncatedCell(raw)) { return raw }
        const full = fullCells[key]?.[column]
        return full && _.isEqual(full.summary, raw) ? full.value : raw
    }
    const loadFull = async (key: string, column: string, summary: TruncatedCellSummary): Promise<unknown> => {
        const fetched = await GetFirst<TableRowDetail>(`tables/${encodeURIComponent(detail.uid)}/rows/${encodeURIComponent(key)}`).catch(() => undefined)
        const i = fetched?.columns.indexOf(column) ?? -1
        if (!fetched || i < 0) { return undefined }
        const value = fetched.row[i]
        setFullCells(prev => ({ ...prev, [key]: { ...prev[key], [column]: { summary, value } } }))
        return value
    }

    /** Confirms a cell value (an existing row is compared with the value at load time; a cut value with the full text) */
    const commitCell = ({ row, columnId, newValue }: CellValueChangeParams<GridRow>) => {
        const key = row.key
        if (row.insert) {
            onEditsChange(b => setInsertCell(b, row.id, columnId, newValue))
        } else if (key) {
            const original = fullOf(key, columnId, row.cells[gridColumns.findIndex(c => c.name === columnId)])
            onEditsChange(b => setCell(b, key, columnId, newValue, original))
        }
        setSaved(null)
    }

    /**
     * Overwrites conflicted rows on top of the current values. For geometry columns (edited on the map), fetches the current hash again from the geometry fetch API and uses it as old
     * (the geometry in a conflict response is a summary, so it has no hash). If it cannot be fetched, null (it conflicts again and the banner shows again)
     */
    const rebase = async () => {
        const geoms = new Set((detail.geom_columns ?? []).map(g => g.name))
        const targets = Object.keys(edits.conflicts).flatMap(key => Object.keys(edits.updates[key]?.set ?? {}).filter(c => geoms.has(c)).map(c => [key, c] as const))
        const hashes = await Promise.all(targets.map(async ([key, column]) => {
            try {
                const g = await GetFirst<TableRowGeom>(RowGeomPath(detail.uid, key, column))
                return [key, column, g?.hash ?? null] as const
            } catch (e) {
                console.warn("[TABLE_GRID]", "geom hash for rebase failed", e)
                return [key, column, null] as const
            }
        }))
        const geomOld: Record<string, Record<string, string | null>> = {}
        hashes.forEach(([key, column, hash]) => { geomOld[key] = { ...geomOld[key], [column]: hash } })
        onEditsChange(b => rebaseConflicts(b, geomOld))
        setSaveError(null)
    }

    const discard = () => {
        onEditsChange(EMPTY_BUFFER)
        setSaveError(null)
    }

    const saveErrorText = (e: SaveError): string => {
        if (e.reason === "conflict") { return LE.errors.conflict.replace("{n}", String(conflictCount)) }
        const failure = e.detail && "op" in e.detail ? e.detail : null
        // The geometry is invalid (self-intersection and so on; st_isvalid on PG; message is st_isvalidreason)
        const text = failure?.code === "invalid_geometry" ? LE.errors.invalid_geometry
            : e.reason in LE.errors ? LE.errors[e.reason as keyof typeof LE.errors] : LE.errors.save_failed
        const where = failure ? LE.position.replace("{op}", LE.ops[failure.op]).replace("{n}", String(failure.index + 1)) : ""
        const target = failure?.constraint ?? failure?.column
        return [where, text, target ? `${Paren(target)}` : "", e.message ? `\n${e.message}` : ""].join("")
    }

    /**
     * Drops the block cache and fetches again, including the estimated row count. Map tiles are fetched again too: layers shown raise cache_buster
     * (the tile-server and browser tile caches are per ?v=, so after changing the DB outside kazamap, tiles stay old until this is pressed).
     * Layers whose registration failed (untraceable, no privilege and so on) are registered again
     */
    const reload = () => {
        void queryClient.resetQueries({ queryKey: ["rows", detail.uid] })
        void queryClient.invalidateQueries({ queryKey: ["table", detail.uid] })
        void refreshLayers()
        void queryClient.resetQueries({ queryKey: ["table_layer", detail.uid], predicate: q => q.state.status === "error" })
    }

    // ---- REFRESH of an MVIEW (asynchronous: start with POST, then poll GET until the status is no longer running) ----
    const isMview = detail.table_type === "mview"
    const refreshInfo = isMview ? detail.refresh : null
    const refreshKey = ["table", detail.uid, "refresh"]
    const [refreshError, setRefreshError] = useState<{ reason: TableRefreshErrorReason, message?: string | null } | null>(null)
    const refreshStatus = useQuery({
        queryKey: refreshKey,
        queryFn: async () => {
            const prev = queryClient.getQueryData<TableRefreshStatus | null>(refreshKey)
            const next = (await GetFirst<TableRefreshStatus>(`tables/${encodeURIComponent(detail.uid)}/refresh`)) ?? null
            // When it leaves running (whether it is ours or run by another user or another api), fetch again. REFRESH changes the MVIEW's contents,
            // so raise ?v= and refetch the map tiles too. On failure, tell the user (the contents did not change)
            if (prev?.status === "running" && next && next.status !== "running") {
                if (next.status === "failed") {
                    setRefreshError({ reason: next.reason ?? "refresh_failed", message: next.message })
                } else {
                    reload()
                }
            }
            return next
        },
        enabled: isMview,
        retry: false,
        refetchInterval: q => q.state.data?.status === "running" ? REFRESH_POLL_MS : false,
    })
    const refreshing = refreshStatus.data?.status === "running"

    /**
     * Before the refresh button acts, checks whether the table's structure in the DB (columns, privileges, comments) differs from tables_info (GET /tables/:uid/scan; it does not write).
     * If it differs, asks in a dialog, and on OK updates the structure of this table only (POST /tables/:uid/scan; same as the right click in the data list).
     * If it could not be checked, it silently goes on to the refetch
     */
    const checkStructure = async () => {
        const path = `tables/${encodeURIComponent(detail.uid)}/scan`
        let diff: TablesScanResult | undefined
        try {
            diff = await GetFirst<TablesScanResult>(path)
        } catch (e) {
            console.warn("[TABLE_GRID]", "structure check failed", e)
            return
        }
        if (!diff || !(diff.updated + diff.removed + diff.added)) { return }
        const ok = await getDialog().confirm(diff.removed ? L.structure.removed : L.structure.changed, { title: L.structure.title, okLabel: L.structure.ok })
        if (!ok) { return }
        try {
            const res = await Post<{ result?: boolean, reason?: string }, true>(path, undefined, { responseRaw: true, validateStatus: s => [200, 409].includes(s) })
            if (!res.data?.result) {
                await getDialog().alert(res.data?.reason === "scan_running" ? L.structure.running : L.structure.failed, { severity: "error" })
                return
            }
        } catch (e) {
            console.error("[TABLE_GRID]", "structure update failed", e)
            await getDialog().alert(L.structure.failed, { severity: "error" })
            return
        }
        // Candidates of the data list and SQL completion (["tables", "catalog"]; prefix match). The detail (["table", uid]) is refetched by reload
        void queryClient.invalidateQueries({ queryKey: ["tables"] })
    }

    /** Refresh button. For an MVIEW with privilege, REFRESH and then refetch (if CONCURRENTLY cannot be used, confirm that reads will be blocked) */
    const refresh = async () => {
        setRefreshError(null)
        await checkStructure()
        if (!refreshInfo?.allowed) {
            reload()
            return
        }
        if (!refreshInfo.concurrently && !await getDialog().confirm(refreshInfo.populated ? L.mview.exclusive_confirm : L.mview.unpopulated_confirm)) {
            return
        }
        try {
            const res = await Post<{ rows?: TableRefreshStatus[], reason?: TableRefreshErrorReason }, true>(
                `tables/${encodeURIComponent(detail.uid)}/refresh`, {}, { responseRaw: true, validateStatus: s => s < 500 })
            const started = res.status === 202 ? res.data?.rows?.[0] : undefined
            if (started) {
                queryClient.setQueryData(refreshKey, started)
                return
            }
            // If it is running elsewhere, wait for it to finish and then refetch
            if (res.data?.reason === "refresh_running") {
                void queryClient.invalidateQueries({ queryKey: refreshKey })
                return
            }
            setRefreshError({ reason: res.data?.reason ?? "refresh_failed" })
        } catch (e) {
            console.error("[TABLE_GRID]", "refresh failed", e)
            setRefreshError({ reason: "refresh_failed" })
        }
    }
    const refreshTitle = !isMview ? L.refresh
        : refreshing ? L.mview.running
            : refreshInfo?.allowed ? (refreshInfo.concurrently ? L.mview.refresh : L.mview.refresh_exclusive)
                : L.mview.refresh_readonly

    // ---- Add filter (conditions the filter row under the heading cannot express; kept as the filter of EXTRA_FILTERS_COLUMN) ----
    const extraFilters = (conditions.filters.find(f => f.id === EXTRA_FILTERS_COLUMN)?.value as RowsFilter[] | undefined) ?? []
    const setExtraFilters = (next: RowsFilter[]) => apiRef.current?.setQuery({
        filters: [...conditions.filters.filter(f => f.id !== EXTRA_FILTERS_COLUMN), ...(next.length ? [{ id: EXTRA_FILTERS_COLUMN, value: next }] : [])],
    })
    const addFilter = (filter: RowsFilter) => {
        setExtraFilters([...extraFilters, filter])
        setFilterAnchor(null)
    }

    // Row actions (the right-end column and the row's right-click menu). Only one of them appears on a row
    const toggleDeleteRow = (row: GridRow) => {
        const key = row.key
        if (!key) { return }
        onEditsChange(b => toggleDelete(b, key))
        setSaved(null)
    }
    const isDeleted = (row: GridRow) => !!row.key && edits.deletes.includes(row.key)
    const rowActions: GridRowAction<GridRow>[] = [
        ...(insertCount ? [{
            id: "remove_insert", label: LE.remove_insert, icon: <Icon.Remove sx={{ fontSize: 16 }} />, hidden: (row: GridRow) => !row.insert,
            onClick: (row: GridRow) => onEditsChange(b => removeInsert(b, row.id)),
        }] : []),
        ...(canDelete ? [
            {
                id: "delete_row", label: LE.delete_row, icon: <Icon.Delete sx={{ fontSize: 16 }} />, danger: true, shortcut: ["Mod+Delete", "Mod+Backspace"],
                hidden: (row: GridRow) => row.insert || !row.key || isDeleted(row), onClick: toggleDeleteRow,
            },
            {
                id: "undo_delete", label: LE.undo_delete, icon: <Icon.UndoDelete sx={{ fontSize: 16 }} />, shortcut: ["Mod+Delete", "Mod+Backspace"],
                hidden: (row: GridRow) => !isDeleted(row), onClick: toggleDeleteRow,
            },
        ] : []),
    ]

    const reason = errorReason(loadError)
    const errorText = !loadError ? null
        : reason && reason in L.errors ? L.errors[reason as keyof typeof L.errors]
            : ["invalid_column", "invalid_sort", "invalid_filter", "invalid_cursor"].includes(reason ?? "") ? L.errors.invalid_request
                : L.errors.load_failed

    /** Toolbar: refresh, filter, count. Called every time the grid redraws (each time a block arrives), so the count is decided here from the cache */
    const renderToolbar = (ctx: GridToolbarContext<GridRow>) => {
        const { total, estimated } = resolveTotal(queryClient.getQueriesData<RowsBlock>({ queryKey: rowsKey }).flatMap(([, b]) => b ? [b] : []))
        return (
            <>
                <Box style={styles.toolbar} sx={{ borderBottom: 1, borderColor: "divider" }}>
                    <Tooltip title={refreshTitle}>
                        <span>
                            <IconButton size="small" onClick={() => void refresh()} disabled={refreshing}>
                                {refreshing ? <CircularProgress size={16} /> : <Icon.Reload fontSize="small" />}
                            </IconButton>
                        </span>
                    </Tooltip>
                    {refreshing && <Chip size="small" color="info" variant="outlined" label={L.mview.running_chip} />}
                    <Button size="small" startIcon={<Icon.Add />} onClick={e => setFilterAnchor(e.currentTarget)} disabled={!gridColumns.length}>
                        {L.filter.add}
                    </Button>
                    {canInsert && (
                        <Button size="small" startIcon={<Icon.AddRow />} onClick={() => {
                            onEditsChange(addInsert)
                            apiRef.current?.scrollToIndex(0, { align: "start" })
                        }}>
                            {LE.add_row}
                        </Button>
                    )}
                    {onShowHistory && (
                        <Tooltip title={LE.row_history_hint}>
                            <span>
                                <Button size="small" startIcon={<Icon.History />} onClick={() => { if (selected) { onShowHistory(selected) } }} disabled={!selected}>
                                    {LE.row_history}
                                </Button>
                            </span>
                        </Tooltip>
                    )}
                    {block0 && !canEdit && (
                        <Tooltip title={LE.readonly_hint}>
                            <Icon.ReadOnly sx={{ fontSize: 16, color: "text.disabled" }} />
                        </Tooltip>
                    )}
                    {pending > 0 && (
                        <>
                            <Chip size="small" color="warning" variant="outlined" label={LE.pending.replace("{n}", String(pending))} />
                            <Button size="small" onClick={discard} disabled={saving}>{LE.discard}</Button>
                            <Button size="small" variant="contained" onClick={() => void save()} disabled={saving}
                                startIcon={saving ? <CircularProgress size={12} color="inherit" /> : undefined}>
                                {LE.save}
                            </Button>
                        </>
                    )}
                    {extraFilters.map((f, i) => (
                        <Chip
                            key={`${f.column}:${f.op}:${f.value ?? ""}:${i}`}
                            size="small"
                            label={`${f.column} ${L.filter.ops[f.op]}${ROWS_UNARY_OPS.includes(f.op) ? "" : ` ${f.value}`}`}
                            onDelete={() => setExtraFilters(extraFilters.filter((_f, at) => at !== i))}
                        />
                    ))}
                    {/* Also clears the filters of the filter row */}
                    {ctx.filterCount > 0 && (
                        <Button size="small" onClick={ctx.clearFilters}>{L.filter.clear}</Button>
                    )}
                    <Box style={styles.total} sx={{ color: "text.secondary" }}>
                        {block0 && (
                            <Tooltip title={L.key_kinds[block0.key_kind]}>
                                <Icon.Info sx={{ fontSize: 16, color: block0.key_kind === "offset" ? "warning.main" : "text.disabled" }} />
                            </Tooltip>
                        )}
                        {total !== null && (
                            <Tooltip title={estimated ? L.approx_hint : ""}>
                                <Typography variant="caption">
                                    {`${estimated ? `${L.approx} ` : ""}${total.toLocaleString()} ${L.rows}`}
                                </Typography>
                            </Tooltip>
                        )}
                        {onExport && (
                            <Tooltip title={LX.action}>
                                <IconButton size="small" aria-label={LX.action} data-tour="table.export" onClick={() => {
                                    // Visible columns (excluding columns hidden in the column panel and internal ones such as the row number; in screen order)
                                    const names = new Set(gridColumns.map(c => c.name))
                                    onExport(ctx.table.getVisibleLeafColumns().map(c => c.id).filter(id => names.has(id)))
                                }}>
                                    <Icon.Export fontSize="small" />
                                </IconButton>
                            </Tooltip>
                        )}
                        {ctx.toggleColumnsPanel && (
                            <Tooltip title={LG.toolbar.columnsPanel}>
                                <IconButton size="small" onClick={ctx.toggleColumnsPanel} color={ctx.isColumnsPanelOpen ? "primary" : "default"} aria-pressed={ctx.isColumnsPanelOpen}>
                                    <Icon.ColumnsPanel fontSize="small" />
                                </IconButton>
                            </Tooltip>
                        )}
                    </Box>
                </Box>

                {errorText && <Alert severity={reason === "statement_timeout" ? "warning" : "error"} sx={{ borderRadius: 0, py: 0 }}>{errorText}</Alert>}
                {refreshError && (
                    <Alert severity={refreshError.reason === "refresh_running" ? "info" : refreshError.reason === "refresh_busy" ? "warning" : "error"} sx={{ borderRadius: 0, py: 0, whiteSpace: "pre-line" }} onClose={() => setRefreshError(null)}>
                        {[L.mview.errors[refreshError.reason] ?? L.mview.errors.refresh_failed, refreshError.message].filter(Boolean).join("\n")}
                    </Alert>
                )}
                {saveError && (
                    <Alert
                        severity={saveError.reason === "conflict" ? "warning" : "error"}
                        sx={{ borderRadius: 0, py: 0, whiteSpace: "pre-line" }}
                        onClose={() => setSaveError(null)}
                        action={saveError.reason === "conflict" && conflictCount > 0 ? (
                            <>
                                <Button size="small" color="inherit" onClick={() => void rebase()}>{LE.rebase}</Button>
                                <Button size="small" color="inherit" onClick={() => { onEditsChange(dropConflicts); setSaveError(null) }}>{LE.drop_conflicts}</Button>
                            </>
                        ) : undefined}
                    >
                        {saveErrorText(saveError)}
                        <ErrorReportNumber report={saveError.report} hint />
                    </Alert>
                )}
                {metaMessage && (
                    <Alert severity={metaMessage.severity} sx={{ borderRadius: 0, py: 0 }} onClose={() => setMetaMessage(null)}>{metaMessage.text}</Alert>
                )}
                {saved && (
                    <Alert severity="success" sx={{ borderRadius: 0, py: 0 }} onClose={() => setSaved(null)}>
                        {LE.saved.replace("{inserted}", String(saved.inserted)).replace("{updated}", String(saved.updated)).replace("{deleted}", String(saved.deleted))}
                    </Alert>
                )}
            </>
        )
    }

    const context: TableGridContextValue = {
        edits, labels: { points: L.cell.points, bytes: L.cell.bytes }, fullOf, loadFull, mapActions, onShowOnMap, onEditGeom,
    }
    const selectedRowIds = useMemo(() => selected ? [selected] : [], [selected])
    /** Whether the grid's row id is a row key (added rows and rows without a key cannot be selected) */
    const isRowKey = (id: string) => !id.startsWith(NO_KEY_PREFIX) && !edits.inserts.some(i => i.id === id)

    return (
        <Box
            style={styles.root}
            sx={rootSx}
            onMouseLeave={() => hover?.set(null)}
            // The row of a double click (edit) stays selected (reselect it even if the first click deselected it; grid cells do not propagate dblclick upward, so it is received in the capture phase).
            // A double click on a geometry cell (not edited inside the grid) opens the shape editing screen (except on the cell's buttons; added rows too.
            // If the column cannot be opened or there is no privilege, the opener (TableView) tells the reason)
            onDoubleClickCapture={e => {
                const target = e.target as Element
                const id = target.closest<HTMLElement>("tr[data-row-id]")?.dataset.rowId
                if (!id || id.startsWith(NO_KEY_PREFIX)) { return }
                const insert = edits.inserts.some(i => i.id === id)
                if (!insert && id !== selected) { onSelectedChange(id) }
                const column = target.closest<HTMLElement>("[data-column-id]")?.dataset.columnId
                if (column && onEditGeom && geomColumnNames.has(column) && !edits.deletes.includes(id) && !target.closest(`.${GEOM_ACTIONS_CLASS}`)) {
                    onEditGeom(id, column)
                }
            }}
        >
            <TableGridContext value={context}>
                <KazamapGrid
                    apiRef={apiRef}
                    dataSource={dataSource}
                    columns={columns}
                    getRowId={row => row.id}
                    plugins={PLUGINS}
                    rowHeight={ROW_HEIGHT}
                    toolbar={renderToolbar}
                    initialColumnState={{ visibility: { [EXTRA_FILTERS_COLUMN]: false } }}
                    onQueryChange={onConditionsChange}
                    onError={setLoadError}
                    edits={gridEdits}
                    onCellValueChange={commitCell}
                    rowActions={rowActions}
                    rowActionsWidth={34}
                    headerMenuActions={headerMenuActions}
                    onHeaderClick={copyColumnName}
                    getRowClassName={row => row.insert ? GRID_ROW_CLASSES.inserted
                        : isDeleted(row) ? GRID_ROW_CLASSES.deleted
                            : row.key && row.key in edits.conflicts ? GRID_ROW_CLASSES.conflict : undefined}
                    rowSelection="single"
                    selectedRowIds={selectedRowIds}
                    // One click selects, or deselects if already selected (the grid reports with the same id)
                    onSelectionChange={(_rows, ids) => {
                        const id = _.first(ids)
                        if (id === undefined) { onSelectedChange(null) } else if (isRowKey(id)) { onSelectedChange(id === selected ? null : id) }
                    }}
                    // Esc deselects the selected row (an Esc while editing a cell goes to the editor)
                    onCellKeyDown={e => { if (e.key === "Escape" && selected) { onSelectedChange(null) } }}
                    onRowHover={row => hover?.set(row && !row.insert ? row.key : null)}
                    className={GRID_MARK_SELECTED_CLASS}
                    style={{ ...GRID_FLUSH_STYLE, ...gridSelectedMarkStyle(selectedColor) }}
                    aria-label={`${detail.table_schema}.${detail.table_name}`}
                />
            </TableGridContext>
            {/* The table remains even if the filter editor or the column display name dialog crashes */}
            <AreaErrorBoundary onClose={() => setFilterAnchor(null)}>
                <FilterEditor columns={gridColumns} anchor={filterAnchor} onClose={() => setFilterAnchor(null)} onAdd={addFilter} />
            </AreaErrorBoundary>
            {labelColumn && (
                <AreaErrorBoundary onClose={() => setLabelColumn(null)}>
                <ColumnLabelDialog
                    key={labelColumn}
                    detail={detail}
                    column={labelColumn}
                    fallback={headers.fallbacks.get(labelColumn)}
                    onClose={() => setLabelColumn(null)}
                />
                </AreaErrorBoundary>
            )}
            {!gridColumns.length && <Typography variant="body2" style={styles.empty} sx={{ color: "text.disabled" }}>{L.no_columns}</Typography>}
            {!!gridColumns.length && block0 && block0.data.length === 0 && insertCount === 0 && (
                <Typography variant="body2" style={styles.empty} sx={{ color: "text.disabled" }}>{L.no_rows}</Typography>
            )}
        </Box>
    )
}
