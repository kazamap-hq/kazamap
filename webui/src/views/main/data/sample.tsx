import UseApiManager from "@_manager/api"
import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, CircularProgress, IconButton, Tab, Table, TableBody, TableCell, TableHead, TableRow, Tabs, Tooltip, Typography } from "@mui/material"
import { createLink } from "@tanstack/react-router"
import { useQueries, useQuery } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import type { MapColors } from "kazamap-shared/types/map"
import { type GeometryCellSummary, IsTruncatedCell, type RowsBlock, type RowsErrorReason, type TableListItem } from "kazamap-shared/types/tables"
import { useMemo, useState } from "react"
import { tableDetailQuery, useColumnHeaders, useTableDetail } from "../table/column_label"
import { slotColor } from "./layers"
import { type SelectedTable, slotLetter } from "./selection"
import { geomKind } from "../layer/default_layers"
import { readStorage, writeStorage } from "../pane_layout"

// Sample table of the data section. Below the right map, with tabs for the item being viewed and the selected items.
// First ROWS_SAMPLE_SIZE rows (GET /tables/:uid/rows?sample=1, cut off after 3 seconds) and up to MAX_COLUMNS columns. A geometry column is summarized as "polygon, n vertices"

const MAX_COLUMNS = 8
/** Long values are cut at this many characters (keeps column widths even; the full text is in the table view) */
const MAX_CELL_CHARS = 40
/** Whether it is collapsed (gives the map more room on a short window) */
const COLLAPSED_KEY = "kazamap:data_sample_collapsed"

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        overflow: "hidden",
        borderTop: "1px solid",
    },
    head: {
        display: "flex",
        alignItems: "center",
        flexShrink: 0,
    },
    tabs: {
        minHeight: "40px",
        flex: 1,
        minWidth: 0,
    },
    toggle: {
        marginInline: "4px",
    },
    tab: {
        minHeight: "40px",
        textTransform: "none",
        alignItems: "center",
    },
    tabLabel: {
        display: "flex",
        alignItems: "center",
        gap: "6px",
        whiteSpace: "nowrap",
    },
    tabBadge: {
        display: "block",
        lineHeight: 1.2,
    },
    dot: {
        width: "10px",
        height: "10px",
        borderRadius: "50%",
        flexShrink: 0,
    },
    letter: {
        width: "18px",
        height: "18px",
        borderRadius: "4px",
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: "11px",
        fontWeight: 700,
        color: "#000",
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
    },
    message: {
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: "8px",
        padding: "1rem",
    },
    footer: {
        padding: "4px 16px",
        flexShrink: 0,
    },
} satisfies StyleSet

type Props = {
    /** The item being viewed (if it is also selected, that tab is selected) */
    active: TableListItem | null
    /** Selected items (in frame order) */
    selected: SelectedTable[]
    colors: MapColors
    /** Number added to the tile URL (withTileSession in data_selection.ts). It increases each time the data section is entered, so the samples are refetched too */
    tileSession: number
    /** The map is hidden and this fills the right side (a table without a geometry column) */
    fill: boolean
}

const OpenButton = createLink(Button)

/** Tab name (display name, else table name) */
const nameOf = (t: TableListItem) => t.display_name ?? t.table_name

export const DataSample = ({ active, selected, colors, tileSession, fill }: Props) => {
    const { data_sample: L } = useMainLocale()
    const activeSelected = active ? selected.find(s => s.table.uid === active.uid) : undefined
    // Tabs: the item being viewed (when nothing is selected) -> A, B ...
    const tabs = useMemo(() => [
        ...(active && !activeSelected ? [{ table: active, slot: null }] : []),
        ...selected.map(s => ({ table: s.table, slot: s.slot as number | null })),
    ], [active, activeSelected, selected])
    // Pressed tab. Forgotten when the item being viewed changes, and goes back to that one
    const [picked, setPicked] = useState<string | null>(null)
    const [pickedFor, setPickedFor] = useState(active?.uid ?? null)
    if (pickedFor !== (active?.uid ?? null)) {
        setPickedFor(active?.uid ?? null)
        setPicked(null)
    }
    const pickedUid = picked && tabs.some(t => t.table.uid === picked) ? picked : null
    const currentUid = pickedUid ?? active?.uid ?? tabs[0]?.table.uid ?? null
    const current = tabs.find(t => t.table.uid === currentUid) ?? null

    // Column differences (columns missing in A) are compared with the detail columns (GET /tables/:uid). Only when A exists
    const { Get } = UseApiManager()
    const first = selected[0]
    const details = useQueries({
        queries: (first ? tabs : []).map(t => tableDetailQuery(Get, t.table.uid)),
    })
    const columnsOf = new Map(tabs.map((t, i) => [t.table.uid, details[i]?.data?.columns?.map(c => c.name) ?? null]))
    const diffOf = (uid: string) => {
        if (!first || uid === first.table.uid) { return null }
        const mine = columnsOf.get(uid)
        const base = columnsOf.get(first.table.uid)
        if (!mine || !base) { return null }
        const missing = mine.filter(c => !base.includes(c)).length
        return missing > 0 ? L.columns_diff.replace("{n}", mine.length.toLocaleString()).replace("{m}", missing.toLocaleString()) : null
    }

    // Collapse (only the tab row remains; pressing a tab expands it). Not collapsed when it fills the right side
    const [collapsedSaved, setCollapsedSaved] = useState(() => readStorage(COLLAPSED_KEY) === "1")
    const setCollapsed = (v: boolean) => {
        setCollapsedSaved(v)
        writeStorage(COLLAPSED_KEY, v ? "1" : "0")
    }
    const collapsed = collapsedSaved && !fill

    if (!current) { return null }
    const toggleLabel = collapsed ? L.sample_show : L.sample_hide
    return (
        <Box style={{ ...styles.root, ...(fill ? { flex: 1 } : collapsed ? {} : { height: "260px" }) }} sx={{ bgcolor: "background.paper", borderColor: "divider" }}>
            <Box style={styles.head}>
                <Tabs
                    value={current.table.uid}
                    onChange={(_e, uid: string) => {
                        setPicked(uid)
                        if (collapsed) { setCollapsed(false) }
                    }}
                    variant="scrollable"
                    scrollButtons="auto"
                    style={styles.tabs}
                >
                    {tabs.map(t => {
                        const diff = diffOf(t.table.uid)
                        return (
                            <Tab
                                key={t.table.uid}
                                value={t.table.uid}
                                style={styles.tab}
                                label={(
                                    <Box component="span" style={styles.tabLabel}>
                                        {t.slot === null
                                            ? <Box component="span" style={{ ...styles.dot, background: colors.active, boxShadow: `0 0 0 2px ${colors.halo}` }} />
                                            : <Box component="span" style={{ ...styles.letter, background: slotColor(colors, t.slot) }}>{slotLetter(t.slot)}</Box>}
                                        <Box component="span" sx={{ textAlign: "start" }}>
                                            {nameOf(t.table)}
                                            {diff && <Typography component="span" variant="caption" style={styles.tabBadge} sx={{ color: "text.secondary" }}>{diff}</Typography>}
                                        </Box>
                                    </Box>
                                )}
                            />
                        )
                    })}
                </Tabs>
                {!fill && (
                    <Tooltip title={toggleLabel}>
                        <IconButton size="small" aria-label={toggleLabel} onClick={() => setCollapsed(!collapsed)} style={styles.toggle}>
                            {collapsed ? <Icon.Collapse fontSize="small" /> : <Icon.Expand fontSize="small" />}
                        </IconButton>
                    </Tooltip>
                )}
            </Box>
            {!collapsed && <SampleBody key={`${current.table.uid}:${tileSession}`} table={current.table} tileSession={tileSession} />}
        </Box>
    )
}

/** First rows of one table */
const SampleBody = ({ table, tileSession }: { table: TableListItem, tileSession: number }) => {
    const { data_sample: L, data: LData } = useMainLocale()
    const { GetFirst } = UseApiManager()
    const rows = useQuery({
        queryKey: ["table_sample", table.uid, tileSession],
        queryFn: () => GetFirst<RowsBlock>(`tables/${encodeURIComponent(table.uid)}/rows`, { block: 0, sample: "1" }).then(r => r ?? null),
        staleTime: Infinity,
        retry: false,
    })
    // Column headings are display names
    const detail = useTableDetail(table.uid)
    const { labels } = useColumnHeaders(detail.data)
    const geomColumns = useMemo(() => new Set((table.geom_columns ?? []).map(g => g.name)), [table.geom_columns])

    const cell = (column: string, value: unknown): { text: string, muted: boolean } => {
        if (value === null || value === undefined) { return { text: "NULL", muted: true } }
        if (IsTruncatedCell(value)) { return { text: `${value.__kazamap_truncated.slice(0, MAX_CELL_CHARS)}…`, muted: false } }
        if (typeof value === "object") {
            const g = value as Partial<GeometryCellSummary>
            if (geomColumns.has(column) || (g.type && typeof g.points === "number")) {
                return { text: L.geometry.replace("{kind}", LData.geometry.kinds[geomKind(g.type ?? "")]).replace("{n}", (g.points ?? 0).toLocaleString()), muted: false }
            }
            const bytes = (value as { bytes?: unknown }).bytes
            if (typeof bytes === "number") { return { text: L.bytes.replace("{n}", bytes.toLocaleString()), muted: true } }
            const s = JSON.stringify(value)
            return { text: s.length > MAX_CELL_CHARS ? `${s.slice(0, MAX_CELL_CHARS)}…` : s, muted: false }
        }
        const s = String(value)
        return { text: s.length > MAX_CELL_CHARS ? `${s.slice(0, MAX_CELL_CHARS)}…` : s, muted: false }
    }

    const open = (
        <OpenButton size="small" to="/table/$uid" params={{ uid: table.uid }}>{L.open}</OpenButton>
    )
    if (rows.isPending) {
        return (
            <Box style={{ ...styles.body, ...styles.message }}>
                <CircularProgress size={16} />
                <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.loading}</Typography>
            </Box>
        )
    }
    if (rows.isError || !rows.data) {
        const reason = (rows.error as AxiosError<{ reason?: RowsErrorReason }> | null)?.response?.data?.reason
        return (
            <Box style={{ ...styles.body, ...styles.message }}>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>{reason === "statement_timeout" ? L.timeout : L.failed}</Typography>
                {open}
            </Box>
        )
    }
    const { columns, data, keys } = rows.data
    const shownColumns = columns.slice(0, MAX_COLUMNS)
    const more = columns.length - shownColumns.length
    if (!data.length) {
        return (
            <Box style={{ ...styles.body, ...styles.message }}>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.empty}</Typography>
            </Box>
        )
    }
    return (
        <>
            <Box style={styles.body}>
                <Table size="small" stickyHeader>
                    <TableHead>
                        <TableRow>
                            {shownColumns.map(c => (
                                <TableCell key={c} sx={{ whiteSpace: "nowrap", fontWeight: 600, color: "text.secondary" }}>{labels.get(c) ?? c}</TableCell>
                            ))}
                        </TableRow>
                    </TableHead>
                    <TableBody>
                        {data.map((row, i) => (
                            <TableRow key={keys?.[i] ?? i}>
                                {shownColumns.map((c, j) => {
                                    const { text, muted } = cell(c, row[j])
                                    return <TableCell key={c} sx={{ whiteSpace: "nowrap", ...(muted ? { color: "text.disabled" } : {}) }}>{text}</TableCell>
                                })}
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </Box>
            {more > 0 && (
                <Typography variant="caption" component="div" style={styles.footer} sx={{ color: "text.secondary", borderTop: 1, borderColor: "divider" }}>
                    {L.more_columns.replace("{n}", more.toLocaleString())}
                </Typography>
            )}
        </>
    )
}
