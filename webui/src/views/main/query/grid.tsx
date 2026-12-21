import { GRID_FLUSH_STYLE, GRID_MARK_SELECTED_CLASS, GRID_MUTED_COLOR, gridSelectedMarkStyle } from "@_components/grid_styles"
import { useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { type GridApi, type GridQuery, KazamapGrid, type KazamapColumnDef, type KazamapGridPlugin } from "@kazamap/grid"
import { Box } from "@mui/material"
import _ from "ansuko"
import type { QueryColumn, QueryGeometryCell, QuerySort } from "kazamap-shared/types/queries"
import type { BinaryCellSummary } from "kazamap-shared/types/tables"
import { useEffect, useMemo, useRef, useState } from "react"
import { formatTimestamptz } from "../table/edit_buffer"
import { useMapColors } from "../map/utils"
import { SORTABLE_KINDS, compareCells } from "./state"

// Result grid of the query tab. Read only, drawn by @kazamap/grid (Sheet Mode).
// When all rows are loaded at once, sorting is client side. bigint / numeric are not compared as strings:
// the per-type comparison (compareCells in query/state.ts) is passed as sortingFn.
// With lazy load, sorting is left to the server (serverSort), and onNearEnd loads more near the end.
// Looks like the data tab grid (table/grid.tsx).

const ROW_HEIGHT = 26
/** Row number column (position in the result; unchanged by sorting) */
const ROWNUM_COLUMN = "__kz_rownum"
/** id prefix of column groups (the upper row of multi-row headers) */
const GROUP_COLUMN = "__group_"
/** dataType of result cells (rendered by the plugin below) */
const CELL_TYPE = "kz-query-cell"

/** A row is the result array itself. index is its position in the result (matched with map features) */
interface ResultRow {
    index: number
    values: unknown[]
}

/** Column meta (what cell rendering needs; plugins cannot use hooks, so texts are passed here too) */
interface CellMeta {
    column: QueryColumn
    labels: { points: string, bytes: string, noSrid: string }
}

const styles = {
    root: {
        flex: 1,
        minHeight: 0,
        height: "100%",
    },
} satisfies StyleSet

const NUMERIC_KINDS = ["integer", "decimal", "float"]
/** Load more when a row within this many from the end is visible (lazy load) */
const NEAR_END_ROWS = 30

/** Cell text (the grid renders NULL itself) */
const formatCell = (value: unknown, { column, labels }: CellMeta): { text: string, muted?: boolean } => {
    if (column.kind === "geometry") {
        // Without geojson (row summaries in the style editor data tab), no "cannot show on map" mark
        const g = value as QueryGeometryCell
        return { text: `${g.type} · ${g.points.toLocaleString()} ${labels.points}${g.geojson === null ? ` · ${labels.noSrid}` : ""}`, muted: true }
    }
    if (column.kind === "binary") {
        return { text: `<${(value as BinaryCellSummary).bytes.toLocaleString()} ${labels.bytes}>`, muted: true }
    }
    if (column.kind === "timestamptz" && typeof value === "string") { return { text: formatTimestamptz(value) } }
    if (typeof value === "object") { return { text: JSON.stringify(value) } }
    return { text: String(value) }
}

const metaOf = (column: { meta?: unknown }) => column.meta as CellMeta

// Not recreated on every render (the grid would recreate its editors)
const PLUGINS: KazamapGridPlugin[] = [{
    name: "kazamap-query-cell",
    dataTypes: [CELL_TYPE],
    renderCell: ({ value, column }) => {
        const { text, muted } = formatCell(value, metaOf(column))
        return <span style={muted ? GRID_MUTED_COLOR : undefined} title={text.length > 20 ? text : undefined}>{text}</span>
    },
    toText: (value, column) => formatCell(value, metaOf(column)).text,
}]

const toSorting = (sort: QuerySort | null | undefined): GridQuery["sorting"] => sort ? [{ id: String(sort.column), desc: sort.desc }] : []

/**
 * Result grid. selectedRow: highlights the selected row (position in the result, shared with the map). onSelectRow: row click or Esc changes it.
 * onHoverRow: row under the cursor (highlighted on the map).
 * resetKey: scrolls to the top when it changes (pass a per-run value, not the rows array, so loading more lazily does not reset).
 * serverSort: when given, sorting is server side (rows arrive sorted). onNearEnd: called near the end.
 * headerParts: header parts per column (same order as columns; when the import preview builds headers from 2+ rows). For columns
 * with 2+ parts, the first goes to the upper row (merged with neighbors that match) and the rest to the lower row.
 * subLabels: names under the header (same order as columns, null for none; the column names after import in the import preview,
 * same form as display name + column name in the data grid).
 * cellSelection: cell range selection (drag, Shift+click, Shift+arrows; Mod+C copies as TSV). Clicking a cell no longer selects
 * the row, so use it only where rows are not selected (the style editor data tab).
 */
export const QueryGrid = ({ columns, rows, selectedRow, onSelectRow, onHoverRow, resetKey, serverSort, onNearEnd, headerParts, subLabels, cellSelection = false }: {
    columns: QueryColumn[]
    rows: unknown[][]
    selectedRow?: number | null
    onSelectRow?: (index: number | null) => void
    /** Row and column under the cursor (result column position; null outside result columns, e.g. the row number). Map tiles highlight by the cell value */
    onHoverRow?: (index: number | null, column?: number | null) => void
    resetKey: string | number
    serverSort?: { value: QuerySort | null, onChange: (sort: QuerySort | null) => void }
    /** The argument is the number of rows shown */
    onNearEnd?: (shown: number) => void
    headerParts?: (string[] | null)[]
    subLabels?: (string | null)[]
    cellSelection?: boolean
}) => {
    const { grid: LG, query: L } = useTableLocale()
    const rootRef = useRef<HTMLDivElement>(null)
    const apiRef = useRef<GridApi>(null)
    // Selected row highlight uses the same color as selected on the map
    const selectedColor = useMapColors().highlight.selected

    const data = useMemo<ResultRow[]>(() => rows.map((values, index) => ({ index, values })), [rows])
    const columnDefs = useMemo<KazamapColumnDef<ResultRow>[]>(() => {
        const labels: CellMeta["labels"] = { points: LG.cell.points, bytes: LG.cell.bytes, noSrid: L.no_srid_short }
        const partsOf = (i: number) => {
            const parts = headerParts?.[i]
            return parts && parts.length > 1 ? parts : null
        }
        // Column names may repeat, so the id is the position
        const leaves = columns.map((c, i): KazamapColumnDef<ResultRow> => ({
            id: String(i),
            header: partsOf(i)?.slice(1).join("_") ?? c.name,
            ...subLabels?.[i] ? { headerSubLabel: subLabels[i]! } : {},
            accessorFn: row => row.values[i],
            dataType: CELL_TYPE,
            meta: { column: c, labels } satisfies CellMeta,
            size: NUMERIC_KINDS.includes(c.kind) ? 110 : c.kind === "geometry" ? 170 : 160,
            minSize: 60,
            enableSorting: SORTABLE_KINDS.includes(c.kind),
            enableMultiSort: false,
            sortDescFirst: false,
            sortingFn: (a, b) => compareCells(c.kind, a.original.values[i], b.original.values[i]),
            cellStyle: NUMERIC_KINDS.includes(c.kind) ? { textAlign: "end" } : undefined,
        }))
        // Multi-row headers: adjacent columns with the same upper part become one column group (kazamap-grid column groups)
        const defs: KazamapColumnDef<ResultRow>[] = []
        let open: { top: string, columns: KazamapColumnDef<ResultRow>[] } | null = null
        leaves.forEach((leaf, i) => {
            const top = partsOf(i)?.[0] ?? null
            if (top === null) { open = null; defs.push(leaf); return }
            if (open?.top === top) { open.columns.push(leaf); return }
            open = { top, columns: [leaf] }
            defs.push({ id: `${GROUP_COLUMN}${i}`, header: top, columns: open.columns })
        })
        return [
            {
                id: ROWNUM_COLUMN, header: "", accessorFn: row => row.index + 1, size: 56, pinned: "left",
                enableSorting: false, enableResizing: false, enablePinning: false, hideInToolPanel: true, floatingFilter: false,
                cellStyle: { textAlign: "end", ...GRID_MUTED_COLOR },
            },
            ...defs,
        ]
    }, [columns, headerParts, subLabels, LG, L])

    // ---- Sorting ----
    // With serverSort, sorting is server side (the grid only reports the order). The grid sort and serverSort.value are kept in sync:
    // changes in the grid call onChange; outside changes (e.g. a new run cleared the sort) go to the grid.
    const [initialSorting] = useState(() => toSorting(serverSort?.value))
    const gridSorting = useRef(initialSorting)
    const serverSortRef = useRef(serverSort)
    useEffect(() => { serverSortRef.current = serverSort })
    const onQueryChange = (query: GridQuery) => {
        gridSorting.current = query.sorting
        const server = serverSortRef.current
        if (!server) { return }
        const first = _.first(query.sorting)
        const next = first ? { column: Number(first.id), desc: first.desc } : null
        if (!_.isEqual(next, server.value ?? null)) { server.onChange(next) }
    }
    const serverSorting = serverSort ? JSON.stringify(toSorting(serverSort.value)) : null
    useEffect(() => {
        if (serverSorting === null || serverSorting === JSON.stringify(gridSorting.current)) { return }
        apiRef.current?.setQuery({ sorting: JSON.parse(serverSorting) as GridQuery["sorting"] })
    }, [serverSorting])

    // Back to the top on a new run or sort change
    useEffect(() => { apiRef.current?.scrollToIndex(0, { align: "start" }) }, [resetKey])

    // Lazy load: load more near the end (the caller checks loading state and whether more exists). Checked on scroll and when rows grow.
    // Uses the DOM scroll position (right after a new run, the check should see the position after the scroll-to-top above).
    useEffect(() => {
        const el = rootRef.current?.querySelector<HTMLElement>(".kz-grid-scroll-viewport")
        if (!onNearEnd || !el) { return }
        const check = () => {
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - NEAR_END_ROWS * ROW_HEIGHT) { onNearEnd(rows.length) }
        }
        check()
        el.addEventListener("scroll", check, { passive: true })
        return () => el.removeEventListener("scroll", check)
    }, [onNearEnd, rows.length])

    // Clicking a header copies the column name. Sorting is only around the sort icon at the right end (grid onHeaderClick, same as the data tab)
    const copyColumnName = async (id: string) => {
        const name = columns[Number(id)]?.name
        if (!/^\d+$/.test(id) || name === undefined || !navigator.clipboard) return false
        return navigator.clipboard.writeText(name).then(() => true, () => false)
    }

    const selectedId = selectedRow === null || selectedRow === undefined ? null : String(selectedRow)
    const selectedRowIds = useMemo(() => selectedId === null ? [] : [selectedId], [selectedId])

    return (
        <Box ref={rootRef} style={styles.root} onMouseLeave={() => onHoverRow?.(null)}>
            <KazamapGrid
                apiRef={apiRef}
                data={data}
                columns={columnDefs}
                getRowId={row => String(row.index)}
                plugins={PLUGINS}
                rowHeight={ROW_HEIGHT}
                toolbar={false}
                enableFloatingFilter={false}
                enableColumnsToolPanel={false}
                manualSorting={!!serverSort}
                initialColumnState={{ sorting: initialSorting }}
                onQueryChange={onQueryChange}
                onHeaderClick={copyColumnName}
                selectionMode={cellSelection ? "cell" : "row"}
                rowSelection={onSelectRow ? "single" : false}
                selectedRowIds={selectedRowIds}
                // Clicking the selected row again clears it (the grid reports the same id)
                onSelectionChange={(_rows, ids) => onSelectRow?.(ids.length && ids[0] !== selectedId ? Number(ids[0]) : null)}
                onCellKeyDown={e => { if (e.key === "Escape" && onSelectRow && selectedId !== null) { onSelectRow(null) } }}
                // Cell under the cursor (column id is the result column position; null for the row number column)
                onCellHover={cell => onHoverRow?.(cell ? cell.row.index : null, cell && /^\d+$/.test(cell.columnId) ? Number(cell.columnId) : null)}
                className={GRID_MARK_SELECTED_CLASS}
                style={{ ...GRID_FLUSH_STYLE, ...gridSelectedMarkStyle(selectedColor) }}
            />
        </Box>
    )
}
