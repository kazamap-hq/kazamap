import { AppDataContext } from "@_data/index"
import UseApiManager from "@_manager/api"
import { useMainLocale } from "@_src/locales/helper"
import { SearchField } from "@_src/components/search_field"
import * as Icon from "@_resources/icons"
import type { MapAddTarget } from "./add_to_map_menu"
import { AddToMapMenu, MakeMapFooter } from "./add_to_map_menu"
import type { StyleSet } from "@_src/types"
import {
    Alert,
    Snackbar,
    Box,
    Button,
    Chip,
    CircularProgress,
    Divider,
    IconButton,
    LinearProgress,
    List,
    ListItem,
    ListItemButton,
    ListItemIcon,
    ListItemText,
    ListSubheader,
    Menu,
    MenuItem,
    Stack,
    Switch,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
} from "@mui/material"
import { SELECT_ICON_CLASS, noSelectSx, pressingSx, selectIconSx, useRowPress } from "./common/row_press"
import { getDialog } from "@_components/useDialog"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import type { MapColors } from "kazamap-shared/types/map"
import type { TableListItem, TablesScanResult, TableStatusFlag } from "kazamap-shared/types/tables"
import type { UserRole } from "kazamap-shared/types/auth"
import { type KeyboardEvent, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { slotColor } from "./data/layers"
import { IsEmptyTable } from "./map/utils"
import { type SelectResult, type SelectedTable, slotLetter } from "./data/selection"
import { geomKind } from "./layer/default_layers"
import { GeomAvatar } from "./common/geom_avatar"
import { QUERY_CATALOG_KEY } from "./query/state"
import { CreateTableDialog } from "./import/create_table"
import { DataEmpty } from "./data/empty"
import { AreaErrorBoundary } from "@_components/error_report"
import { useSaveTableMetaOf } from "./table/column_label"
import { ListSeparator } from "@_locales/punct"
import { useAuthRoles } from "./auth_roles"
import { PaneMinWidthContext } from "./pane_min_width"

// Left-pane building blocks of the main screen: PanelShell (frame), PickBar, EmptyState, the table status chips, and DataPanel (the data section's table list).
// Selection state is held by main/index.tsx and passed in; this file only draws the list and handles its keyboard and menus.

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        padding: "1rem",
    },
    empty: {
        height: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "0.75rem",
        textAlign: "center",
    },
    dataBody: {
        minHeight: "100%",
    },
    // Nested ul to make ListSubheader sticky (the way MUI sticky subheaders are used)
    groupList: {
        padding: 0,
        margin: 0,
    },
} satisfies StyleSet

// Common frame of the panels: a toolbar at the top and the body below. The panel sits on the rounded surface (paper) of main/index.tsx, so no lines separate them.
// header holds things such as search and filters that stay at the top while the body scrolls (placed outside the scrolling body).
// No heading for the list is shown (the left rail tells which list it is).
export const PanelShell = ({ toolbar, header, footer, children }: { toolbar?: ReactNode; header?: ReactNode; footer?: ReactNode; children: ReactNode }) => {
    const toolbarRef = useToolbarMinWidth()
    return (
        <Box style={styles.root}>
            {toolbar && (
                <Stack
                    ref={toolbarRef}
                    direction="row"
                    spacing={1}
                    // Button labels do not wrap (the minimum width of the left pane is fitted to the width of this row)
                    sx={{ alignItems: "center", px: 2, pt: 1.5, pb: 0.5, flexShrink: 0, "& > .MuiButton-root": { whiteSpace: "nowrap", flexShrink: 0 } }}
                >
                    {toolbar}
                </Stack>
            )}
            {header && <Box sx={{ px: 2, pt: toolbar ? 1 : 1.5, pb: 0.5, flexShrink: 0, containerType: "inline-size" }}>{header}</Box>}
            <Box style={styles.body}>{children}</Box>
            {/* Things kept at the bottom of the list ([Make a map v]) */}
            {footer}
        </Box>
    )
}

const useToolbarMinWidth = () => {
    const report = useContext(PaneMinWidthContext)
    const ref = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        const el = ref.current
        if (!el) { return }
        // The stretching spacer (flex: 1) is not counted. Buttons are nowrap and do not shrink, so offsetWidth is the width they need
        const measure = () => {
            const own = getComputedStyle(el)
            const width = [...el.children].reduce((sum, c) => {
                const cs = getComputedStyle(c)
                const margin = parseFloat(cs.marginLeft) + parseFloat(cs.marginRight)
                return sum + margin + (parseFloat(cs.flexGrow) > 0 ? 0 : (c as HTMLElement).offsetWidth)
            }, parseFloat(own.paddingLeft) + parseFloat(own.paddingRight))
            report(Math.ceil(width))
        }
        measure()
        // The button widths change with a language switch or a loading marker
        const observer = new ResizeObserver(measure)
        for (const c of el.children) { observer.observe(c) }
        return () => {
            observer.disconnect()
            report(0)
        }
    }, [report])
    return ref
}

// Bar shown while items are selected to be overlaid (header of the data and layer lists; kept outside the scroll).
// [Clear all] does not wrap even when narrow.
export const PickBar = ({ text, clearLabel, onClear }: { text: string; clearLabel: string; onClear: () => void }) => (
    <Alert
        severity="info"
        action={<Button color="inherit" size="small" onClick={onClear} sx={{ whiteSpace: "nowrap", flexShrink: 0 }}>{clearLabel}</Button>}
        sx={{ py: 0, mt: 1, "& .MuiAlert-action": { flexShrink: 0 } }}
    >
        {text}
    </Alert>
)

/** Placeholder for an empty list: icon, title and an optional hint. */
export const EmptyState = ({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) => (
    <Box style={styles.empty} sx={{ color: "text.disabled" }}>
        {icon}
        <Typography variant="body1">{title}</Typography>
        {hint && (
            <Typography variant="body2" sx={{ color: "text.secondary", maxWidth: 360 }}>
                {hint}
            </Typography>
        )}
    </Box>
)

// How the list is divided (schema / group) and how names are shown (display name / table name). Remembered in this device's localStorage.
type ListBy = "schema" | "group"
type NameBy = "display" | "real"
interface DataView { list_by: ListBy, name_by: NameBy }
const DATA_VIEW_KEY = "kazamap:data_panel_view"
const DEFAULT_DATA_VIEW: DataView = { list_by: "schema", name_by: "display" }
const LIST_BY: ListBy[] = ["schema", "group"]
const NAME_BY: NameBy[] = ["display", "real"]

/** Falls back to the default when it cannot be read or is broken (localStorage can throw in a private window, etc.) */
const readDataView = (): DataView => {
    try {
        const v = JSON.parse(localStorage.getItem(DATA_VIEW_KEY) ?? "null") as Partial<DataView> | null
        return {
            list_by: v?.list_by && LIST_BY.includes(v.list_by) ? v.list_by : DEFAULT_DATA_VIEW.list_by,
            name_by: v?.name_by && NAME_BY.includes(v.name_by) ? v.name_by : DEFAULT_DATA_VIEW.name_by,
        }
    } catch {
        return DEFAULT_DATA_VIEW
    }
}
const writeDataView = (v: DataView) => {
    try { localStorage.setItem(DATA_VIEW_KEY, JSON.stringify(v)) } catch { /* even if it cannot be saved, it takes effect for now */ }
}

/** Key of the heading for items with no group (a group name is never empty; the api turns empty into null) */
const NO_GROUP = ""

// Flags of status shown in the list. "ready" is not shown. Unknown flags are shown as they are.
const STATUS_FLAGS = ["no_primary_key", "unknown_srid", "srid_sampled"] as const satisfies TableStatusFlag[]

// Roles that can switch hidden (is_hidden) tables to shown. is_hidden is a display setting, not a permission boundary.
const SHOW_HIDDEN_ROLES: UserRole[] = ["admin"]

const parseStatus = (status: string): string[] =>
    status.split(",").map(s => s.trim()).filter(s => s && s !== "ready")

const isKnownFlag = (flag: string): flag is TableStatusFlag =>
    (STATUS_FLAGS as readonly string[]).includes(flag)

/** Target of "Add to map >" (MapAddTarget of add_to_map_menu.tsx) */
export type DataAddTarget = MapAddTarget

type ScanNotice =
    | { kind: "result"; result: TablesScanResult }
    | { kind: "error"; message: string }

/** Lines up the status flags as Chips (shared by the list and the header of the table view) */
export const TableStatusChips = ({ status }: { status: string }) => {
    const { data: L } = useMainLocale()
    return parseStatus(status).map(flag => (
        <Tooltip key={flag} title={isKnownFlag(flag) ? L.status_hints[flag] : ""}>
            <Chip
                size="small"
                color="warning"
                variant="outlined"
                icon={<Icon.Warning />}
                label={isKnownFlag(flag) ? L.status[flag] : flag}
            />
        </Tooltip>
    ))
}

/** Toggle for the list (placed in the search row, so its height is reduced) */
const TOGGLE_SX = { "& .MuiToggleButton-root": { py: 0.25, px: 1, textTransform: "none", fontSize: "0.75rem" } }

/** Width (of the panel) at which the one row above the list splits into two. One fixed breakpoint; the layout does not change with the number of items. */
const TOOLBAR_NARROW_PX = 440

/** The ... button at the right end of a row (same menu as the right click). Shown only while hovering or focusing the row; always shown on touch screens. */
const ROW_ACTION_CLASS = "kazamap-row-action"
const rowSx = {
    [`& .${ROW_ACTION_CLASS}`]: { opacity: 0 },
    [`&:hover .${ROW_ACTION_CLASS}, &:focus-within .${ROW_ACTION_CLASS}`]: { opacity: 1 },
    "@media (hover: none)": { [`& .${ROW_ACTION_CLASS}`]: { opacity: 1 } },
}

/** Row tag (A, B, ...) of a selected item. Same color as the stripe at the left */
const SlotTag = ({ letter, color }: { letter: string, color: string }) => (
    <Box
        sx={{
            width: 28, height: 28, flexShrink: 0, borderRadius: "8px", display: "flex", alignItems: "center", justifyContent: "center",
            fontWeight: 700, fontSize: "0.875rem", color: "#000", bgcolor: color,
        }}
    >
        {letter}
    </Box>
)

const TableRow = ({ table, nameBy, showSchema, selected, selecting, color, active, noFeatures, onToggleSelect, onOpen, onHover, onLeave, onMenu }: {
    table: TableListItem
    /** Whether the heading shows the display name (the table name if there is none) */
    nameBy: NameBy
    /** Adds the schema name to the second line (when grouped by group, since the heading is not the schema).
     *  When grouped by schema, the group is added instead (so the reason a group search matched is visible) */
    showSchema: boolean
    /** Selected (tag and stripe at the left) */
    selected: SelectedTable | undefined
    /** Some item is selected (comparing). While so, pressing selects / deselects */
    selecting: boolean
    /** Color of the stripe and tag when selected */
    color: string | null
    /** The item being looked at (the row last hovered or focused) */
    active: boolean
    /** After hovering, it turned out that all geometries are empty */
    noFeatures: boolean
    onToggleSelect: (table: TableListItem) => void
    onOpen?: (table: TableListItem) => void
    onHover?: (table: TableListItem) => void
    onLeave?: () => void
    /** Opens the row menu (the ... button and the right click). pos is where to show it */
    onMenu: (table: TableListItem, pos: { x: number, y: number }) => void
}) => {
    const { data: L } = useMainLocale()
    const geomColumns = table.geom_columns ?? []

    // Second line: "Polygon, about 15,194 features, EPSG:6668" (omitted for things without a count, such as a VIEW). With two or more columns, the first one and the number of others (all in the tooltip)
    const firstGeom = _.first(geomColumns)
    const count = table.reltuples !== null && table.reltuples !== undefined ? L.geometry.count.replace("{n}", Math.round(table.reltuples).toLocaleString()) : null
    const geomSummary = firstGeom
        ? [L.geometry.kinds[geomKind(firstGeom.geom_type)], count, firstGeom.srid ? `EPSG:${firstGeom.srid}` : null, geomColumns.length > 1 ? L.geometry.more.replace("{n}", String(geomColumns.length - 1)) : null]
            .filter(Boolean).join(ListSeparator())
        : [L.geometry.none, count].filter(Boolean).join(ListSeparator())
    // The heading is the display name (the table name if the table name is chosen, or there is no display name). When the display name is shown, the table name is added on the second line
    const title = (nameBy === "display" && table.display_name) || table.table_name
    const realName = [showSchema ? table.table_schema : null, title !== table.table_name ? table.table_name : null].filter(Boolean).join(".")
    const secondary = [realName || null, showSchema ? null : table.display_group, geomSummary].filter(Boolean).join(" · ")
    // An empty table gets a gray mark (empty is normal for a table just made, so it is not a warning).
    // One whose geometries are all empty gets a warning mark after hovering (the UI only warns: "Add to map" can still be pressed)
    const empty = IsEmptyTable(table)
    const warning = !empty && noFeatures ? L.row.no_features : null
    const note = empty ? L.row.empty_table : warning

    // Press = open; long press, while comparing, Cmd/Ctrl + click = select / deselect (row_press.ts)
    const rowPress = useRowPress({ selecting, onSelect: () => onToggleSelect(table), onOpen: () => onOpen?.(table) })

    return (
        <ListItem
            disablePadding
            onMouseEnter={() => onHover?.(table)}
            onMouseLeave={onLeave}
            onContextMenu={e => {
                e.preventDefault()
                // A long press on a touch screen makes the browser fire contextmenu too. A long press is used to select, and the menu is opened with the ... button (always shown on touch screens)
                if (rowPress.isTouchPress()) { return }
                onMenu(table, { x: e.clientX, y: e.clientY })
            }}
            // Leave room on the right for the ... button (pr in sx of ListItemButton loses to the 48px default of ListItem)
            sx={[rowSx, { "& > .MuiListItemButton-root": { pr: 7 } }]}
            secondaryAction={(
                <IconButton
                    size="small" edge="end" className={ROW_ACTION_CLASS} aria-label={L.row.menu} sx={{ color: "text.secondary" }}
                    onClick={e => {
                        const r = e.currentTarget.getBoundingClientRect()
                        onMenu(table, { x: r.left, y: r.bottom })
                    }}
                >
                    <Icon.MoreMenu fontSize="small" />
                </IconButton>
            )}
        >
            <ListItemButton
                data-table-row={table.uid}
                aria-pressed={!!selected}
                {...rowPress.handlers}
                onFocus={() => onHover?.(table)}
                sx={{
                    py: 0.5, gap: 1.25, opacity: table.is_hidden ? 0.6 : 1,
                    // A selected row has a color stripe at the left. The row being looked at is lightly filled
                    boxShadow: color ? `inset 4px 0 0 ${color}` : "none",
                    bgcolor: active ? "action.hover" : undefined,
                    ...noSelectSx,
                    // During a long press, it is filled from the left
                    ...pressingSx(rowPress.pressing),
                }}
            >
                {/* Pressing the mark at the left selects / deselects (does not trigger the row's long press or opening) */}
                {/* The reason for a warning is shown here too (hovering turns the mark into a check, so a tooltip on the mark would not show) */}
                <Tooltip
                    title={note && !selected ? <>{note}<br />{L.row.select}</> : selected ? L.row.deselect : L.row.select}
                    placement="left"
                >
                    <Box
                        className={SELECT_ICON_CLASS}
                        sx={selectIconSx}
                        onPointerDown={e => e.stopPropagation()}
                        onClick={e => {
                            e.stopPropagation()
                            onToggleSelect(table)
                        }}
                    >
                        <Box className="kz-face">
                            {selected && color
                                ? <SlotTag letter={slotLetter(selected.slot)} color={color} />
                                : warning
                                    ? (
                                        <Box aria-label={warning} sx={{ width: 28, height: 28, display: "flex", alignItems: "center", justifyContent: "center", color: "warning.main" }}>
                                            <Icon.Warning fontSize="small" />
                                        </Box>
                                    )
                                    : (
                                        <Box aria-label={empty ? note! : undefined}>
                                            <GeomAvatar color={null} geomType={firstGeom?.geom_type ?? null} none={!firstGeom} dimmed={empty} />
                                        </Box>
                                    )}
                        </Box>
                        {/* A selected row keeps the tag (pressing it deselects) */}
                        {!selected && <Box className="kz-check"><Icon.CheckboxEmpty fontSize="small" /></Box>}
                    </Box>
                </Tooltip>
                <ListItemText
                    sx={{ minWidth: 0 }}
                    primary={
                        <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
                            {/* The explanation of the comment (the rest without kz[...]) is shown in a tooltip */}
                            <Tooltip title={table.description ?? ""}>
                                <Typography variant="body2" noWrap sx={{ fontWeight: 600, minWidth: 0 }}>{title}</Typography>
                            </Tooltip>
                            {table.table_type !== "table" && (
                                <Chip size="small" variant="outlined" label={L.table_types[table.table_type] ?? table.table_type} />
                            )}
                            {table.is_hidden && (
                                <Tooltip title={L.hidden}>
                                    <Icon.Hidden fontSize="small" sx={{ color: "text.disabled" }} />
                                </Tooltip>
                            )}
                            <TableStatusChips status={table.status} />
                            {table.tags?.map(tag => <Chip key={tag} size="small" label={tag} />)}
                        </Stack>
                    }
                    secondary={
                        <Tooltip
                            title={geomColumns.length > 1 ? geomColumns.map(g => `${g.name}: ${g.geom_type}${g.srid ? ` (${g.srid})` : ""}`).join(", ") : ""}
                        >
                            <span>{secondary}</span>
                        </Tooltip>
                    }
                    slotProps={{ secondary: { variant: "caption", noWrap: true } }}
                />
                {!table.is_writable && (
                    <Tooltip title={L.writable.no}>
                        <Icon.ReadOnly fontSize="small" sx={{ color: "text.secondary", opacity: 0.7 }} />
                    </Tooltip>
                )}
            </ListItemButton>
        </ListItem>
    )
}

/** Selection and active state of the data section (the state is held by main/index.tsx) */
export interface DataPanelSelection {
    get: (uid: string) => SelectedTable | undefined
    /** Number selected (with one or more, comparing: pressing selects / deselects) */
    count: number
    /** Selected tables (in the order selected; the footer's [Make a map v] stacks them in this order) */
    tables: readonly TableListItem[]
    toggle: (table: TableListItem) => SelectResult
    /** Number that can be selected (the smaller of 6 and the number of colors in the palette of the basemap) */
    limit: number
    clear: () => void
    /** After the list is reloaded, replaces the contents of the selected items with the new rows */
    sync: (tables: TableListItem[] | undefined) => void
    /** Color of the stripe and tag (colors of the current basemap) */
    colors: MapColors
    /** The item being looked at */
    activeUid: string | null
    /** All geometries are known to be empty */
    noFeatures: (uid: string) => boolean
}

/**
 * Data (explorer): the list of scanned PG tables.
 * The list is GET /tables (only what the effective role can view). "Reload DB" is POST /tables/scan (concurrent runs get 409).
 * "New table" is enabled or disabled by the CREATE privilege on schemas at the DB layer (can_create_table of GET /system/privileges).
 * How to press: press = open; long press, the mark at the left, or Cmd (Ctrl) + click = select (compare);
 * while one or more are selected, press = select / deselect (deselecting all returns press to open); hover / focus = the item being looked at; Enter = open;
 * arrow up/down moves; Space selects / deselects; Esc deselects everything.
 * onOpenTable: open (main/index.tsx switches to the table view).
 * onImport: "Import" (main/index.tsx switches to the import screen).
 * onPublic: the empty-state card "Create from open data" (opens the open data entry of the import screen; absent in builds without open data scenarios).
 * onHoverTable / onLeaveTable: the cursor entered or focused / left a row (the item being looked at on the right map).
 * onAddToMap: add to map (the footer's [Make a map v] = the selected ones; "Add to map >" in the ... menu = that row).
 *   addTargets: candidates to add to (editable saved maps and a new map).
 * onOpenQuery: "Open with query" (puts SELECT * FROM into the SQL screen and runs it; not passed when SQL cannot be used).
 * onScanned: the DB was reloaded (raises the number in the tile URL).
 * The ... button at the right end of a row and the right click open the same menu (open, open with query, add to map, change display name, change group, refresh structure).
 */
export const DataPanel = ({ selection, onOpenTable, onImport, onPublic, onHoverTable, onLeaveTable, onAddToMap, addTargets, onOpenQuery, onScanned }: {
    selection: DataPanelSelection
    onOpenTable?: (table: TableListItem) => void
    onImport?: () => void
    onPublic?: () => void
    onHoverTable?: (table: TableListItem) => void
    onLeaveTable?: () => void
    onAddToMap?: (tables: readonly TableListItem[], target: DataAddTarget) => void
    addTargets?: DataAddTarget[]
    onOpenQuery?: (table: TableListItem) => void
    onScanned?: () => void
}) => {
    const { data: L } = useMainLocale()
    const { GetRows, Post } = UseApiManager()
    const queryClient = useQueryClient()
    const { state: appState } = useContext(AppDataContext)
    const canShowHidden = !!appState.user && SHOW_HIDDEN_ROLES.includes(appState.user.role)

    const [scanning, setScanning] = useState(false)
    // No usable role at all (strict mode): the 403 role_required of a reload gets the text "until an administrator grants one"
    const roleNone = useAuthRoles().data?.roles.length === 0
    // "New table" dialog (it can be pressed without the create privilege; it is marked red inside)
    const [creating, setCreating] = useState(false)
    const [notice, setNotice] = useState<ScanNotice>()
    const [search, setSearch] = useState("")
    const [view, setView] = useState<DataView>(readDataView)
    const changeView = (patch: Partial<DataView>) => {
        const next = { ...view, ...patch }
        setView(next)
        writeDataView(next)
    }
    const byGroup = view.list_by === "group"
    const [showHidden, setShowHidden] = useState(false)
    const [viewMenu, setViewMenu] = useState<HTMLElement | null>(null)
    // Tried to select a seventh (cleared when the selected or removed items change)
    const [limitNotice, setLimitNotice] = useState(false)

    // The list is cached by react-query (changing hidden or tags in the info tab invalidates ['tables']).
    // tables undefined = before loading
    const listQuery = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    const tables = listQuery.data
    const loadError = listQuery.isError
    const load = listQuery.refetch
    const { sync } = selection
    useEffect(() => sync(tables), [sync, tables])

    // Row menu (the ... button and the right click), and the list of targets for "Add to map >" (put on the opened item)
    const [rowMenu, setRowMenu] = useState<{ table: TableListItem, x: number, y: number } | null>(null)
    const [addMenu, setAddMenu] = useState<HTMLElement | null>(null)
    const closeMenus = () => {
        setAddMenu(null)
        setRowMenu(null)
    }
    const saveMeta = useSaveTableMetaOf()
    /** Changes the display name or group (same PUT /tables/:uid as the info tab; empty removes it = back to the value from the comment; without permission the api's 403 is shown) */
    const editMeta = async (table: TableListItem, key: "label" | "group") => {
        const current = table.properties?.[key]
        const value = await getDialog().prompt(key === "label" ? L.row.label_prompt : L.row.group_prompt, {
            title: (key === "label" ? L.row.rename_label : L.row.change_group).replace("{name}", table.display_name || table.table_name),
            defaultValue: typeof current === "string" ? current : "",
        })
        if (value === null || value === undefined) { return }
        const next = value.trim() || null
        if (next === (typeof current === "string" ? current.trim() || null : null)) { return }
        const res = await saveMeta(table, { [key]: next })
        if (!res.ok) { await getDialog().alert(res.message.text, res.message.severity === "error" ? { severity: "error" } : undefined) }
    }

    /** Reloads the DB. With uid, only that table ("Refresh structure" of the right click; POST /tables/:uid/scan) */
    const onScan = useCallback(async (uid?: string) => {
        setScanning(true)
        setNotice(undefined)
        try {
            // 409 (scan_running) is not an exception; it is decided by reason in the body
            const res = await Post<{ result?: boolean; reason?: string; rows?: TablesScanResult[] }, true>(
                uid ? `tables/${encodeURIComponent(uid)}/scan` : "tables/scan",
                undefined,
                { responseRaw: true, validateStatus: s => [200, 403, 409].includes(s) },
            )
            const result = _.first(res.data?.rows ?? [])
            if (!res.data?.result || !result) {
                // 403 role_required: a general user who has not chosen a role (whole reload; a single table is not visible, so 404)
                const reason = res.data?.reason
                setNotice({ kind: "error", message: reason === "scan_running" ? L.errors.scan_running : reason === "role_required" ? (roleNone ? L.errors.role_none : L.errors.role_required) : L.errors.scan_failed })
                return
            }
            setNotice({ kind: "result", result })
            // Also refetch the completion candidates of the SQL editor (they come from tables_info)
            void queryClient.invalidateQueries({ queryKey: QUERY_CATALOG_KEY })
            // And the detail of the open table (['table', uid]): a change of the comment raises the version, so saving with the old updated_at would give 409
            void queryClient.invalidateQueries({ queryKey: ["table"] })
            onScanned?.()
            await load()
        } catch (e) {
            console.error("TABLES_SCAN", e)
            setNotice({ kind: "error", message: L.errors.scan_failed })
        } finally {
            setScanning(false)
        }
    }, [Post, load, L, queryClient, onScanned, roleNone])

    const allGroups = useMemo(() => {
        const names = _.uniq((tables ?? []).map(t => t.display_group ?? NO_GROUP))
        return [...names.filter(g => g !== NO_GROUP).sort((a, b) => a.localeCompare(b)), ...(names.includes(NO_GROUP) ? [NO_GROUP] : [])]
    }, [tables])
    const hiddenCount = useMemo(() => (tables ?? []).filter(t => t.is_hidden).length, [tables])

    // Search is a partial match on "schema.name", display name, group or tag (case-insensitive; it also works as a schema filter)
    const groups = useMemo(() => {
        const q = search.trim().toLowerCase()
        const filtered = (tables ?? []).filter(t =>
            ((canShowHidden && showHidden) || !t.is_hidden)
            && (!q || [`${t.table_schema}.${t.table_name}`, t.display_name, t.display_group, ...(t.tags ?? [])].some(s => s?.toLowerCase().includes(q))),
        )
        if (byGroup) {
            const grouped = _.groupBy(filtered, t => t.display_group ?? NO_GROUP)
            return allGroups.filter(g => grouped[g]).map(g => [g, grouped[g]] as [string, TableListItem[]])
        }
        // The api returns them in schema, name order, so the key order of groupBy is the schema order as it is
        return Object.entries(_.groupBy(filtered, t => t.table_schema))
    }, [tables, search, byGroup, allGroups, canShowHidden, showHidden])

    // Tables without a geometry column are not selected; a notice is shown at the bottom of the screen
    const [noGeomNotice, setNoGeomNotice] = useState(0)
    const toggleSelect = (table: TableListItem) => {
        const result = selection.toggle(table)
        setLimitNotice(result === "full")
        if (result === "no_geom") { setNoGeomNotice(Date.now()) }
    }
    const clearSelection = () => {
        selection.clear()
        setLimitNotice(false)
    }
    const shownTables = useMemo(() => new Map(groups.flatMap(([, items]) => items).map(t => [t.uid, t])), [groups])
    // Keyboard: arrow up/down to the adjacent row (focus = the item being looked at), Enter opens, Space selects / deselects, Esc deselects everything.
    // By default Enter and Space on a button press it (open, or select while comparing), so they are taken before they reach the row.
    // ButtonBase presses on keyup for Space, so keyup is stopped too
    const onListKeyUp = (e: KeyboardEvent<HTMLElement>) => {
        if (e.key === " " && (e.target as HTMLElement).dataset.tableRow) { e.preventDefault() }
    }
    const onListKeyDown = (e: KeyboardEvent<HTMLElement>) => {
        const row = (e.target as HTMLElement).closest<HTMLElement>("[data-table-row]")
        if (e.key === "Escape") {
            clearSelection()
            return
        }
        if (!row || e.target !== row) { return }
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault()
            e.stopPropagation()
            const t = shownTables.get(row.dataset.tableRow ?? "")
            if (t && e.key === "Enter") { onOpenTable?.(t) } else if (t) { toggleSelect(t) }
            return
        }
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") { return }
        e.preventDefault()
        const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-table-row]")]
        rows[rows.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1)]?.focus()
    }

    return (
        <PanelShell
            footer={onAddToMap && <MakeMapFooter count={selection.count} targets={addTargets ?? []} onPick={t => onAddToMap(selection.tables, t)} tour="data.add" />}
            toolbar={
                <>
                    {/* No heading (the left rail tells which it is). The buttons are pushed to the right */}
                    <Box sx={{ flex: 1 }} />
                    <Tooltip title={L.scan_hint}>
                        <Button
                            size="small"
                            data-tour="data.scan"
                            // Not the same magnifier as the search field (this one matches against the DB)
                            startIcon={scanning ? <CircularProgress size={16} /> : <Icon.Sync />}
                            disabled={scanning}
                            onClick={() => void onScan()}
                        >
                            {L.buttons.scan}
                        </Button>
                    </Tooltip>
                    {/* The main action of this panel is import (open data, URL and saved scenarios are separated by tiles on the import screen, so the header has no "Open data" button).
                        "New table" is shown whatever the create privilege (a schema where the user cannot create is marked red in the dialog) */}
                    <Button size="small" variant="contained" disableElevation startIcon={<Icon.Import />} onClick={onImport} disabled={!onImport} data-tour="data.import">
                        {L.buttons.import}
                    </Button>
                    <Button size="small" variant="outlined" startIcon={<Icon.Add />} onClick={() => setCreating(true)} data-tour="data.new_table">
                        {L.buttons.new_table}
                    </Button>
                </>
            }
            // Search, schema / group and the view toggle in one row. When the panel is narrow, schema / group and the toggle go to the lower row, side by side at the right.
            // Only the search field is full width (with :first-of-type the first button = the toggle was also full width and wrapped below)
            header={!_.isEmpty(tables) && (
                <>
                    <Stack
                        direction="row"
                        spacing={1}
                        useFlexGap
                        data-tour="data.filter"
                        sx={{
                            alignItems: "center",
                            flexWrap: "nowrap",
                            [`@container (max-width: ${TOOLBAR_NARROW_PX}px)`]: { flexWrap: "wrap", "& > :first-child": { flexBasis: "100%" }, "& > :nth-child(2)": { ml: "auto" } },
                        }}
                    >
                        <SearchField placeholder={L.filters.search} value={search} onChange={setSearch} />
                        <ToggleButtonGroup
                            size="small"
                            exclusive
                            value={view.list_by}
                            onChange={(_e, v: ListBy | null) => { if (v) { changeView({ list_by: v }) } }}
                            aria-label={L.view.list_by}
                            sx={{ ...TOGGLE_SX, flexShrink: 0 }}
                        >
                            <ToggleButton value="schema">{L.view.by_schema}</ToggleButton>
                            <ToggleButton value="group">{L.view.by_group}</ToggleButton>
                        </ToggleButtonGroup>
                        <Button size="small" startIcon={<Icon.AppSettings />} onClick={e => setViewMenu(e.currentTarget)} aria-haspopup="menu" sx={{ flexShrink: 0 }}>
                            {L.view.menu}
                        </Button>
                        <Menu anchorEl={viewMenu} open={!!viewMenu} onClose={() => setViewMenu(null)}>
                            <ListSubheader sx={{ lineHeight: "32px" }}>{L.view.name_by}</ListSubheader>
                            {NAME_BY.map(n => (
                                <MenuItem key={n} dense selected={view.name_by === n} onClick={() => { changeView({ name_by: n }); setViewMenu(null) }}>
                                    <ListItemIcon>{view.name_by === n && <Icon.Done fontSize="small" />}</ListItemIcon>
                                    {n === "display" ? L.view.display_name : L.view.real_name}
                                </MenuItem>
                            ))}
                            {canShowHidden && hiddenCount > 0 && (
                                <MenuItem dense onClick={() => setShowHidden(v => !v)}>
                                    <ListItemIcon><Switch size="small" checked={showHidden} tabIndex={-1} /></ListItemIcon>
                                    {`${L.filters.show_hidden} (${hiddenCount})`}
                                </MenuItem>
                            )}
                        </Menu>
                    </Stack>
                    {/* Bar shown while items are selected (when a seventh is tried, it is replaced by the notice of the limit) */}
                    {(selection.count > 0 || limitNotice) && (
                        <PickBar
                            text={limitNotice
                                ? L.selection.limit.replace("{n}", String(selection.limit))
                                : L.selection.selecting.replace("{n}", String(selection.count)).replace("{max}", String(selection.limit))}
                            clearLabel={L.selection.clear_all}
                            onClear={clearSelection}
                        />
                    )}
                </>
            )}
        >
            <Stack spacing={1.5} style={styles.dataBody} sx={{ containerType: "inline-size" }}>
                {notice?.kind === "result" && (
                    <Alert severity="success" onClose={() => setNotice(undefined)} sx={{ py: 0 }}>
                        {(["added", "updated", "removed", "unchanged"] as const)
                            .map(k => `${L.scan_result[k]} ${notice.result[k].toLocaleString()}`)
                            .join(" / ")}
                    </Alert>
                )}
                {notice?.kind === "error" && (
                    <Alert severity="warning" onClose={() => setNotice(undefined)} sx={{ py: 0 }}>
                        {notice.message}
                    </Alert>
                )}
                {loadError && <Alert severity="error" sx={{ py: 0 }}>{L.errors.load_failed}</Alert>}

                {tables === undefined && !loadError && <LinearProgress />}

                {/* With zero items, the next step is shown as cards */}
                {tables?.length === 0 && (
                    <DataEmpty scanning={scanning} onScan={() => void onScan()} onImport={onImport} onPublic={onPublic} onNewTable={() => setCreating(true)} />
                )}

                {!_.isEmpty(tables) && (
                    <>
                        <Snackbar
                            key={noGeomNotice}
                            open={noGeomNotice > 0}
                            message={L.selection.no_geom}
                            autoHideDuration={4000}
                            onClose={() => setNoGeomNotice(0)}
                        />

                        {_.isEmpty(groups)
                            ? <Typography variant="body2" sx={{ color: "text.secondary", textAlign: "center", py: 4 }}>{L.no_match}</Typography>
                            : (
                                <List dense disablePadding onKeyDownCapture={onListKeyDown} onKeyUpCapture={onListKeyUp}>
                                    {groups.map(([heading, items]) => (
                                        <li key={heading}>
                                            <ul style={styles.groupList}>
                                                <ListSubheader sx={{ lineHeight: "32px", fontWeight: 600 }}>
                                                    {`${byGroup && heading === NO_GROUP ? L.no_group : heading} (${items.length})`}
                                                </ListSubheader>
                                                {items.map(t => {
                                                    const sel = selection.get(t.uid)
                                                    // The list stays usable even if one row fails
                                                    return (
                                                        <AreaErrorBoundary key={t.uid} variant="row">
                                                        <TableRow
                                                            table={t}
                                                            nameBy={view.name_by}
                                                            showSchema={byGroup}
                                                            selected={sel}
                                                            selecting={selection.count > 0}
                                                            color={sel ? slotColor(selection.colors, sel.slot) : null}
                                                            active={selection.activeUid === t.uid}
                                                            noFeatures={selection.noFeatures(t.uid)}
                                                            onToggleSelect={toggleSelect}
                                                            onOpen={onOpenTable}
                                                            onHover={onHoverTable}
                                                            onLeave={onLeaveTable}
                                                            onMenu={(table, pos) => setRowMenu({ table, ...pos })}
                                                        />
                                                        </AreaErrorBoundary>
                                                    )
                                                })}
                                            </ul>
                                        </li>
                                    ))}
                                </List>
                            )}
                    </>
                )}
            </Stack>
            {/* Row menu (the ... button and the right click). "Add to map" only for tables with a geometry column. Display name and group are shown without checking permission (the api decides in the end) */}
            <Menu
                open={!!rowMenu}
                onClose={closeMenus}
                anchorReference="anchorPosition"
                anchorPosition={rowMenu ? { top: rowMenu.y, left: rowMenu.x } : undefined}
            >
                {rowMenu && [
                    <MenuItem key="open" onClick={() => { closeMenus(); onOpenTable?.(rowMenu.table) }}>
                        <ListItemIcon><Icon.OpenInApp fontSize="small" /></ListItemIcon>
                        {L.row.open}
                    </MenuItem>,
                    ...(onOpenQuery ? [
                        <MenuItem key="query" onClick={() => { closeMenus(); onOpenQuery(rowMenu.table) }}>
                            <ListItemIcon><Icon.Code fontSize="small" /></ListItemIcon>
                            {L.row.open_query}
                        </MenuItem>,
                    ] : []),
                    ...(onAddToMap && !_.isEmpty(rowMenu.table.geom_columns) && !_.isEmpty(addTargets) ? [
                        <MenuItem key="add" selected={!!addMenu} onClick={e => setAddMenu(e.currentTarget)}>
                            <ListItemIcon><Icon.AddToMap /></ListItemIcon>
                            <ListItemText>{L.row.add_to}</ListItemText>
                            <Icon.Forward fontSize="small" sx={{ color: "text.secondary", ml: 1 }} />
                        </MenuItem>,
                    ] : []),
                    <Divider key="d1" />,
                    <MenuItem key="label" onClick={() => { closeMenus(); void editMeta(rowMenu.table, "label") }}>
                        <ListItemIcon><Icon.Rename fontSize="small" /></ListItemIcon>
                        {L.row.rename_label_menu}
                    </MenuItem>,
                    <MenuItem key="group" onClick={() => { closeMenus(); void editMeta(rowMenu.table, "group") }}>
                        <ListItemIcon><Icon.Group fontSize="small" /></ListItemIcon>
                        {L.row.change_group_menu}
                    </MenuItem>,
                    <MenuItem key="scan" disabled={scanning} onClick={() => { closeMenus(); void onScan(rowMenu.table.uid) }}>
                        <ListItemIcon><Icon.Sync fontSize="small" /></ListItemIcon>
                        {L.row.rescan}
                    </MenuItem>,
                ]}
            </Menu>
            {/* Targets of "Add to map >" (the same popover as the footer) */}
            <AddToMapMenu
                anchor={rowMenu ? addMenu : null}
                targets={addTargets ?? []}
                onClose={() => setAddMenu(null)}
                onPick={t => {
                    const table = rowMenu?.table
                    closeMenus()
                    if (table) { onAddToMap?.([table], t) }
                }}
            />
            <CreateTableDialog open={creating} onClose={() => setCreating(false)} />
        </PanelShell>
    )
}
