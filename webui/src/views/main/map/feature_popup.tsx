import UseApiManager from "@_manager/api"
import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, IconButton, LinearProgress, List, ListItem, ListItemButton, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import type { TableRowDetail } from "kazamap-shared/types/tables"
import { useColumnHeaders, useTableDetail } from "../table/column_label"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { FloatingPanel, LIST_PANEL_WIDTH, type PanelSize } from "../common/floating_panel"
import { useFormatCell } from "../common/format_cell"
import { LabelSeparator } from "@_locales/punct"

// Popup for features of the open map. Shows the features at the clicked point from everything overlaid (item list, temporarily overlaid tables, SQL results).
// When several overlap, the user picks from a list (modeled on the table map's FeaturePopup, without "Show in grid").
// Shown in a movable, resizable box (FloatingPanel). The list and heading use the reference label text when the layer is the reference label target
// (the top item of the list); otherwise "layer name: key".

const styles = {
    dot: {
        width: "10px",
        height: "10px",
        borderRadius: "50%",
        flexShrink: 0,
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        padding: "0 0.75rem 0.5rem",
    },
    row: {
        display: "grid",
        gridTemplateColumns: "minmax(80px, 35%) 1fr",
        gap: "0.5rem",
        padding: "2px 0",
    },
    value: {
        overflowWrap: "anywhere",
        whiteSpace: "pre-wrap",
    },
} satisfies StyleSet

/** One feature at the clicked point */
export interface FeatureHit {
    /** Id unique within the list */
    id: string
    /** Name and color of the source layer */
    name: string
    color: string
    /** uid of the saved layer in the item list (to check if it is the reference label target; null for others) */
    layerUid: string | null
    /** Key of the table row (only for layers that have a key) */
    key: string | null
    /** Position of the row in a SQL result (GeoJSON before saving) */
    row: number | null
    /** uid of the table to fetch the row from (a temporarily overlaid table: tiles carry only the key) */
    rowsOf: string | null
    /** uid of the source table (temporarily overlaid tables and layers made from tables; used to look up column display names). null for others */
    tableOf: string | null
    /** Attributes of the feature (tile properties, or the row of a SQL result) */
    values: [string, unknown][]
    /** Extent of the shape drawn at the click (only when features overlap; the list's "Go to this feature" fits to it) */
    box?: LonLatBoxes | null
}

/** A composite key is a JSON array (same as the table map) */
const keyLabel = (key: string) => {
    const parsed = _.parseJSON(key)
    return Array.isArray(parsed) ? parsed.join(", ") : key
}

/** labels: column name to display name (only for features from tables; the column name when missing; the column name goes in the tooltip) */
const Attributes = ({ values, labels }: { values: [string, unknown][], labels: ReadonlyMap<string, string> }) => {
    const formatValue = useFormatCell()
    const { working_map: { popup: L } } = useMainLocale()
    if (!values.length) { return <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.no_attributes}</Typography> }
    return values.map(([name, value]) => (
        <Box key={name} style={styles.row}>
            <Typography variant="caption" noWrap sx={{ color: "text.secondary" }} title={name}>{labels.get(name) ?? name}</Typography>
            <Typography variant="caption" style={styles.value} sx={value === null || value === undefined ? { color: "text.disabled", fontStyle: "italic" } : undefined}>
                {formatValue(value)}
            </Typography>
        </Box>
    ))
}

/** Attributes. For a temporarily overlaid table the row is fetched by key (same key as OverlayAttributes of the import map) */
const HitAttributes = ({ hit }: { hit: FeatureHit }) => {
    const { working_map: { popup: L } } = useMainLocale()
    const { GetFirst } = UseApiManager()
    const fetches = !!hit.rowsOf && !!hit.key
    const row = useQuery({
        queryKey: ["rows", hit.rowsOf, "pk", hit.key],
        queryFn: () => GetFirst<TableRowDetail>(`tables/${encodeURIComponent(hit.rowsOf!)}/rows/${encodeURIComponent(hit.key!)}`).then(r => r ?? null),
        enabled: fetches,
        staleTime: Infinity,
        retry: false,
    })
    // Column display names come from the source table's detail (the column names stay when it cannot be read)
    const { labels } = useColumnHeaders(useTableDetail(hit.tableOf).data)
    if (!fetches) { return <Attributes values={hit.values} labels={labels} /> }
    if (row.isFetching) { return <LinearProgress /> }
    if (row.isError || !row.data) { return <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.load_failed}</Typography> }
    return <Attributes values={row.data.columns.map((c, i): [string, unknown] => [c, row.data!.row[i]])} labels={labels} />
}

/** Popup listing the features at the clicked point. Opens at "at"; the user's resize is kept by the parent through size */
export const FeaturePopup = ({ hits, listText, selected, at, size, onSizeChange, onSelect, onFly, onClose }: {
    hits: FeatureHit[]
    /** Reference label text (only for features of the target layer). null: every selected column is NULL, so the key etc. is shown in gray. undefined: not the target, or none selected */
    listText: (hit: FeatureHit) => string | null | undefined
    selected: number
    /** Where the click opened it (initial position of the FloatingPanel) */
    at: { clientX: number, clientY: number }
    /** Size changed with the handle (null: default width, height fitted to the content) */
    size: PanelSize | null
    onSizeChange: (size: PanelSize) => void
    onSelect: (i: number) => void
    /** "Go to this feature" at the right of a list row (the button is shown only for features that have an extent) */
    onFly: (i: number) => void
    onClose: () => void
}) => {
    const { working_map: { popup: L } } = useMainLocale()
    /** Name when there is no reference label text ("layer name: key", "row n"; the layer name when neither exists) */
    const fallback = (hit: FeatureHit) => hit.key !== null ? `${hit.name}${LabelSeparator()}${keyLabel(hit.key)}`
        : hit.row !== null ? `${hit.name}${LabelSeparator()}${L.row.replace("{n}", String(hit.row + 1))}`
            : hit.name
    const label = (hit: FeatureHit) => listText(hit) ?? fallback(hit)
    const current = hits[selected]
    return (
        <FloatingPanel
            at={at}
            size={size}
            width={hits.length > 1 ? LIST_PANEL_WIDTH : undefined}
            onSizeChange={onSizeChange}
            onClose={onClose}
            head={<>
                {current && <Box style={{ ...styles.dot, background: current.color, marginRight: "0.25rem" }} />}
                {/* When the reference label text is shown, the layer name and key move to the tooltip */}
                <Typography variant="subtitle2" noWrap sx={{ flex: 1 }} title={current ? fallback(current) : undefined}>
                    {current ? label(current) : L.choose}
                </Typography>
                <IconButton size="small" onClick={onClose} aria-label={L.close}>
                    <Icon.Close fontSize="small" />
                </IconButton>
            </>}
        >
            {hits.length > 1 && (
                <List dense disablePadding sx={{ maxHeight: 96, overflow: "auto", borderBottom: 1, borderColor: "divider" }}>
                    {hits.map((hit, i) => (
                        // "Go to this feature" at the right (when several overlap at the zoom drawn, pick one and fit to it)
                        <ListItem
                            key={hit.id}
                            disablePadding
                            secondaryAction={hit.box && (
                                <IconButton size="small" edge="end" onClick={() => onFly(i)} aria-label={L.fly} title={L.fly} sx={{ p: 0.25 }}>
                                    <Icon.ZoomTo sx={{ fontSize: 14 }} />
                                </IconButton>
                            )}
                        >
                            <ListItemButton selected={i === selected} onClick={() => onSelect(i)} sx={{ py: 0, gap: 1 }} title={fallback(hit)}>
                                <Box style={{ ...styles.dot, background: hit.color }} />
                                {/* Gray when reference label columns are selected and all are NULL */}
                                <Typography variant="caption" noWrap sx={listText(hit) === null ? { color: "text.secondary" } : undefined}>{label(hit)}</Typography>
                            </ListItemButton>
                        </ListItem>
                    ))}
                </List>
            )}
            <Box style={styles.body}>
                {current && <HitAttributes key={current.id} hit={current} />}
            </Box>
        </FloatingPanel>
    )
}
