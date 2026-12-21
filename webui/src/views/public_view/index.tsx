import UseApiManager from "@_manager/api"
import { useShareLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, CircularProgress, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { isAxiosError } from "axios"
import { ApplyOpacity } from "kazamap-shared/style"
import { ArrangeMapLayers, IsLayerDrawable } from "kazamap-shared/style/export"
import type { Layer } from "kazamap-shared/types/layers"
import type { PublicLayer, PublicView as PublicViewDoc } from "kazamap-shared/types/public_link"
import type * as maplibregl from "maplibre-gl"
import { useCallback, useMemo, useState } from "react"
import { MapLegend } from "../main/map/legend"
import {
    type UserLayer, AttributionOf, fromZoom, geomKind, kazamapTileUrl, layerStyleOf, overviewUserLayers, savedLayerSpecs, savedStyleMinzoom, useMapColors,
} from "../main/map/utils"
import { MapView } from "../main/map"
import { FitMapTo, PREVIEW_FIT } from "../main/map/utils"
import { openMapLayerId, withMapStyle, type OpenMapItem } from "../main/map/open_map"
import { ServedFonts } from "kazamap-shared/types/map"

// Public link screen (/p/<token>). View only, without sign-in: a map (or a single layer).
// Shown before the gateway (views/app.tsx). Draws only from what the api's GET /public/:token returns (PublicView): items, styles, tile URLs,
// basemap and font settings come from the response. Endpoints that need sign-in (GET /layers, /tables, /system/map) are never called.
// Drawing uses the same functions as the main map (ArrangeMapLayers, savedLayerSpecs and so on; useOpenMapUserLayers minus the attribution
// loading that needs sign-in).
// SECURITY (public link): no edit, save, share or feature popup (attributes). When changing: show only what the response contains, and
// keep calls to sign-in endpoints out of this screen.

export const PUBLIC_PATH = "/p/"

/** token if the current URL is a public link (the api validates its form; here only the first / segment is taken) */
export const PublicTokenOf = (pathname: string): string | null => {
    if (!pathname.startsWith(PUBLIC_PATH)) { return null }
    const token = pathname.slice(PUBLIC_PATH.length).split("/")[0]
    return token || null
}

const styles = {
    root: { display: "flex", flexDirection: "column", height: "100dvh", minWidth: 0 },
    // Name header at the top (not over the map, so the map uses the full remaining height)
    bar: { display: "flex", alignItems: "center", gap: "0.75rem", padding: "0.375rem 1rem", flexShrink: 0 },
    canvas: { flex: 1, minHeight: 0, position: "relative" },
    center: { display: "flex", alignItems: "center", justifyContent: "center", height: "100dvh", padding: "1rem", textAlign: "center" },
} satisfies StyleSet

/** Turns a response layer (only the fields needed to draw) into the Layer shape the drawing functions use (missing fields get empty values) */
const asLayer = (p: PublicLayer): Layer => ({
    ...p,
    source: { kind: "query", sql: null, geom_column: p.geom_column, table_uid: null, search_path: null },
    origin: null,
    table: null,
    tags: [],
    visibility: null,
    cover: null,
    auto_seed: null,
    auto_pmtiles: null,
    simplify: { setting: null, effective: null },
    rebuild_failed_at: null,
    role_reselect_required: false,
    tile_columns: null,
    access: "view",
    owner_name: null,
    created_user_uid: null,
    created_at: p.updated_at,
})

const PublicMap = ({ doc }: { doc: PublicViewDoc }) => {
    const L = useShareLocale()
    const colors = useMapColors()
    const fonts = useMemo(() => ServedFonts(doc.settings), [doc.settings])
    const layers = useMemo(() => new Map(doc.layers.map(l => [l.uid, asLayer(l)])), [doc.layers])
    const items = useMemo<OpenMapItem[]>(
        () => doc.items.map(i => ({ kind: "layer", uid: i.layer_uid, visible: i.visible, opacity: i.opacity, ...(i.style ? { style: i.style } : {}) })),
        [doc.items],
    )
    // Items (top is front) -> draw order. Built like the main map (useOpenMapUserLayers)
    const placed = useMemo(
        () => ArrangeMapLayers(items, i => { const l = layers.get(i.uid); return l && withMapStyle(l, i, fonts) }, IsLayerDrawable).placed,
        [items, layers, fonts],
    )
    const userLayers = useMemo<UserLayer[]>(() => placed.flatMap(({ layer, opacity }): UserLayer[] => {
        const overview = overviewUserLayers(openMapLayerId(layer.uid), layer.overview?.levels, layer.color ?? colors.table, opacity, savedStyleMinzoom(layer, colors.table))
        const specs = ApplyOpacity(savedLayerSpecs(layer, colors.table, null), opacity)
        return [...overview?.layers ?? [], {
            id: openMapLayerId(layer.uid),
            source: { type: "vector", tiles: [kazamapTileUrl(layer.tile_url)] },
            layers: overview ? fromZoom(specs, overview.minzoom) : specs,
            ...AttributionOf(undefined),
        } satisfies UserLayer]
    }), [placed, colors.table])
    // Legend (top is front)
    const legends = useMemo(() => placed.toReversed().map(({ layer }) => ({
        name: layer.name, style: layerStyleOf(layer, colors.table), geomKind: layer.geom_type ? geomKind(layer.geom_type) : undefined,
    })), [placed, colors.table])

    // The basemap starts from the id saved with the map, and viewers can switch it (on this screen only, never saved). For a layer link it is null = screen default
    const [basemap, setBasemap] = useState<string | null>(doc.basemap)
    // Go to the saved view if any. A layer link fits the extent taken when the link was created. With neither, MapView's initial view
    // (default_view of the basemap settings) stays.
    const { view, extent } = doc
    const onMapChange = useCallback((map: maplibregl.Map | null) => {
        if (!map) { return }
        if (view) { map.jumpTo(view) } else { FitMapTo(map, extent, { ...PREVIEW_FIT, duration: 0 }) }
    }, [view, extent])

    return (
        <Box sx={styles.root}>
            <Box sx={styles.bar}>
                <Typography variant="subtitle1" noWrap sx={{ fontWeight: 600 }}>{doc.name}</Typography>
            </Box>
            <Box sx={styles.canvas}>
                <MapView purpose="view" settings={doc.settings} userLayers={userLayers} basemap={basemap} onBasemapChange={setBasemap} onMapChange={onMapChange}>
                    <MapLegend layers={legends} kind="main" all />
                </MapView>
                {!userLayers.length && (
                    <Typography variant="body2" color="text.secondary" sx={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)" }}>
                        {L.public_view.no_layers}
                    </Typography>
                )}
            </Box>
        </Box>
    )
}

export const PublicLinkView = ({ token }: { token: string }) => {
    const L = useShareLocale()
    const { GetFirst } = UseApiManager()
    const query = useQuery({
        queryKey: ["public_view", token],
        // SECURITY (public link): every 404 (turned off, regenerated, deleted, not allowed) shows the same screen; the reason is not revealed
        queryFn: () => GetFirst<PublicViewDoc>(`public/${encodeURIComponent(token)}`).then(r => r ?? null).catch(e => {
            if (isAxiosError(e) && e.response?.status === 404) { return null }
            throw e
        }),
        retry: false,
        staleTime: Infinity,
        gcTime: 0,
    })
    if (query.isLoading) { return <Box sx={styles.center}><CircularProgress size={28} aria-label={L.public_view.loading} /></Box> }
    if (query.isError) { return <Box sx={styles.center}><Typography color="text.secondary">{L.public_view.failed}</Typography></Box> }
    if (!query.data) { return <Box sx={styles.center}><Typography color="text.secondary">{L.public_view.not_found}</Typography></Box> }
    return <PublicMap doc={query.data} />
}
