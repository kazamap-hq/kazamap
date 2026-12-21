import { useLocale, useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, IconButton, Tooltip } from "@mui/material"
import { FitBoundsOf, type LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import * as maplibregl from "maplibre-gl"
import { type RequestTransformFunction, type StyleSpecification } from "maplibre-gl"
import { useEffect, useMemo, useRef, useState } from "react"
import { FitMapTo, PREVIEW_FIT } from "./utils"
import { readStorage, writeStorage } from "../pane_layout"

// Minimap. At the bottom left of the map, above the scale: the extent (a box) of what is being viewed, and a frame for the area the main map shows (a white line with a black edge).
// - A second maplibregl.Map (no interaction). The basemap is the same as the main map (MapView passes the style without the overlaid data).
// - The minimap is fixed to the box (it does not follow the main map's zoom). When the frame goes outside the box, it zooms out until both the box and the frame fit.
// - The shape follows the box's aspect ratio (long side LONG_SIDE; the short side down to SHORT_SIDE_MIN).
// - Not shown: no box, a small box (fits in the main map at MAX_ZOOM), a box entirely visible in the main map (no way to get lost), or a main map narrower than MIN_MAP_WIDTH.
// - Click to slide there (easeTo), drag the frame to move the main map, and it can be collapsed (collapsing calls remove, because of the number of WebGL contexts).
// - The frame is the polygon of the four corners of the main map via unproject (it keeps its shape when tilted). Longitudes continue from the main map's center (not cut at the antimeridian).
// - A button at the top left fits to the box. Even when the frame does not fit and the minimap is hidden, the button still shows at the collapsed position (after zooming far out there would be no way back).

const LONG_SIDE = 160
const SHORT_SIDE_MIN = 80
/** Maximum zoom of the minimap. Not shown when the box is small enough to fit in the main map at this zoom */
const MAX_ZOOM = 14
/** Not shown on maps narrower than this (px) */
export const MINIMAP_MIN_MAP_WIDTH = 400
/** When the frame appears smaller than this, a dot is also drawn at the center (px; when the box is large and the main map is zoomed in) */
const FRAME_MIN_PX = 8
/** The top right has the collapse button, so leave more space at the top and right */
const PADDING = { top: 22, right: 22, bottom: 10, left: 10 }
/** Movement that tells a click from a drag (px) */
const CLICK_SLOP = 3
const COLLAPSED_KEY = "kazamap:minimap_collapsed"

/** Per map: whether a fly / ease is in progress (remembered by TrackEasing) */
const easingOf = new WeakMap<maplibregl.Map, { easing: boolean }>()
/**
 * Whether a fly / ease is in progress. maplibre-gl 6 dropped Map#isEasing, so movement that is not user input (no originalEvent) is remembered from movestart to moveend.
 * Add the listener once per map, before the other listeners (listeners of moveend already see false).
 */
const TrackEasing = (map: maplibregl.Map): { easing: boolean } => {
    let state = easingOf.get(map)
    if (!state) {
        const s = { easing: false }
        map.on("movestart", e => { s.easing = !e.originalEvent })
        map.on("moveend", () => { s.easing = false })
        easingOf.set(map, s)
        state = s
    }
    return state
}

const FRAME_SOURCE = "kazamap_minimap_frame"
const BOX_SOURCE = "kazamap_minimap_box"

/** Width taken at the bottom left (MapView shifts the notice at the bottom edge to the right of it). The button width when collapsed */
const SPACE_MARGIN = 16
const COLLAPSED_SPACE = 48

const styles = {
    root: {
        position: "absolute",
        insetInlineStart: "10px",
        bottom: "36px",
        // Before MapLibre's attribution (bottom right; long when expanded)
        zIndex: 3,
        borderRadius: "8px",
        overflow: "hidden",
        border: "2px solid #fff",
        boxShadow: "0 2px 8px rgba(0,0,0,0.3)",
    },
    canvas: {
        position: "absolute",
        inset: 0,
        cursor: "pointer",
    },
    toggle: {
        position: "absolute",
        top: "2px",
        insetInlineEnd: "2px",
        padding: "2px",
    },
    fit: {
        position: "absolute",
        top: "2px",
        insetInlineStart: "2px",
    },
    collapsed: {
        position: "absolute",
        insetInlineStart: "10px",
        bottom: "36px",
        zIndex: 2,
    },
} satisfies StyleSet

type Props = {
    /** The main map */
    map: maplibregl.Map | null
    /** Style with only the basemap */
    style: StyleSpecification
    transformRequest?: RequestTransformFunction
    /** Minimum zoom at which the basemap shows (photos etc.; zoomed out beyond it is black, so the minimap does not zoom out past it) */
    minzoom?: number
    /** The extent to fix the minimap to (what is being viewed; not shown without it) and its color */
    bbox: LonLatBoxes | null
    color: string
    /** Width taken at the bottom left (px; 0 when not shown) */
    onSpaceChange: (px: number) => void
}

type Ring = [number, number][]

const polygon = (rings: Ring[]): GeoJSON.FeatureCollection => ({
    type: "FeatureCollection",
    features: rings.map(r => ({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[...r, r[0]!]] } })),
})

/** Four corners of the area the main map shows (clockwise from the top left) */
const frameOf = (map: maplibregl.Map): Ring => {
    const { clientWidth: w, clientHeight: h } = map.getContainer()
    return ([[0, 0], [w, 0], [w, h], [0, h]] as [number, number][]).map(p => {
        const ll = map.unproject(p)
        return [ll.lng, ll.lat]
    })
}

/** Frame (and a center dot when it appears small) */
const frameData = (ring: Ring, mini: maplibregl.Map | null): GeoJSON.FeatureCollection => {
    const fc = polygon([ring])
    if (!mini) { return fc }
    const px = ring.map(ll => mini.project(ll))
    const size = Math.max(...px.map(p => p.x)) - Math.min(...px.map(p => p.x))
    if (size >= FRAME_MIN_PX) { return fc }
    const center: [number, number] = [ring.reduce((a, p) => a + p[0], 0) / ring.length, ring.reduce((a, p) => a + p[1], 0) / ring.length]
    return { ...fc, features: [...fc.features, { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: center } }] }
}

const boxesRings = (boxes: LonLatBoxes | null): Ring[] => (boxes ?? []).map(([w, s, e, n]) => [[w, n], [e, n], [e, s], [w, s]])

const mercatorY = (lat: number) => {
    const r = Math.max(-85, Math.min(85, lat)) * Math.PI / 180
    return Math.log(Math.tan(Math.PI / 4 + r / 2))
}

/** Size of the box's aspect ratio (in Mercator) */
const sizeOf = (bounds: [number, number, number, number] | null): { width: number, height: number } => {
    if (!bounds) { return { width: LONG_SIDE, height: LONG_SIDE } }
    const [w, s, e, n] = bounds
    const ratio = ((e - w) * Math.PI / 180) / Math.max(1e-9, mercatorY(n) - mercatorY(s))
    return ratio >= 1
        ? { width: LONG_SIDE, height: Math.round(Math.max(SHORT_SIDE_MIN, LONG_SIDE / ratio)) }
        : { width: Math.round(Math.max(SHORT_SIDE_MIN, LONG_SIDE * ratio)), height: LONG_SIDE }
}

/** Whether the box is entirely inside the area the main map shows (longitudes shifted by +-360 are checked too) */
const boxesContained = (boxes: LonLatBoxes, bounds: maplibregl.LngLatBounds) => {
    const [w, s, e, n] = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()]
    return boxes.every(([bw, bs, be, bn]) => bs >= s && bn <= n && [-360, 0, 360].some(d => bw + d >= w && be + d <= e))
}

/** Whether the point is inside the polygon (screen coordinates) */
const inside = (p: [number, number], ring: [number, number][]) => {
    let hit = false
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i]!
        const [xj, yj] = ring[j]!
        if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) { hit = !hit }
    }
    return hit
}

/** Minimap at the bottom left of the main map. Reports the width it takes through onSpaceChange */
export const MapMinimap = ({ map, style, transformRequest, minzoom = 0, bbox, color, onSpaceChange }: Props) => {
    const { data_sample: L } = useMainLocale()
    // Screen reader name of the map ("Map"). Passed when created, and replaced by the effect below when the language changes
    const uiStrings = useLocale().maplibre
    const [collapsed, setCollapsed] = useState(() => readStorage(COLLAPSED_KEY) === "1")
    const toggle = (v: boolean) => {
        setCollapsed(v)
        writeStorage(COLLAPSED_KEY, v ? "1" : "0")
    }
    const bounds = useMemo(() => FitBoundsOf(bbox), [bbox])
    const size = sizeOf(bounds)
    // Add the listener that remembers whether a fly / ease is in progress before the move and moveend listeners below
    useEffect(() => { if (map) { TrackEasing(map) } }, [map])

    // Width of the main map (not shown when narrow), and whether the box is small (fits in the main map at MAX_ZOOM)
    const [wide, setWide] = useState(true)
    const [small, setSmall] = useState(false)
    useEffect(() => {
        if (!map) { return }
        const el = map.getContainer()
        const update = () => {
            setWide(el.clientWidth >= MINIMAP_MIN_MAP_WIDTH)
            const camera = bounds ? map.cameraForBounds([[bounds[0], bounds[1]], [bounds[2], bounds[3]]]) : undefined
            setSmall(!!camera && (camera.zoom ?? 0) >= MAX_ZOOM)
        }
        const observer = new ResizeObserver(update)
        observer.observe(el)
        update()
        return () => observer.disconnect()
    }, [map, bounds])
    // Whether the box is entirely visible in the main map (rechecked on every move; while visible it is only hidden, and the map is not destroyed).
    // Not rechecked during a fly / ease (it zooms out midway and would vanish). Rechecked at moveend when it ends
    const [contained, setContained] = useState(false)
    useEffect(() => {
        if (!map || !bbox?.length) { return }
        const easing = TrackEasing(map)
        const update = () => {
            if (!easing.easing) { setContained(boxesContained(bbox, map.getBounds())) }
        }
        update()
        map.on("move", update)
        map.on("moveend", update)
        return () => {
            map.off("move", update)
            map.off("moveend", update)
        }
    }, [map, bbox])

    // The frame does not fit even when zoomed out to minzoom (e.g. the main map is zoomed far out over a photo basemap). It would not help, so it is hidden
    const [overflow, setOverflow] = useState(false)

    const available = !!map && wide && !!bbox?.length && !small
    const shown = available && !collapsed
    const hidden = contained || overflow
    // When hidden because the frame does not fit, only the fit button is shown (not needed when the box is visible in the main map)
    const fitOnly = !collapsed && overflow && !contained
    const space = !available || (!collapsed && contained) ? 0 : collapsed || fitOnly ? COLLAPSED_SPACE : size.width + SPACE_MARGIN
    useEffect(() => { onSpaceChange(space) }, [onSpaceChange, space])
    useEffect(() => () => onSpaceChange(0), [onSpaceChange])
    const containerRef = useRef<HTMLDivElement>(null)
    const miniRef = useRef<maplibregl.Map | null>(null)
    const boxRef = useRef({ bbox, bounds, color })
    useEffect(() => { boxRef.current = { bbox, bounds, color } }, [bbox, bounds, color])

    // Add the frame and box sources and layers to the style (when the basemap changes the whole style is replaced; contents are put in with the current values)
    const withOverlay = (base: StyleSpecification): StyleSpecification => {
        const frame = map ? polygon([frameOf(map)]) : polygon([])
        const { bbox: b, color: c } = boxRef.current
        return {
            ...base,
            sources: {
                ...base.sources,
                [FRAME_SOURCE]: { type: "geojson", data: frame },
                [BOX_SOURCE]: { type: "geojson", data: polygon(boxesRings(b)) },
            },
            layers: [
                ...base.layers,
                { id: `${BOX_SOURCE}_fill`, type: "fill", source: BOX_SOURCE, paint: { "fill-color": c, "fill-opacity": 0.2 } },
                { id: `${BOX_SOURCE}_line`, type: "line", source: BOX_SOURCE, paint: { "line-color": c, "line-width": 1.5 } },
                { id: `${FRAME_SOURCE}_casing`, type: "line", source: FRAME_SOURCE, filter: ["==", ["geometry-type"], "Polygon"], paint: { "line-color": "#000", "line-width": 3 } },
                { id: `${FRAME_SOURCE}_line`, type: "line", source: FRAME_SOURCE, filter: ["==", ["geometry-type"], "Polygon"], paint: { "line-color": "#fff", "line-width": 1.5 } },
                {
                    id: `${FRAME_SOURCE}_point`, type: "circle", source: FRAME_SOURCE, filter: ["==", ["geometry-type"], "Point"],
                    paint: { "circle-radius": 4, "circle-color": "#fff", "circle-stroke-color": "#000", "circle-stroke-width": 1.5 },
                },
            ],
        }
    }
    const withOverlayRef = useRef(withOverlay)
    useEffect(() => { withOverlayRef.current = withOverlay })

    // Fit to the box. When the frame leaves the box's screen, zoom out until both the box and the frame fit (down to minzoom; if they do not both fit the frame goes to the center, and if the frame itself does not fit it is hidden)
    const sync = useRef(() => { })
    useEffect(() => {
        sync.current = () => {
            const mini = miniRef.current
            const { bounds: b } = boxRef.current
            if (!map || !mini || !b) { return }
            const frame = frameOf(map)
            const fit = (lngs: number[], lats: number[]) => {
                const camera = mini.cameraForBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], { padding: PADDING, maxZoom: MAX_ZOOM })
                return camera ? { center: camera.center, zoom: Math.max(minzoom, camera.zoom ?? minzoom) } : null
            }
            const base = fit([b[0], b[2]], [b[1], b[3]])
            if (!base) { return }
            const { clientWidth: w, clientHeight: h } = mini.getContainer()
            // A large box may overflow (it is enough to see where the frame is)
            const fits = () => frame.every(ll => {
                const p = mini.project(ll)
                return p.x >= -1 && p.y >= -1 && p.x <= w + 1 && p.y <= h + 1
            })
            mini.jumpTo(base)
            if (!fits()) {
                const both = fit([...frame.map(p => p[0]), b[0], b[2]], [...frame.map(p => p[1]), b[1], b[3]])
                if (both) { mini.jumpTo(both) }
                // When it stops at minzoom and both cannot fit, the frame takes priority and goes to the center (the box may overflow)
                if (!fits()) { mini.jumpTo({ center: map.getCenter() }) }
            }
            // During a fly / ease the hiding is not changed (same as contained above)
            if (!TrackEasing(map).easing) { setOverflow(!fits()) }
            ;(mini.getSource(FRAME_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(frameData(frame, mini))
        }
    })

    // Create and destroy the minimap
    useEffect(() => {
        if (!shown || !containerRef.current || !map) { return }
        const mini = new maplibregl.Map({
            container: containerRef.current,
            style: withOverlayRef.current(style),
            interactive: false,
            attributionControl: false,
            center: map.getCenter(),
            zoom: minzoom,
            transformRequest,
            localIdeographFontFamily: false,
            locale: uiStrings,
        })
        miniRef.current = mini
        const onMove = () => sync.current()
        map.on("move", onMove)
        map.on("moveend", onMove)
        mini.on("load", onMove)
        onMove()
        return () => {
            map.off("move", onMove)
            map.off("moveend", onMove)
            miniRef.current = null
            mini.remove()
        }
        // Changes of style and transformRequest are applied by the effects below (the map is not recreated)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shown, map])

    useEffect(() => { miniRef.current?.getCanvas().setAttribute("aria-label", uiStrings["Map.Title"]) }, [uiStrings])

    useEffect(() => {
        miniRef.current?.setStyle(withOverlayRef.current(style), { diff: true })
    }, [style])
    useEffect(() => {
        if (transformRequest) { miniRef.current?.setTransformRequest(transformRequest) }
    }, [transformRequest])
    // When the box changes, redraw, and resize and refit
    useEffect(() => {
        const mini = miniRef.current
        if (!mini) { return }
        if (mini.getLayer(`${BOX_SOURCE}_fill`)) {
            mini.setPaintProperty(`${BOX_SOURCE}_fill`, "fill-color", color)
            mini.setPaintProperty(`${BOX_SOURCE}_line`, "line-color", color)
        }
        ;(mini.getSource(BOX_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData(polygon(boxesRings(bbox)))
        mini.resize()
        sync.current()
    }, [bbox, color, size.width, size.height])

    // Click slides there (easeTo; zoom unchanged; fly would zoom out midway) and dragging the frame moves the main map (the minimap has no interaction, so pointer events on the element are used)
    const drag = useRef<{ start: [number, number], last: [number, number], onFrame: boolean, moved: boolean } | null>(null)
    const pointOf = (e: React.PointerEvent): [number, number] => {
        const r = e.currentTarget.getBoundingClientRect()
        return [e.clientX - r.left, e.clientY - r.top]
    }
    const onPointerDown = (e: React.PointerEvent) => {
        const mini = miniRef.current
        if (!mini || !map || e.button !== 0) { return }
        const p = pointOf(e)
        const ring = frameOf(map).map(ll => {
            const q = mini.project(ll)
            return [q.x, q.y] as [number, number]
        })
        drag.current = { start: p, last: p, onFrame: inside(p, ring), moved: false }
        e.currentTarget.setPointerCapture(e.pointerId)
    }
    const onPointerMove = (e: React.PointerEvent) => {
        const d = drag.current
        const mini = miniRef.current
        if (!d || !mini || !map) { return }
        const p = pointOf(e)
        if (!d.moved && Math.hypot(p[0] - d.start[0], p[1] - d.start[1]) < CLICK_SLOP) { return }
        d.moved = true
        if (!d.onFrame) { return }
        // 1px of the minimap is 2^(zoom difference) px of the main map
        const scale = 2 ** (map.getZoom() - mini.getZoom())
        map.panBy([(p[0] - d.last[0]) * scale, (p[1] - d.last[1]) * scale], { duration: 0 })
        d.last = p
    }
    const onPointerUp = (e: React.PointerEvent) => {
        const d = drag.current
        drag.current = null
        const mini = miniRef.current
        if (!d || !mini || !map || d.moved) { return }
        map.easeTo({ center: mini.unproject(pointOf(e)) })
    }

    const fitButton = (style: React.CSSProperties) => (
        <Tooltip title={L.minimap_fit} placement="right">
            <IconButton
                size="small"
                aria-label={L.minimap_fit}
                onClick={() => FitMapTo(map, bbox, PREVIEW_FIT)}
                style={style}
                sx={{ bgcolor: "background.paper", boxShadow: 1, opacity: 0.85, "&:hover": { bgcolor: "background.paper", opacity: 1 } }}
            >
                <Icon.ZoomTo fontSize="small" />
            </IconButton>
        </Tooltip>
    )

    if (!available) { return null }
    if (collapsed) {
        return (
            <Tooltip title={L.minimap_show} placement="right">
                <IconButton
                    size="small"
                    aria-label={L.minimap_show}
                    onClick={() => toggle(false)}
                    style={styles.collapsed}
                    sx={{ bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                >
                    <Icon.Map fontSize="small" />
                </IconButton>
            </Tooltip>
        )
    }
    return (
        <>
            <Box style={{ ...styles.root, width: `${size.width}px`, height: `${size.height}px`, ...(hidden ? { visibility: "hidden" } : {}) }} sx={{ bgcolor: "background.default" }}>
                <div
                    ref={containerRef}
                    style={styles.canvas}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={() => { drag.current = null }}
                />
                <Tooltip title={L.minimap_hide} placement="right">
                    <IconButton
                        size="small"
                        aria-label={L.minimap_hide}
                        onClick={() => toggle(true)}
                        style={styles.toggle}
                        sx={{ bgcolor: "background.paper", opacity: 0.85, "&:hover": { bgcolor: "background.paper", opacity: 1 } }}
                    >
                        <Icon.CollapseMinimap sx={{ fontSize: 14 }} />
                    </IconButton>
                </Tooltip>
                {!hidden && fitButton(styles.fit)}
            </Box>
            {fitOnly && fitButton(styles.collapsed)}
        </>
    )
}
