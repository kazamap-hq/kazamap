import { useStyleEditorLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Collapse, IconButton, Paper, Typography } from "@mui/material"
import { type GeomKind, type KazaLayer, type LegendSymbol, LegendSymbolOf } from "kazamap-shared/style"
import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { SymbolIcon } from "./legend_symbol"
import { useSwatchEdge } from "./legend_symbols"
import { readStorage, writeStorage } from "../pane_layout"
import { type LegendSource, LegendOf, useFormatNumber } from "../style_editor/expressions"

// Map legend and the current zoom. Layers whose color property is step / match / interpolate get a legend by level automatically
// (not built from complex hand-written expressions). With all (the map section), every visible layer is listed, including single-color ones.
// Swatches have the same shape as the map's symbols (legend symbols; legend_symbol.tsx). Placed at the bottom right of the map.
// The legend heading can be grabbed and moved, and it can be collapsed (the zoom display stays at the bottom right). The position is kept as an offset from the original bottom-right position,
// so it stays toward the bottom right when the map size changes. It never leaves the map. Collapsing shrinks it back to the original position (heading only, not movable); expanding returns it to the moved position.
// Position and collapsed state are remembered in localStorage per map kind (open when nothing is remembered).
// It is collapsed while a drawer is open (autoCollapse) and on a narrow map (below NARROW_WIDTH); it can be opened by hand but that is not remembered, and leaving that state returns to the remembered form.

const styles = {
    root: {
        position: "absolute",
        // Right above the sources button in the bottom right corner (bottom 10px, about 34px high; styles.sources in index.tsx)
        bottom: "52px",
        insetInlineEnd: "10px",
        zIndex: 2,
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-end",
        gap: "0.375rem",
        // Keep it below the bottom edge of the top right buttons (tilt 112px, basemap 152px, overlay 192px, reference label 232px; index.tsx, table/overlay.tsx, label_control.tsx)
        maxHeight: "calc(100% - 296px)",
        pointerEvents: "none",
    },
    legends: {
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        maxWidth: "260px",
        pointerEvents: "auto",
        // When collapsing or expanding it moves between the original position (it stops following the drag while dragging)
        transition: "transform 225ms ease-in-out",
    },
    // The place to grab and move (the collapse button is here too). Not a map interaction or text selection
    header: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        flexShrink: 0,
        padding: "0.125rem 0.125rem 0.125rem 0.625rem",
        userSelect: "none",
        touchAction: "none",
    },
    headerTitle: {
        flex: 1,
        fontWeight: 600,
    },
    // After opening finishes, scrolls within the maximum height (the height of Collapse is what remains below the heading)
    collapse: {
        minHeight: 0,
    },
    body: {
        padding: "0 0.625rem 0.375rem",
    },
    item: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        minHeight: "18px",
    },
    label: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    gradient: {
        width: "14px",
        height: "72px",
        borderRadius: "2px",
        flexShrink: 0,
    },
    zoom: {
        padding: "0.125rem 0.5rem",
        fontVariantNumeric: "tabular-nums",
    },
} satisfies StyleSet

/** Kind of map that shows the legend (position and collapsed state are remembered separately) */
export type MapLegendKind = "table" | "main"

type Placement = { dx: number, dy: number, collapsed: boolean | null }

const HOME: Placement = { dx: 0, dy: 0, collapsed: null }
// Collapsed on maps narrower than this
const NARROW_WIDTH = 640
// Gap from the map edge, and the step for arrow keys (larger with Shift)
const EDGE = 4
const STEP = 10
const STEP_LARGE = 50

const storageKey = (kind: MapLegendKind) => `kazamap:map_legend:${kind}`

const readPlacement = (kind: MapLegendKind): Placement => {
    try {
        const v = JSON.parse(readStorage(storageKey(kind)) ?? "null")
        if (v && Number.isFinite(v.dx) && Number.isFinite(v.dy) && typeof v.collapsed === "boolean") {
            return { dx: v.dx, dy: v.dy, collapsed: v.collapsed }
        }
    } catch { /* A broken value falls back to the original position */ }
    return HOME
}

const writePlacement = (kind: MapLegendKind, p: Placement) => writeStorage(storageKey(kind), JSON.stringify({ ...p, collapsed: !!p.collapsed }))

/** Swatch (a square for polygons, a line for lines, a circle for points). With a symbol it has the same shape as the map's symbol and only the color is color. A faint outer edge (legend_symbol.tsx) */
const Swatch = ({ type, color, symbol }: { type: string, color: string, symbol?: LegendSymbol | null }) => {
    const edge = useSwatchEdge()
    return symbol
    ? <SymbolIcon symbol={{ ...symbol, colors: [color], scheme: "single" }} size={16} />
    : (
    <Box
        component="span"
        sx={{
            flexShrink: 0,
            bgcolor: color,
            boxShadow: `0 0 0 1px ${edge}`,
            ...(type === "line" ? { width: 16, height: 3, borderRadius: 1 }
                : type === "circle" ? { width: 10, height: 10, borderRadius: "50%", mx: "3px" }
                    : { width: 16, height: 12, borderRadius: "2px" }),
        }}
    />
    )
}

const LegendBody = ({ source, symbol }: { source: LegendSource, symbol?: LegendSymbol | null }) => {
    const { data: L } = useStyleEditorLocale()
    const edge = useSwatchEdge()
    const formatNumber = useFormatNumber()
    const { type, ramp } = source
    // Features whose value is NULL (match includes them in "other")
    const missing = ramp.shape !== "match" && ramp.missing !== null ? [{ color: String(ramp.missing), label: L.missing }] : []
    const itemRows = (items: { color: string, label: string }[]) => items.map((it, i) => (
        <Box key={i} style={styles.item}>
            <Swatch type={type} color={it.color} symbol={symbol} />
            <Typography variant="caption" style={styles.label} title={it.label}>{it.label}</Typography>
        </Box>
    ))
    if (ramp.shape === "interpolate") {
        // Smooth: the large value is at the top (vertical gradient with the maximum and minimum)
        const colors = ramp.stops.map(s => String(s[1])).toReversed()
        return (
            <>
                <Box style={styles.item}>
                    <Box style={{ ...styles.gradient, background: `linear-gradient(${colors.join(", ")})`, boxShadow: `0 0 0 1px ${edge}` }} />
                    <Box sx={{ display: "flex", flexDirection: "column", justifyContent: "space-between", height: 72 }}>
                        <Typography variant="caption">{formatNumber(ramp.stops.at(-1)![0])}</Typography>
                        <Typography variant="caption">{formatNumber(ramp.stops[0][0])}</Typography>
                    </Box>
                </Box>
                {itemRows(missing)}
            </>
        )
    }
    const items: { color: string, label: string }[] = ramp.shape === "match"
        ? [...ramp.cases.map(([label, color]) => ({ color: String(color), label: String(label) })), { color: String(ramp.fallback), label: L.other }]
        : (() => {
            const b = ramp.stops.map(([x]) => formatNumber(x))
            if (b.length === 0) { return [{ color: String(ramp.base), label: L.all }] }
            return [
                { color: String(ramp.base), label: L.below.replace("{b}", b[0]) },
                ...ramp.stops.map(([, color], i) => ({
                    color: String(color),
                    label: i === b.length - 1 ? L.above.replace("{a}", b[i]) : L.between.replace("{a}", b[i]).replace("{b}", b[i + 1]),
                })),
            ]
        })()
    return <>{itemRows([...items, ...missing])}</>
}

/** Layer to list in the legend (name, style in kazamap format, and the kind decided from geom_type (the symbol shape; omitted when unknown)) */
export type LegendLayer = { name: string, style: readonly KazaLayer[], geomKind?: GeomKind }

/** Legend by level for each layer (when the color is an expression) and the symbol */
const entriesOf = (layers: readonly LegendLayer[]) => layers.map(l => ({
    name: l.name, source: LegendOf(l.style, l.geomKind), symbol: LegendSymbolOf(l.style, l.geomKind),
}))

/**
 * Legend (pass layers with the front first) and the current zoom (only when zoom is passed). With all, single-color layers are listed too with symbol and name,
 * otherwise only layers that can have a level legend. Without anything to list, no legend is shown. autoCollapse collapses it while a drawer is open.
 */
export const MapLegend = ({ layers, zoom, kind, all = false, autoCollapse = false }: {
    layers: LegendLayer[], zoom?: number | null, kind: MapLegendKind, all?: boolean, autoCollapse?: boolean,
}) => {
    const { data: L } = useStyleEditorLocale()
    const sources = entriesOf(layers).filter(e => e.source || (all && e.symbol))
    const hasLegend = sources.length > 0
    const [placement, setPlacement] = useState(() => readPlacement(kind))
    // Collapse for narrow maps and while a drawer is open (a manual toggle is kept in override and dropped when leaving that state)
    const [narrow, setNarrow] = useState(false)
    const auto = autoCollapse || narrow
    const [override, setOverride] = useState<boolean | null>(null)
    const [prevAuto, setPrevAuto] = useState(auto)
    if (prevAuto !== auto) {
        setPrevAuto(auto)
        setOverride(null)
    }
    const rootRef = useRef<HTMLDivElement>(null)
    const paperRef = useRef<HTMLDivElement>(null)
    const drag = useRef<{ x: number, y: number, dx: number, dy: number } | null>(null)
    const [dragging, setDragging] = useState(false)

    // Keep the offset inside the map. The position before the offset comes from offset, which transform does not affect (so it stays right in the middle of the collapse / expand motion)
    const clamp = useCallback((dx: number, dy: number) => {
        const paper = paperRef.current, root = rootRef.current
        const area = root?.parentElement?.getBoundingClientRect()
        // Do not move on a hidden map (size 0)
        if (!paper || !root || !area || area.width === 0 || area.height === 0) { return { dx, dy } }
        const base = root.getBoundingClientRect()
        const left = base.left + paper.offsetLeft, top = base.top + paper.offsetTop
        const fit = (v: number, min: number, max: number) => Math.max(Math.min(v, max), min)
        return {
            dx: fit(dx, area.left + EDGE - left, area.right - EDGE - (left + paper.offsetWidth)),
            dy: fit(dy, area.top + EDGE - top, area.bottom - EDGE - (top + paper.offsetHeight)),
        }
    }, [])

    const moveTo = (dx: number, dy: number, save: boolean) => {
        const next = { ...placement, ...clamp(dx, dy) }
        setPlacement(next)
        if (save) { writePlacement(kind, next) }
    }
    const update = (patch: Partial<Placement>) => {
        const next = { ...placement, ...patch }
        setPlacement(next)
        writePlacement(kind, next)
    }
    const collapsed = auto ? override ?? true : !!placement.collapsed
    const toggle = () => auto ? setOverride(!collapsed) : update({ collapsed: !collapsed })

    // Width of the map (measured before drawing, so collapsing after opening is not visible)
    useLayoutEffect(() => {
        const width = rootRef.current?.parentElement?.clientWidth
        if (width !== undefined && width > 0) { setNarrow(width < NARROW_WIDTH) }
    }, [hasLegend])

    // When the map or legend size changes (pane border, opening, layers added or removed), push it back inside. The remembered value is not rewritten.
    // While collapsed it is at the original position, so recheck with the size when open
    useEffect(() => {
        const paper = paperRef.current, area = rootRef.current?.parentElement
        if (!paper || !area) { return }
        const observer = new ResizeObserver(() => {
            // Do not decide again on a hidden map (width 0)
            if (area.clientWidth > 0) { setNarrow(area.clientWidth < NARROW_WIDTH) }
            setPlacement(p => {
                if (p.collapsed) { return p }
                const { dx, dy } = clamp(p.dx, p.dy)
                return dx === p.dx && dy === p.dy ? p : { ...p, dx, dy }
            })
        })
        observer.observe(paper)
        observer.observe(area)
        return () => observer.disconnect()
    }, [hasLegend, clamp])

    const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
        if (collapsed || e.button !== 0 || (e.target as Element).closest("button")) { return }
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, y: e.clientY, dx: placement.dx, dy: placement.dy }
        setDragging(true)
    }
    const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
        const d = drag.current
        if (d) { moveTo(d.dx + e.clientX - d.x, d.dy + e.clientY - d.y, false) }
    }
    // Computed from the coordinates of the release event and remembered (stays right even if the last pointermove has not been drawn yet)
    const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
        const d = drag.current
        if (!d) { return }
        drag.current = null
        setDragging(false)
        moveTo(d.dx + e.clientX - d.x, d.dy + e.clientY - d.y, true)
    }
    // The coordinates of pointercancel cannot be relied on, so remember the current position
    const onPointerCancel = () => {
        if (!drag.current) { return }
        drag.current = null
        setDragging(false)
        writePlacement(kind, placement)
    }
    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        if (e.target !== e.currentTarget) { return }
        const step = e.shiftKey ? STEP_LARGE : STEP
        const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
        if (collapsed && e.key !== "Enter" && e.key !== " ") { return }
        if (e.key in arrows) {
            const [x, y] = arrows[e.key]
            moveTo(placement.dx + x, placement.dy + y, true)
        } else if (e.key === "Home") {
            update({ dx: 0, dy: 0 })
        } else if (e.key === "Enter" || e.key === " ") {
            toggle()
        } else {
            return
        }
        e.preventDefault()
    }

    if (!hasLegend && (zoom === null || zoom === undefined)) { return null }
    // While collapsed it is at the original position
    const shown = collapsed ? { dx: 0, dy: 0 } : placement
    return (
        <Box ref={rootRef} style={styles.root}>
            {hasLegend && (
                <Paper ref={paperRef} elevation={1} style={{ ...styles.legends, transform: `translate(${shown.dx}px, ${shown.dy}px)`, ...(dragging ? { transition: "none" } : {}) }}>
                    <Box
                        style={styles.header}
                        sx={{
                            borderRadius: 1,
                            "&:focus-visible": { outline: 2, outlineColor: "primary.main", outlineOffset: -2 },
                            ...(collapsed ? {} : { cursor: "grab", "&:active": { cursor: "grabbing" } }),
                        }}
                        tabIndex={0}
                        role="group"
                        aria-label={collapsed ? L.legend.title : L.legend.move}
                        title={collapsed ? undefined : L.legend.hint}
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                        onPointerCancel={onPointerCancel}
                        onDoubleClick={e => { if (!collapsed && !(e.target as Element).closest("button")) { update({ dx: 0, dy: 0 }) } }}
                        onKeyDown={onKeyDown}
                    >
                        <Typography variant="caption" style={styles.headerTitle}>{L.legend.title}</Typography>
                        <IconButton
                            size="small"
                            aria-label={collapsed ? L.legend.expand : L.legend.collapse}
                            aria-expanded={!collapsed}
                            title={collapsed ? L.legend.expand : L.legend.collapse}
                            onClick={toggle}
                        >
                            {collapsed ? <Icon.Collapse fontSize="inherit" /> : <Icon.Expand fontSize="inherit" />}
                        </IconButton>
                    </Box>
                    <Collapse in={!collapsed} unmountOnExit style={styles.collapse} sx={{ "&.MuiCollapse-entered": { overflowY: "auto" } }}>
                        <Box style={styles.body}>
                            {sources.map(({ name, source, symbol }, i) => source
                                ? (
                                    <Box key={i} sx={{ mt: i ? 0.75 : 0 }}>
                                        <Typography variant="caption" component="div" style={styles.label} sx={{ fontWeight: 600 }} title={name}>{name}</Typography>
                                        <Typography variant="caption" component="div" style={styles.label} sx={{ color: "text.secondary" }}>{source.ramp.column}</Typography>
                                        <LegendBody source={source} symbol={symbol} />
                                    </Box>
                                )
                                : (
                                    <Box key={i} style={styles.item} sx={{ mt: i ? 0.75 : 0 }}>
                                        {symbol && <SymbolIcon symbol={symbol} size={16} />}
                                        <Typography variant="caption" style={styles.label} sx={{ fontWeight: 600 }} title={name}>{name}</Typography>
                                    </Box>
                                ))}
                        </Box>
                    </Collapse>
                </Paper>
            )}
            {zoom !== null && zoom !== undefined && (
                <Paper elevation={1} style={styles.zoom}>
                    <Typography variant="caption">{`z ${zoom.toFixed(1)}`}</Typography>
                </Paper>
            )}
        </Box>
    )
}

/**
 * Legend on the printed paper. Lists every visible layer with the same swatches (legend symbols) as the legend on the map (not movable, not collapsible).
 * A layer not painted with a color expression gets one symbol. columns is the number of columns to list in (for the layout with the legend at the bottom).
 */
export const PrintLegend = ({ layers, columns = 1 }: { layers: LegendLayer[], columns?: number }) => (
    <Box sx={{ display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, columnGap: 2, rowGap: 0.75 }}>
        {entriesOf(layers).map(({ name, source, symbol }, i) => {
            return (
                <Box key={i} sx={{ breakInside: "avoid", minWidth: 0 }}>
                    <Box style={styles.item}>
                        {!source && symbol && <SymbolIcon symbol={symbol} size={16} />}
                        <Typography variant="caption" component="div" style={styles.label} sx={{ fontWeight: 600 }}>{name}</Typography>
                    </Box>
                    {source && (
                        <>
                            <Typography variant="caption" component="div" style={styles.label} sx={{ color: "text.secondary" }}>{source.ramp.column}</Typography>
                            <LegendBody source={source} symbol={symbol} />
                        </>
                    )}
                </Box>
            )
        })}
    </Box>
)
