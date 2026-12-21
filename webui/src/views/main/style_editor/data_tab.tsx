import UseApiManager from "@_manager/api"
import { useStyleEditorLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, CircularProgress, Typography } from "@mui/material"
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import type { Layer } from "kazamap-shared/types/layers"
import { QUERY_LIMIT_MAX, QUERY_PAGE_SIZE, type QueryColumn, type QueryColumnKind, type QueryRunResult, type QuerySort } from "kazamap-shared/types/queries"
import { ROWS_BLOCK_SIZE, type RowsBlock } from "kazamap-shared/types/tables"
import { use, useEffect, useMemo, useRef, useState } from "react"
import { useColumnHeaders, useTableDetail } from "../table/column_label"
import { isNumberType } from "../table/grid_state"
import { CanReadLayerData, LayerDataActionsContext, OpenableTableUid } from "../layer/actions"
import { QueryGrid } from "../query/grid"
import { mergePages, nextOffset } from "../query/state"

// Data tab of the style editor. Shows the layer's data read-only. To edit it, the buttons below go to the table view or open the dialog that edits the SQL.
// - Table layer: reads only the rows shown on the map, with GET /tables/:uid/rows plus the layer filter (source.filter; the same RowsFilter as the grid).
//   The sublayer filter (a MapLibre expression) is not applied.
// - Query layer: runs the saved SQL with its search_path through POST /queries/run (read_only), up to the first QUERY_LIMIT_MAX rows.
// - Both page by QUERY_PAGE_SIZE rows; sorting is done on the server. It is drawn with the result grid of the query tab (query_grid.tsx).
//   Rows are not selected, so the grid uses cell range selection (Mod+C copies as TSV).
// Only the owner and admin can read it. Whether to show the tab is decided by the placing side (style_editor.tsx) with CanReadLayerData.

const styles = {
    root: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
    },
    head: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.375rem 0.75rem",
        flexShrink: 0,
    },
    grid: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
    },
    center: {
        display: "flex",
        justifyContent: "center",
        padding: "1.5rem",
    },
} satisfies StyleSet

/** Body of an API failure (reason, message). */
const errorText = (e: unknown, fallback: string) => {
    const data = (e as AxiosError<{ message?: string }>)?.response?.data
    return data?.message ? `${fallback}\n${data.message}` : fallback
}

/** Table column type -> column kind of the result grid (used for drawing and sorting). */
const kindOf = (type: string, geoms: ReadonlySet<string>, name: string): QueryColumnKind =>
    geoms.has(name) ? "geometry"
        : type === "bytea" ? "binary"
            : isNumberType(type) ? "decimal"
                : type === "boolean" ? "boolean"
                    : type.startsWith("timestamp") && type.includes("with time zone") ? "timestamptz"
                        : type === "json" || type === "jsonb" ? "json"
                            : "other"

export const DataTab = ({ layer }: { layer: Layer }) => {
    const L = useStyleEditorLocale().data_tab
    const actions = use(LayerDataActionsContext)
    const tableUid = OpenableTableUid(layer)
    const sql = layer.source.kind === "query" ? layer.source.sql : null

    if (!CanReadLayerData(layer)) { return null }
    return (
        <Box style={styles.root}>
            {layer.source.kind === "table"
                ? tableUid ? <TableLayerData layer={layer} tableUid={tableUid} /> : <Alert severity="info" sx={{ m: 1.5 }}>{L.table_unavailable}</Alert>
                : sql ? <QueryLayerData layer={layer} sql={sql} /> : null}
            {actions && (
                <Box style={styles.head} sx={{ borderTop: 1, borderColor: "divider" }}>
                    <Typography variant="caption" sx={{ flex: 1, color: "text.secondary" }}>{L.edit_hint}</Typography>
                    {tableUid && <Button size="small" startIcon={<Icon.Table />} onClick={() => actions.openTable(tableUid)}>{L.open_table}</Button>}
                    {sql && actions.editSql && <Button size="small" startIcon={<Icon.Code />} onClick={() => actions.editSql!(layer)}>{L.edit_sql}</Button>}
                </Box>
            )}
        </Box>
    )
}

/** Shows the number of loaded rows ("n rows or more" if there are more). */
const CountLine = ({ text, loading }: { text: string, loading: boolean }) => (
    <Box style={styles.head} sx={{ borderBottom: 1, borderColor: "divider" }}>
        <Typography variant="caption" sx={{ color: "text.secondary" }}>{text}</Typography>
        {loading && <CircularProgress size={12} />}
    </Box>
)

const TableLayerData = ({ layer, tableUid }: { layer: Layer, tableUid: string }) => {
    const L = useStyleEditorLocale().data_tab
    const { GetFirst } = UseApiManager()
    const detail = useTableDetail(tableUid)
    const { labels } = useColumnHeaders(detail.data)
    const [sort, setSort] = useState<QuerySort | null>(null)
    const filter = layer.source.kind === "table" && layer.source.filter?.length ? JSON.stringify(layer.source.filter) : undefined

    // Column names (columns of the response) are decided at block 0. Sorting goes column position -> column name (right after sorting these are the previous result's column names; the previous result stays until the new one is read)
    const names = useRef<string[]>([])
    const pages = useInfiniteQuery<RowsBlock>({
        queryKey: ["layer_data", layer.uid, "rows", tableUid, filter ?? null, sort],
        initialPageParam: { block: 0, after: null as (string | null)[] | null },
        queryFn: async ({ pageParam }) => {
            const { block, after } = pageParam as { block: number, after: (string | null)[] | null }
            const sortColumn = sort ? names.current.at(sort.column) : undefined
            const res = await GetFirst<RowsBlock>(`tables/${encodeURIComponent(tableUid)}/rows`, {
                block,
                ...filter ? { filter } : {},
                ...sortColumn ? { sort: sortColumn, dir: sort!.desc ? "desc" : "asc" } : {},
                ...block === 0 ? { total: "1" } : {},
                ...after ? { after: JSON.stringify(after) } : {},
            })
            if (!res) { throw new Error("empty rows response") }
            return res
        },
        getNextPageParam: last => last.data.length >= ROWS_BLOCK_SIZE ? { block: last.block + 1, after: last.last_key } : undefined,
        placeholderData: keepPreviousData,
        staleTime: Infinity,
        retry: false,
        refetchOnWindowFocus: false,
    })
    const first = pages.data?.pages[0]
    useEffect(() => { if (first) { names.current = first.columns } }, [first])

    const columns = useMemo<QueryColumn[]>(() => {
        if (!first) { return [] }
        const types = new Map((detail.data?.columns ?? []).map(c => [c.name, c.type]))
        const geoms = new Set((detail.data?.geom_columns ?? []).map(g => g.name))
        return first.columns.map(name => ({ name, type: types.get(name) ?? "", type_oid: 0, kind: kindOf(types.get(name) ?? "", geoms, name) }))
    }, [first, detail.data])
    const rows = useMemo(() => pages.data?.pages.flatMap(p => p.data) ?? [], [pages.data])
    const subLabels = useMemo(() => columns.map(c => labels.get(c.name) ?? null), [columns, labels])

    if (pages.isError) { return <Alert severity="error" sx={{ m: 1.5, whiteSpace: "pre-line" }}>{errorText(pages.error, L.load_failed)}</Alert> }
    if (!first) { return <Box style={styles.center}><CircularProgress size={20} /></Box> }
    const total = first.total
    const count = total === null || total === undefined
        ? (pages.hasNextPage ? L.rows_more : L.rows).replace("{n}", rows.length.toLocaleString())
        : (first.total_estimated ? L.rows_estimated : L.rows).replace("{n}", total.toLocaleString())
    return (
        <>
            <CountLine text={filter ? `${count}${L.filtered}` : count} loading={pages.isFetching} />
            <Box style={styles.grid}>
                <QueryGrid
                    columns={columns}
                    rows={rows}
                    resetKey={`${tableUid}:${filter ?? ""}:${JSON.stringify(sort)}`}
                    serverSort={{ value: sort, onChange: setSort }}
                    cellSelection
                    onNearEnd={() => { if (pages.hasNextPage && !pages.isFetchingNextPage) { void pages.fetchNextPage() } }}
                    subLabels={subLabels}
                />
            </Box>
        </>
    )
}

const QueryLayerData = ({ layer, sql }: { layer: Layer, sql: string }) => {
    const L = useStyleEditorLocale().data_tab
    const { PostFirst } = UseApiManager()
    const [sort, setSort] = useState<QuerySort | null>(null)
    const searchPath = layer.source.kind === "query" ? layer.source.search_path ?? null : null

    const pages = useInfiniteQuery<QueryRunResult>({
        queryKey: ["layer_data", layer.uid, "query", sql, searchPath, sort],
        initialPageParam: 0,
        queryFn: async ({ pageParam }) => {
            const res = await PostFirst<QueryRunResult>("queries/run", {
                sql, limit: QUERY_PAGE_SIZE, offset: pageParam, sort, search_path: searchPath, read_only: true,
            })
            if (!res || !("columns" in res)) { throw new Error("empty query response") }
            return res
        },
        getNextPageParam: (_last, all) => nextOffset(all, QUERY_LIMIT_MAX),
        placeholderData: keepPreviousData,
        staleTime: Infinity,
        retry: false,
        refetchOnWindowFocus: false,
    })
    const data = useMemo(() => pages.data?.pages.length ? mergePages(pages.data.pages, QUERY_LIMIT_MAX) : null, [pages.data])

    if (pages.isError) { return <Alert severity="error" sx={{ m: 1.5, whiteSpace: "pre-line" }}>{errorText(pages.error, L.load_failed)}</Alert> }
    if (!data) { return <Box style={styles.center}><CircularProgress size={20} /></Box> }
    const count = (pages.hasNextPage ? L.rows_more : data.truncated ? L.rows_limit : L.rows).replace("{n}", data.rows.length.toLocaleString())
    return (
        <>
            <CountLine text={count} loading={pages.isFetching} />
            <Box style={styles.grid}>
                <QueryGrid
                    columns={data.columns}
                    rows={data.rows}
                    resetKey={`${layer.uid}:${JSON.stringify(sort)}`}
                    serverSort={{ value: sort, onChange: setSort }}
                    cellSelection
                    onNearEnd={() => { if (pages.hasNextPage && !pages.isFetchingNextPage) { void pages.fetchNextPage() } }}
                />
            </Box>
        </>
    )
}
