import UseApiManager from "@_manager/api"
import { AreaErrorBoundary } from "@_components/error_report"
import { CODE_EDITOR_DRAG_MIME } from "@_components/code_editor"
import { useMainLocale, useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, CircularProgress, IconButton, InputAdornment, Paper, Portal, Tab, Tabs, TextField, Tooltip, Typography, useTheme } from "@mui/material"
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"
import type { AxiosError } from "axios"
import { QuoteIdent, QuoteQualified } from "kazamap-shared/helpers/pg_ident"
import { DEFAULT_MAP_COLORS, type ResolvedBasemap } from "kazamap-shared/types/map"
import type { QueryCatalogTable } from "kazamap-shared/types/query_catalog"
import { QUERY_LIMIT_MAX, QUERY_PAGE_SIZE, type QueryRunResult, type QuerySort } from "kazamap-shared/types/queries"
import type { TableListItem, TableType } from "kazamap-shared/types/tables"
import type * as maplibregl from "maplibre-gl"
import { type DragEvent, type KeyboardEvent, type PointerEvent, useEffect, useMemo, useRef, useState } from "react"
import { Group, Panel, Separator } from "react-resizable-panels"
import { useTableDetail } from "./column_label"
import { dataLayerSpecs } from "../data/layers"
import { AttributionOf, FitMapTo, PREVIEW_FIT, type UserLayer, fromZoom, geomKind, kazamapTileUrl, overviewUserLayers, useTableSources } from "../map/utils"
import { MapView } from "../map"
import { QueryGrid } from "../query/grid"
import { mergePages, nextOffset, useQueryCatalog } from "../query/state"
import { TableInfo } from "./info"
import { tableLayerErrorText, tableLayerQuery } from "./layer_query"
import { previewGeomColumn } from "./preview"

// SQL table explorer, opened with a toolbar button of the SQL panel and the query tab.
// - A non-modal window moved by dragging its header (you can keep writing in the editor while it is open); resized by the bottom-right corner.
// - Left: a tree of schema -> table -> column (contents come from GET /queries/catalog, the same as completion; only what the effective role can see), with a name filter.
// - A table row shows a kind icon (table, view, foreign table) and, for non-tables, the kind's name (no expand arrow). Column rows use a dot;
//   primary keys (primary_columns of GET /tables, including NOT NULL UNIQUE used as a substitute) get a key icon. Schema names use the primary color.
// - Click toggles open/close (for a table it also selects). Double click writes the name at the end of the editor's SQL. Dragging inserts at the drop position (CODE_EDITOR_DRAG_MIME).
//   Names follow the completion rules (a table resolved by search_path is written by name alone; quoted with "..." when needed).
// - Right: the selected table's data (SELECT * through POST /queries/run read_only, QUERY_PAGE_SIZE rows at a time), the map (the on-the-fly layer, same as the table view) and info (the info tab).
//   Map and info need the table uid, so rows of GET /tables (same filter) are matched by schema.name.
// - Next to the table name in the right heading: a button to copy the name (same text as written out) and one to open the data screen in another tab (only for scanned tables).
// - The order is schema and real name only (no display names or groups).

const DEFAULT_SIZE = { width: 960, height: 600 }
const MIN_SIZE = { width: 520, height: 320 }

const styles = {
    paper: {
        position: "fixed",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        resize: "both",
        minWidth: MIN_SIZE.width,
        minHeight: MIN_SIZE.height,
        maxWidth: "96vw",
        maxHeight: "92vh",
    },
    head: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.25rem 0.25rem 0.75rem",
        cursor: "move",
        flexShrink: 0,
        userSelect: "none",
    },
    body: {
        flex: 1,
        minHeight: 0,
    },
    pane: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        minWidth: 0,
    },
    tree: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        paddingBottom: "0.5rem",
    },
    row: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        height: 26,
        paddingInlineEnd: "0.5rem",
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontSize: "0.8125rem",
    },
    rowName: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        minWidth: 0,
    },
    rowType: {
        marginInlineStart: "auto",
        paddingInlineStart: "0.5rem",
        fontSize: "0.75rem",
        overflow: "hidden",
        textOverflow: "ellipsis",
        flexShrink: 1,
        minWidth: 0,
    },
    toggle: {
        width: 18,
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
    },
    center: {
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        padding: "1.5rem",
        flex: 1,
    },
    countLine: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.75rem",
        flexShrink: 0,
    },
    grid: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
    },
    tabBody: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        position: "relative",
    },
    info: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
    },
} satisfies StyleSet

type ExplorerTab = "data" | "map" | "info"

/** Icon of a table row (per kind: a view and a materialized view get an eye, a foreign table a link; the kind's name is shown right of the name too) */
const TYPE_ICONS: Record<TableType, typeof Icon.Table> = {
    table: Icon.Table,
    partitioned: Icon.Table,
    view: Icon.TableView,
    mview: Icon.TableView,
    foreign: Icon.UrlSource,
}
const tableKey = (schema: string, name: string) => `${schema}.${name}`

/** Dragging a tree row: dropping it on the editor inserts the name at that position (CODE_EDITOR_DRAG_MIME; text/plain for other apps) */
const dragText = (text: string) => (e: DragEvent) => {
    e.dataTransfer.setData(CODE_EDITOR_DRAG_MIME, text)
    e.dataTransfer.setData("text/plain", text)
    e.dataTransfer.effectAllowed = "copy"
}

/** Table name to write out (a table resolved by search_path is by name alone; quoted with "..." when needed) */
const TableText = (t: QueryCatalogTable, searchPath: string[]) => searchPath.includes(t.schema) ? QuoteIdent(t.name) : QuoteQualified(t.schema, t.name)

/**
 * Tree of schema -> table -> column with a name filter (left of the table explorer; also used right of the create-table dialog).
 * Click toggles open/close (for a table it also selects), double click calls onInsert (kind is schema, table or column), dragging drops into the editor
 */
export const ExplorerTree = ({ enabled, searchPath, listByKey, selectedKey = null, onSelect, onInsert, autoFocus = true }: {
    enabled: boolean
    searchPath: string[]
    /** Rows of GET /tables (for the key icon of primary keys). Looked up by schema.name */
    listByKey: Map<string, TableListItem>
    selectedKey?: string | null
    onSelect?: (t: QueryCatalogTable) => void
    onInsert: (text: string, kind: "schema" | "table" | "column", target: { schema: string, table?: QueryCatalogTable, column?: QueryCatalogTable["columns"][number] }) => void
    autoFocus?: boolean
}) => {
    const { query: { explorer: L } } = useTableLocale()
    const { data: { table_types: tableTypes } } = useMainLocale()
    const catalog = useQueryCatalog(enabled)
    const [search, setSearch] = useState("")
    // At first only the schemas in search_path are open (so a big DB is not listed in full)
    const [openSchemas, setOpenSchemas] = useState<Set<string>>(() => new Set(searchPath))
    const [openTables, setOpenTables] = useState<Set<string>>(() => new Set())

    const toggle = (set: Set<string>, key: string) => {
        const next = new Set(set)
        if (next.has(key)) { next.delete(key) } else { next.add(key) }
        return next
    }

    // Filter: partial match on schema.table or column name (case-insensitive). A table matched only by columns is shown with only the matched columns open
    const q = search.trim().toLowerCase()
    const tree = useMemo(() => {
        const bySchema = new Map<string, { table: QueryCatalogTable, columns: QueryCatalogTable["columns"] | null }[]>()
        const tables = (catalog.data?.tables ?? []).toSorted((a, b) => a.schema.localeCompare(b.schema) || a.name.localeCompare(b.name))
        for (const t of tables) {
            let columns: QueryCatalogTable["columns"] | null = null
            if (q && !tableKey(t.schema, t.name).toLowerCase().includes(q)) {
                const hit = t.columns.filter(c => c.name.toLowerCase().includes(q))
                if (!hit.length) { continue }
                columns = hit
            }
            const list = bySchema.get(t.schema) ?? []
            list.push({ table: t, columns })
            bySchema.set(t.schema, list)
        }
        return [...bySchema.entries()]
    }, [catalog.data, q])

    const tableText = (t: QueryCatalogTable) => TableText(t, searchPath)
    const rowSx = { "&:hover": { bgcolor: "action.hover" } }
    const muted = { color: "text.secondary" }

    return (
        <>
            <Box sx={{ p: 1, flexShrink: 0 }}>
                <TextField
                    size="small"
                    fullWidth
                    autoFocus={autoFocus}
                    placeholder={L.search}
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    slotProps={{
                        input: { startAdornment: <InputAdornment position="start"><Icon.Search fontSize="small" /></InputAdornment> },
                        htmlInput: { "aria-label": L.search },
                    }}
                    sx={{ "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                />
            </Box>
            <Box style={styles.tree} role="tree">
                {catalog.isPending && enabled && <Box style={styles.center}><CircularProgress size={20} /></Box>}
                {catalog.isError && <Alert severity="error" sx={{ m: 1 }}>{L.load_failed}</Alert>}
                {catalog.data && !tree.length && <Typography variant="body2" sx={{ p: 1.5, ...muted }}>{L.empty}</Typography>}
                {tree.map(([schema, items]) => {
                    const schemaOpen = !!q || openSchemas.has(schema)
                    return (
                        <Box key={schema} role="treeitem" aria-expanded={schemaOpen}>
                            <Box
                                style={{ ...styles.row, paddingInlineStart: 4 }}
                                sx={rowSx}
                                draggable
                                onDragStart={dragText(QuoteIdent(schema))}
                                onClick={() => setOpenSchemas(s => toggle(s, schema))}
                                onDoubleClick={() => onInsert(QuoteIdent(schema), "schema", { schema })}
                            >
                                <Box style={styles.toggle}>{schemaOpen ? <Icon.Expand fontSize="small" /> : <Icon.Forward fontSize="small" />}</Box>
                                <Box style={styles.rowName} sx={{ fontWeight: 600, color: "primary.main" }}>{schema}</Box>
                                <Box style={styles.rowType} sx={muted}>{items.length.toLocaleString()}</Box>
                            </Box>
                            {schemaOpen && items.map(({ table: t, columns: hit }) => {
                                const key = tableKey(t.schema, t.name)
                                const tableOpen = hit !== null || openTables.has(key)
                                const text = tableText(t)
                                const primary = listByKey.get(key)?.primary_columns ?? []
                                return (
                                    <Box key={key} role="treeitem" aria-expanded={tableOpen} aria-selected={key === selectedKey}>
                                        <Box
                                            style={{ ...styles.row, paddingInlineStart: 20 }}
                                            sx={{ ...rowSx, ...(key === selectedKey ? { bgcolor: "action.selected" } : {}), ...(t.is_hidden ? muted : {}) }}
                                            draggable
                                            onDragStart={dragText(text)}
                                            onClick={() => {
                                                onSelect?.(t)
                                                setOpenTables(s => toggle(s, key))
                                            }}
                                            onDoubleClick={() => onInsert(text, "table", { schema: t.schema, table: t })}
                                        >
                                            <TypeIcon type={t.table_type} />
                                            <Box style={styles.rowName}>{t.name}</Box>
                                            {t.table_type !== "table" && <Box style={styles.rowType} sx={muted}>{tableTypes[t.table_type]}</Box>}
                                        </Box>
                                        {tableOpen && (hit ?? t.columns).map(c => (
                                            <Box
                                                key={c.name}
                                                role="treeitem"
                                                title={c.comment ?? undefined}
                                                style={{ ...styles.row, paddingInlineStart: 38 }}
                                                sx={rowSx}
                                                draggable
                                                onDragStart={dragText(QuoteIdent(c.name))}
                                                onDoubleClick={() => onInsert(QuoteIdent(c.name), "column", { schema: t.schema, table: t, column: c })}
                                            >
                                                <Box style={styles.toggle}>
                                                    {primary.includes(c.name)
                                                        ? <Icon.PrimaryKey sx={{ fontSize: 14, color: "warning.main" }} />
                                                        : <Icon.ColumnDot sx={{ fontSize: 6, color: "text.disabled" }} />}
                                                </Box>
                                                <Box style={styles.rowName}>{c.name}</Box>
                                                <Box style={styles.rowType} sx={muted}>{c.type}</Box>
                                            </Box>
                                        ))}
                                    </Box>
                                )
                            })}
                        </Box>
                    )
                })}
            </Box>
        </>
    )
}

export const TableExplorer = ({ enabled, searchPath, onInsert, onClose, aboveModal = false }: {
    /** Whether the catalog may be fetched (SQL is available, and in strict mode the role is decided) */
    enabled: boolean
    /** Current search_path (null means resolved to the connection's default). Tables in it are written by name alone */
    searchPath: string[]
    /** Name written out on double click (appended to the end of the editor's SQL) */
    onInsert: (text: string) => void
    onClose: () => void
    /** Shown above a dialog (editing a layer's SQL). Normally it is below dialogs (hidden by other dialogs) */
    aboveModal?: boolean
}) => {
    const { query: { explorer: L } } = useTableLocale()
    const theme = useTheme()
    const router = useRouter()
    const { GetRows } = UseApiManager()
    const tablesList = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables"), enabled })
    const listByKey = useMemo(() => new Map((tablesList.data ?? []).map(t => [tableKey(t.table_schema, t.table_name), t] as const)), [tablesList.data])

    const [selected, setSelected] = useState<QueryCatalogTable | null>(null)
    const [tab, setTab] = useState<ExplorerTab>("data")
    // Position (near the center of the screen at first). Moved by dragging the header (react-draggable 4.7.0 is not used: it throws in Vite dev because process is missing).
    // The top-left is kept inside the screen so the header cannot go out of reach
    const [pos, setPos] = useState(() => ({
        left: Math.max(16, (window.innerWidth - DEFAULT_SIZE.width) / 2),
        top: Math.max(16, (window.innerHeight - DEFAULT_SIZE.height) / 3),
    }))
    const grab = useRef<{ dx: number, dy: number } | null>(null)
    const onHeadDown = (e: PointerEvent<HTMLElement>) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest("button")) { return }
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        grab.current = { dx: e.clientX - pos.left, dy: e.clientY - pos.top }
    }
    const onHeadMove = (e: PointerEvent<HTMLElement>) => {
        if (!grab.current) { return }
        setPos({
            left: Math.min(Math.max(e.clientX - grab.current.dx, 0), window.innerWidth - 80),
            top: Math.min(Math.max(e.clientY - grab.current.dy, 0), window.innerHeight - 40),
        })
    }
    const onHeadUp = () => { grab.current = null }

    const tableText = (t: QueryCatalogTable) => TableText(t, searchPath)
    const selectedKey = selected ? tableKey(selected.schema, selected.name) : null
    const listItem = selectedKey ? listByKey.get(selectedKey) ?? null : null
    const geom = listItem ? previewGeomColumn(listItem) : undefined
    const shownTab: ExplorerTab = tab === "map" && !geom ? "data" : tab === "info" && !listItem ? "data" : tab

    const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
            e.stopPropagation()
            onClose()
        }
    }

    const muted = { color: "text.secondary" }

    return (
        <Portal>
                <Paper
                    elevation={8}
                    role="dialog"
                    aria-label={L.title}
                    onKeyDown={onKeyDown}
                    style={{ ...styles.paper, ...pos, ...DEFAULT_SIZE, zIndex: aboveModal ? theme.zIndex.modal + 1 : theme.zIndex.modal - 1 }}
                >
                    <Box style={styles.head} onPointerDown={onHeadDown} onPointerMove={onHeadMove} onPointerUp={onHeadUp} onPointerCancel={onHeadUp} sx={{ borderBottom: 1, borderColor: "divider" }}>
                        <Typography variant="subtitle2" sx={{ flex: 1 }}>{L.title}</Typography>
                        <IconButton size="small" aria-label={L.close} onClick={onClose}><Icon.Close fontSize="small" /></IconButton>
                    </Box>
                    <Box style={styles.body}>
                        <Group orientation="horizontal">
                            <Panel id="tree" defaultSize="32%" minSize="160px" style={styles.pane}>
                                <ExplorerTree enabled={enabled} searchPath={searchPath} listByKey={listByKey} selectedKey={selectedKey} onSelect={setSelected} onInsert={onInsert} />
                            </Panel>
                            <Box
                                component={Separator}
                                sx={{
                                    flexShrink: 0,
                                    width: "4px",
                                    bgcolor: "divider",
                                    "&[data-separator=hover], &[data-separator=active], &[data-separator=focus]": { bgcolor: "primary.main" },
                                }}
                            />
                            <Panel id="detail" minSize="240px" style={styles.pane}>
                                {!selected ? (
                                    <Typography variant="body2" style={styles.center} sx={muted}>{L.pick}</Typography>
                                ) : (
                                    <>
                                        <Box sx={{ display: "flex", alignItems: "center", borderBottom: 1, borderColor: "divider", pl: 1.5, flexShrink: 0 }}>
                                            <Typography variant="body2" sx={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                                                {selectedKey}
                                            </Typography>
                                            <CopyNameButton key={selectedKey} text={tableText(selected)} />
                                            {listItem && (
                                                <Tooltip title={L.open_table}>
                                                    <IconButton size="small" aria-label={L.open_table} href={router.buildLocation({ to: "/table/$uid", params: { uid: listItem.uid } }).href} target="_blank" rel="noopener noreferrer">
                                                        <Icon.OpenExternal sx={{ fontSize: 16 }} />
                                                    </IconButton>
                                                </Tooltip>
                                            )}
                                            <Tabs value={shownTab} onChange={(_e, v: ExplorerTab) => setTab(v)} sx={{ minHeight: 36, ml: "auto", "& .MuiTab-root": { minHeight: 36, py: 0.5 } }}>
                                                <Tab value="data" label={L.tabs.data} />
                                                <Tab value="map" label={L.tabs.map} disabled={!geom} />
                                                <Tab value="info" label={L.tabs.info} disabled={!listItem} />
                                            </Tabs>
                                        </Box>
                                        <Box style={styles.tabBody}>
                                            <AreaErrorBoundary key={`${selectedKey}:${shownTab}`}>
                                                {shownTab === "data" && <ExplorerData table={selected} />}
                                                {shownTab === "map" && listItem && geom && <ExplorerMap table={listItem} geom={geom} />}
                                                {shownTab === "info" && listItem && <ExplorerInfo uid={listItem.uid} />}
                                            </AreaErrorBoundary>
                                            {tablesList.data && !listItem && (
                                                <Typography variant="caption" sx={{ px: 1.5, py: 0.5, ...muted }}>{L.not_scanned}</Typography>
                                            )}
                                        </Box>
                                    </>
                                )}
                            </Panel>
                        </Group>
                    </Box>
                </Paper>
        </Portal>
    )
}

/** Copies the name (the icon turns into a check for a moment afterwards) */
const CopyNameButton = ({ text }: { text: string }) => {
    const { query: { explorer: L } } = useTableLocale()
    const [copied, setCopied] = useState(false)
    useEffect(() => {
        if (!copied) { return }
        const t = setTimeout(() => setCopied(false), 1500)
        return () => clearTimeout(t)
    }, [copied])
    const copy = () => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {}) }
    return (
        <Tooltip title={copied ? L.copied : L.copy}>
            <IconButton size="small" aria-label={L.copy} onClick={copy} sx={{ ml: 0.5 }}>
                {copied ? <Icon.Done sx={{ fontSize: 16, color: "success.main" }} /> : <Icon.Copy sx={{ fontSize: 16 }} />}
            </IconButton>
        </Tooltip>
    )
}

const TypeIcon = ({ type }: { type: TableType }) => {
    const TypeGlyph = TYPE_ICONS[type] ?? Icon.Table
    return <Box style={styles.toggle} sx={{ color: type === "table" || type === "partitioned" ? "text.secondary" : "secondary.main" }}><TypeGlyph sx={{ fontSize: 16 }} /></Box>
}

/** Body of an API failure (with message if there is one) */
const errorText = (e: unknown, fallback: string) => {
    const data = (e as AxiosError<{ message?: string }>)?.response?.data
    return data?.message ? `${fallback}\n${data.message}` : fallback
}

/** Data: SELECT * read-only, QUERY_PAGE_SIZE rows at a time (up to the first QUERY_LIMIT_MAX rows; sorting is done on the server) */
const ExplorerData = ({ table }: { table: QueryCatalogTable }) => {
    const { query: LQ } = useTableLocale()
    const L = LQ.explorer
    const { PostFirst } = UseApiManager()
    const [sort, setSort] = useState<QuerySort | null>(null)
    const sql = `SELECT * FROM ${QuoteQualified(table.schema, table.name)}`
    const pages = useInfiniteQuery<QueryRunResult>({
        queryKey: ["queries", "explorer", table.schema, table.name, sort],
        initialPageParam: 0,
        queryFn: async ({ pageParam }) => {
            const res = await PostFirst<QueryRunResult>("queries/run", { sql, limit: QUERY_PAGE_SIZE, offset: pageParam, sort, read_only: true })
            if (!res || !("columns" in res)) { throw new Error("empty query response") }
            return res
        },
        getNextPageParam: (_last, all) => nextOffset(all, QUERY_LIMIT_MAX),
        placeholderData: keepPreviousData,
        staleTime: 60_000,
        retry: false,
        refetchOnWindowFocus: false,
    })
    const data = useMemo(() => pages.data?.pages.length ? mergePages(pages.data.pages, QUERY_LIMIT_MAX) : null, [pages.data])

    if (pages.isError) { return <Alert severity="error" sx={{ m: 1.5, whiteSpace: "pre-line" }}>{errorText(pages.error, LQ.errors.load_failed)}</Alert> }
    if (!data) { return <Box style={styles.center}><CircularProgress size={20} /></Box> }
    const count = (pages.hasNextPage ? L.rows_more : data.truncated ? L.rows_limit : L.rows).replace("{n}", data.rows.length.toLocaleString())
    return (
        <>
            <Box style={styles.countLine} sx={{ color: "text.secondary" }}>
                <Typography variant="caption">{count}</Typography>
                {pages.isFetching && <CircularProgress size={12} />}
            </Box>
            <Box style={styles.grid}>
                <QueryGrid
                    columns={data.columns}
                    rows={data.rows}
                    resetKey={`${table.schema}.${table.name}:${JSON.stringify(sort)}`}
                    serverSort={{ value: sort, onChange: setSort }}
                    onNearEnd={() => { if (pages.hasNextPage && !pages.isFetchingNextPage) { void pages.fetchNextPage() } }}
                />
            </Box>
        </>
    )
}

/** Map: the on-the-fly layer, same as the table view (the first geometry column). Fits to the extent once loaded */
const ExplorerMap = ({ table, geom }: { table: TableListItem, geom: string }) => {
    const { map: LT, query: { explorer: L } } = useTableLocale()
    const { PostFirst } = UseApiManager()
    const [pollFrom] = useState(() => new Map<string, number>())
    const layerQuery = useQuery(tableLayerQuery(PostFirst, table.uid, geom, null, pollFrom))
    const sources = useTableSources()
    const [basemap, setBasemap] = useState<ResolvedBasemap | null>(null)
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const colors = basemap?.colors ?? DEFAULT_MAP_COLORS.dark
    const layer = layerQuery.data

    const userLayers = useMemo<UserLayer[]>(() => {
        if (!layer) { return [] }
        const id = `explorer:${table.uid}`
        const specs = dataLayerSpecs(geomKind(layer.geom_type), "active", colors.active, colors, layer.source_layer)
        const overview = overviewUserLayers(id, layer.overview, colors.active)
        return [
            ...(overview?.layers ?? []),
            {
                id,
                source: { type: "vector", tiles: [kazamapTileUrl(layer.tile_url)] },
                layers: overview ? fromZoom(specs, overview.minzoom) : specs,
                ...AttributionOf(sources.get(table.uid)),
            },
        ]
    }, [layer, table.uid, colors, sources])

    // Fit to the extent only the first time (do not move again when a low-zoom layer finishes building and is refetched)
    const fitted = useRef(false)
    useEffect(() => {
        if (!map || !layer || fitted.current) { return }
        fitted.current = FitMapTo(map, layer.extent, { ...PREVIEW_FIT, duration: 0 })
    }, [map, layer])

    return (
        <Box sx={{ flex: 1, minHeight: 0, position: "relative" }}>
            <MapView
                purpose="view"
                userLayers={userLayers}
                onMapChange={setMap}
                onBasemapResolved={setBasemap}
                notices={layerQuery.isError ? <Alert severity="error" sx={{ py: 0 }}>{tableLayerErrorText(LT.errors, layerQuery.error)}</Alert>
                    : !geom ? <Alert severity="info" sx={{ py: 0 }}>{L.no_geometry}</Alert> : null}
            />
        </Box>
    )
}

/** Info: the same as the info tab of the table view */
const ExplorerInfo = ({ uid }: { uid: string }) => {
    const detail = useTableDetail(uid)
    if (!detail.data) { return <Box style={styles.center}><CircularProgress size={20} /></Box> }
    return <Box style={styles.info}><TableInfo detail={detail.data} active /></Box>
}
