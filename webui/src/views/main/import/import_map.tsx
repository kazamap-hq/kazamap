import UseApiManager from "@_manager/api"
import { MapClickGeometry } from "@_manager/map_click"
import { useImportLocale, useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, IconButton, LinearProgress, Tooltip, Typography, useTheme } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import { BoxesOfPoints, UnionBoxes } from "kazamap-shared/helpers/lonlat_box"
import type { TableRowDetail } from "kazamap-shared/types/tables"
import * as maplibregl from "maplibre-gl"
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { MapView } from "../map"
import { BoxesRing, FitMapTo, type UserLayer, highlightLayers, initialStyle, toUserLayerSpecs, userLayerId, userSourceId } from "../map/utils"
import { OverlayControl } from "../overlay"
import { type OverlayHit, queryOverlayFeatures, useOverlayLayers, useOverlayState } from "../overlay_state"
import { bboxOf } from "../query/state"
import type { GhostFeatures, ImportPreview, PreviewFeatures } from "./preview"
import { useFormatCell } from "../common/format_cell"

// Import map: the data to import (converted to 4326 in the browser's DuckDB) with existing data overlaid (overlay.tsx).
// Clicking a feature shows its attributes (for the data to import, the row that was read; for an existing table, GET /tables/:uid/rows/:pk)

const PREVIEW_LAYER = "import_preview"
/** Points of other SRID candidates (drawn in gray under the data to import) */
const GHOST_LAYER = "import_srid_ghosts"
/** Extents of other SRID candidates (the bounding box of the points of each candidate; a gray dashed line) */
const GHOST_OUTLINE_LAYER = "import_srid_ghost_outlines"
/** Other files (those that have been shown; drawn in gray at the very bottom) */
const OTHERS_LAYER = "import_others"
const POPUP_MAX_HEIGHT = 300

const styles = {
        // Under the overlay (top: 192px of overlay.tsx)
    fit: {
        position: "absolute",
        top: "232px",
        insetInlineEnd: "10px",
        zIndex: 2,
    },
    root: {
        position: "relative",
        width: "100%",
        height: "100%",
        minHeight: 0,
    },
    progress: {
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        zIndex: 3,
    },
    popup: {
        width: "300px",
        display: "flex",
        flexDirection: "column",
        fontSize: "0.8125rem",
    },
    popupHeader: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.25rem",
        padding: "0.25rem 0.25rem 0.25rem 0.75rem",
    },
    popupBody: {
        overflow: "auto",
        padding: "0.25rem 0.75rem 0.5rem",
    },
    popupRow: {
        display: "grid",
        gridTemplateColumns: "minmax(80px, 38%) 1fr",
        gap: "0.5rem",
        padding: "1px 0",
    },
    popupValue: {
        overflowWrap: "anywhere",
        whiteSpace: "pre-wrap",
    },
} satisfies StyleSet

type Values = [string, unknown][]

/** Bounding box of the points of each candidate (drawn as a dashed frame; it takes the shorter longitude arc, so across the antimeridian it stays one frame beyond 180). A candidate with a single point gets no frame (only the point) */
const ghostOutlines = (ghosts: GhostFeatures): GeoJSON.FeatureCollection => {
    const points = _.groupBy(ghosts.features, f => f.properties.candidate)
    return {
        type: "FeatureCollection",
        features: Object.entries(points).flatMap(([candidate, fs]) => {
            const ring = BoxesRing(BoxesOfPoints(fs.map(f => f.geometry.coordinates as [number, number])))
            return ring && (ring[0][0] !== ring[2][0] || ring[0][1] !== ring[2][1])
                ? [{ type: "Feature" as const, properties: { candidate }, geometry: { type: "LineString" as const, coordinates: ring } }]
                : []
        }),
    }
}

const Attributes = ({ values }: { values: Values }) => {
    const formatValue = useFormatCell()
    const { map: { overlay: L } } = useMainLocale()
    if (values.length === 0) { return <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.no_attributes}</Typography> }
    return values.map(([name, value], i) => (
        <Box key={i} style={styles.popupRow}>
            <Typography variant="caption" noWrap sx={{ color: "text.secondary" }} title={name}>{name}</Typography>
            <Typography variant="caption" style={styles.popupValue} sx={value === null || value === undefined ? { color: "text.disabled", fontStyle: "italic" } : undefined}>
                {formatValue(value)}
            </Typography>
        </Box>
    ))
}

/** Attributes of a feature of an overlaid table (looked up by key from the row). Without a key, or for a layer, the MVT attributes */
const OverlayAttributes = ({ hit }: { hit: OverlayHit }) => {
    const { GetFirst } = UseApiManager()
    const uid = hit.overlay.item.kind === "table" ? hit.overlay.item.uid : null
    const row = useQuery({
        queryKey: ["rows", uid, "pk", hit.key],
        queryFn: () => GetFirst<TableRowDetail>(`tables/${encodeURIComponent(uid!)}/rows/${encodeURIComponent(hit.key!)}`).then(r => r ?? null),
        enabled: !!uid && !!hit.key,
        staleTime: Infinity,
        retry: false,
    })
    if (!uid || !hit.key) { return <Attributes values={Object.entries(hit.properties)} /> }
    if (row.isFetching) { return <LinearProgress /> }
    return <Attributes values={row.data ? row.data.columns.map((c, i): [string, unknown] => [c, row.data!.row[i]]) : []} />
}

interface PopupState {
    lngLat: [number, number]
        /** Row number of the data to import (null for an overlaid one) */
    row: number | null
        /** Feature of the data to import when opened (closed when it is read again) */
    features: PreviewFeatures | null
    title: string
    color: string
    content: ReactNode
}

/**
  * features: features of the data to import (null means the geometry is not built). ghosts: positions under other SRID candidates (gray points). ghostOutline: also show the extent of each candidate as a gray dashed line.
  * ghostColors: candidate (SridCandidateKey) -> color. When passed, only those candidates are drawn in that color (those overlaid from the candidate chips of step 3).
  * others: features of other files (gray by default; colored with othersColor; clicking shows no attributes). notices: notes shown under the map. loading: while it is being read again.
  * fitAll: the fit button moves to an extent that contains everything shown (colored candidates and other files), not only the data to import
 */
export const ImportMap = ({ preview, features, ghosts = null, ghostOutline = false, ghostColors, others = null, othersColor, notices, loading, fitKey, fitAll = false }: {
    preview: ImportPreview | null
    features: PreviewFeatures | null
    ghosts?: GhostFeatures | null
    ghostOutline?: boolean
    ghostColors?: Record<string, string>
    others?: PreviewFeatures["fc"] | null
    othersColor?: string
    notices: ReactNode[]
    loading: boolean
    fitAll?: boolean
    /**
          * Unit for fitting the view again (the file to show, etc.). When passed, the view is fitted only when this changes (switching the SRID changes the features
          * but does not move the current view). When not passed, it is fitted every time the features change
     */
    fitKey?: string
}) => {
    const { map: { overlay: LO } } = useMainLocale()
    const L = useImportLocale()
    const theme = useTheme()
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const [overlayItems, setOverlayItems] = useOverlayState()
    const overlay = useOverlayLayers(overlayItems)
    const [openedPopup, setPopup] = useState<PopupState | null>(null)
    const [popupEl] = useState(() => document.createElement("div"))
    const popup = openedPopup?.features === features ? openedPopup : null

    const color = theme.palette.primary.main
    const selected = theme.palette.warning.main
    const ghostColor = theme.palette.text.disabled
    const otherColor = othersColor ?? ghostColor
        // Draw only the colored candidates (all in gray if there is no ghostColors)
    const shownGhosts = useMemo((): GhostFeatures | null => !ghosts || !ghostColors ? ghosts
        : { type: "FeatureCollection", features: ghosts.features.filter(f => Object.hasOwn(ghostColors, f.properties.candidate)) }, [ghosts, ghostColors])
    const ghostPaint = useMemo(() => {
        const entries = Object.entries(ghostColors ?? {})
        return entries.length ? ["match", ["get", "candidate"], ...entries.flat(), ghostColor] as unknown as string : ghostColor
    }, [ghostColors, ghostColor])
    const userLayers = useMemo<UserLayer[]>(() => [
        ...overlay.userLayers,
        ...(others && others.features.length ? [{
            id: OTHERS_LAYER,
            source: { type: "geojson" as const, data: others as GeoJSON.FeatureCollection },
                        // Thin, no outline and faint, so that they can be told apart from the data to import (points with a white outline, thick lines)
            layers: [
                { id: "fill", type: "fill" as const, filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]], paint: { "fill-color": otherColor, "fill-opacity": 0.08 } },
                { id: "outline", type: "line" as const, filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]], paint: { "line-color": otherColor, "line-width": 1, "line-opacity": 0.6 } },
                { id: "line", type: "line" as const, filter: ["in", ["geometry-type"], ["literal", ["LineString", "MultiLineString"]]], paint: { "line-color": otherColor, "line-width": 1, "line-opacity": 0.6 } },
                { id: "circle", type: "circle" as const, filter: ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]], paint: { "circle-color": otherColor, "circle-radius": 2.5, "circle-opacity": 0.6 } },
            ] satisfies UserLayer["layers"],
        }] : []),
        ...(ghostOutline && shownGhosts && shownGhosts.features.length ? [{
            id: GHOST_OUTLINE_LAYER,
            source: { type: "geojson" as const, data: ghostOutlines(shownGhosts) },
            layers: [{ id: "line", type: "line" as const, paint: { "line-color": ghostPaint, "line-width": 1.5, "line-dasharray": [3, 2] } }],
        }] : []),
        ...(shownGhosts && shownGhosts.features.length ? [{
            id: GHOST_LAYER,
            source: { type: "geojson" as const, data: shownGhosts as GeoJSON.FeatureCollection },
                        // Colored candidates are slightly bigger and outlined so that they look about as strong as the data to import
            layers: [{ id: "circle", type: "circle" as const, paint: ghostColors
                ? { "circle-color": ghostPaint, "circle-radius": 4, "circle-opacity": 0.9, "circle-stroke-color": "#ffffff", "circle-stroke-width": 1 }
                : { "circle-color": ghostColor, "circle-radius": 3, "circle-opacity": 0.7 } }],
        }] : []),
        ...(features && features.fc.features.length ? [{
            id: PREVIEW_LAYER,
            source: { type: "geojson" as const, data: features.fc as GeoJSON.FeatureCollection },
            layers: [...toUserLayerSpecs(initialStyle("any", color)), ...highlightLayers("any", undefined, { selected, hover: selected })],
        }] : []),
    ], [overlay.userLayers, others, otherColor, ghostOutline, shownGhosts, ghostColors, ghostPaint, ghostColor, features, color, selected])

        // Fit the view when it is read again (the popup belongs to a feature from before the reload, so it is not shown: popup below).
        // If fitKey is set, only on the first features after it changes
    const fitted = useRef<{ map: maplibregl.Map, key: string } | null>(null)
        // Move without animation (in this dialog's map, maplibre sometimes threw an exception and stopped in the middle of a fitBounds animation)
    const fitToData = () => {
        if (!map) { return }
        const b = fitAll
            ? UnionBoxes([features ? bboxOf(features.fc) : null, shownGhosts?.features.length ? BoxesOfPoints(shownGhosts.features.map(f => f.geometry.coordinates as [number, number])) : null, others?.features.length ? bboxOf(others) : null])
            : features ? bboxOf(features.fc) : null
        FitMapTo(map, b, { padding: 40, maxZoom: 16, duration: 0 })
    }
    useEffect(() => {
        if (!map || !features || !features.fc.features.length) { return }
        if (fitKey !== undefined && fitted.current?.map === map && fitted.current.key === fitKey) { return }
        fitToData()
        if (fitKey !== undefined) { fitted.current = { map, key: fitKey } }
                // fitToData looks only at map and features
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [map, features, fitKey])

        // Click -> attributes (the data to import first, otherwise the overlaid ones)
    useEffect(() => {
        if (!map) { return }
        const previewIds = userLayers.filter(u => u.id === PREVIEW_LAYER).flatMap(u => u.layers.map(l => userLayerId(u.id, l.id)))
        const onClick = (e: maplibregl.MapMouseEvent) => {
                        // The hit test is only the clicked point by default (My account can include the surroundings)
            const box = MapClickGeometry(e.point)
            const lngLat: [number, number] = [e.lngLat.lng, e.lngLat.lat]
            const hit = previewIds.length ? map.queryRenderedFeatures(box, { layers: previewIds.filter(id => map.getLayer(id)) })[0] : undefined
            const row = Number(hit?.properties?.row)
            if (hit && preview && Number.isInteger(row)) {
                setPopup({ lngLat, row, features, title: L.map.row.replace("{n}", String(row + 1)), color, content: <Box sx={{ minHeight: 24 }}><LinearProgress /></Box> })
                preview.row(row)
                    .then(values => setPopup(p => p && p.lngLat === lngLat ? { ...p, content: <Attributes values={values} /> } : p))
                    .catch(err => setPopup(p => p && p.lngLat === lngLat ? { ...p, content: <Typography variant="caption" sx={{ color: "error.main" }}>{String(err?.message ?? err)}</Typography> } : p))
                return
            }
            const hits = queryOverlayFeatures(map, box, overlay.resolved, userLayers)
            const first = hits[0]
            if (!first) {
                setPopup(null)
                return
            }
            setPopup({ lngLat, row: null, features, title: `${LO.feature}: ${first.overlay.label}`, color: first.overlay.item.color, content: <OverlayAttributes hit={first} /> })
        }
        map.on("click", onClick)
        return () => { map.off("click", onClick) }
    }, [map, userLayers, preview, features, overlay.resolved, color, L, LO])

        // Draw React contents into a MapLibre Popup with a portal
    const popupLngLat = popup?.lngLat
    useEffect(() => {
        if (!map || !popupLngLat) { return }
                // Keep the focus on the map when opened (so the map can be moved with keys; Tab goes inside)
        const p = new maplibregl.Popup({ closeButton: false, closeOnClick: false, focusAfterOpen: false, maxWidth: "none", offset: 8 })
            .setLngLat(popupLngLat).setDOMContent(popupEl).addTo(map)
        return () => { p.remove() }
    }, [map, popupLngLat, popupEl])

        // Highlight the selected feature of the data to import with feature-state (the feature id = the row number)
    const selectedRow = popup?.row ?? null
    useEffect(() => {
        const source = userSourceId(PREVIEW_LAYER)
        if (!map || selectedRow === null || !map.getSource(source)) { return }
        map.setFeatureState({ source, id: selectedRow }, { selected: true })
        return () => {
            if (map.getSource(source)) { map.removeFeatureState({ source, id: selectedRow }, "selected") }
        }
    }, [map, selectedRow, features])

    return (
        <Box
            style={styles.root}
            sx={{
                "& .maplibregl-popup-content": { p: 0, bgcolor: "background.paper", borderRadius: 1, overflow: "hidden", boxShadow: 4 },
                "& .maplibregl-popup-tip": { display: "none" },
                "& .maplibregl-popup": { zIndex: 3 },
            }}
        >
            <MapView purpose="import" userLayers={userLayers} onMapChange={setMap} notices={notices.map((n, i) => <Alert key={i} severity="info" sx={{ py: 0, whiteSpace: "pre-line" }}>{n}</Alert>)}>
                {loading && <LinearProgress style={styles.progress} />}
                <OverlayControl
                    items={overlayItems}
                    onChange={setOverlayItems}
                    overlays={overlay.resolved}
                    tables={overlay.tables}
                    savedLayers={overlay.savedLayers}
                    rasters={overlay.rasters}
                    onFit={f => FitMapTo(map, f, { padding: 40, maxZoom: 16 })}
                />
                {/* Switching the SRID does not move the view, so this button moves to where the data is in the chosen CRS */}
                {((features && features.fc.features.length > 0) || (fitAll && (!!shownGhosts?.features.length || !!others?.features.length))) && (
                    <Tooltip title={fitAll ? L.map.fit_all : L.map.fit} placement="left">
                        <IconButton
                            size="small"
                            onClick={() => fitToData()}
                            style={styles.fit}
                            sx={{ bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                            aria-label={fitAll ? L.map.fit_all : L.map.fit}
                        >
                            <Icon.ZoomTo fontSize="small" />
                        </IconButton>
                    </Tooltip>
                )}
            </MapView>
            {popup && createPortal(
                <Box style={{ ...styles.popup, maxHeight: POPUP_MAX_HEIGHT }} sx={{ bgcolor: "background.paper", color: "text.primary" }}>
                    <Box style={styles.popupHeader} sx={{ borderBottom: 1, borderColor: "divider", borderInlineStart: 4, borderInlineStartColor: popup.color }}>
                        <Typography variant="subtitle2" noWrap sx={{ flex: 1 }} title={popup.title}>{popup.title}</Typography>
                        <IconButton size="small" onClick={() => setPopup(null)}>
                            <Icon.Close fontSize="small" />
                        </IconButton>
                    </Box>
                    <Box style={styles.popupBody}>{popup.content}</Box>
                </Box>,
                popupEl,
            )}
        </Box>
    )
}
