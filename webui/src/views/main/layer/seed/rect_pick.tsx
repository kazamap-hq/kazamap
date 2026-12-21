import { useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Button, Paper, Typography } from "@mui/material"
import type * as maplibregl from "maplibre-gl"
import { useCallback, useEffect } from "react"
import { type FinishEvent, useMapLibreDraw } from "@kazamap/react-maplibre-draw"
import type { SeedBbox } from "./api"

// Draws the seed range as a rectangle on the right map (the same rectangle of @kazamap/draw as shape editing).
// Creates draw only while drawing; after one is drawn (or stopped, with null) it returns and disappears. The shape is not saved anywhere

/** Prefix different from shape editing (kzedit in geom_editor.ts), so layer ids do not collide even if both are created on the same map */
const DRAW_PREFIX = "kzseed"

const styles = {
    hint: {
        position: "absolute",
        top: "10px",
        // Leave 10px on the left and right (50px on the right for the top right navigation), shrink to the content width and center (does not get squashed vertically even on a narrow map)
        insetInlineStart: "10px",
        insetInlineEnd: "50px",
        marginInline: "auto",
        width: "fit-content",
        zIndex: 3,
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0.375rem 0.75rem",
    },
} satisfies StyleSet

/** Bounding rectangle of the coordinates of GeoJSON (Geometry / Feature / FeatureCollection) */
const bboxOf = (value: unknown): SeedBbox | null => {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity
    const walk = (v: unknown) => {
        if (!Array.isArray(v)) {
            if (v && typeof v === "object") {
                const o = v as { features?: unknown[], geometry?: unknown, coordinates?: unknown }
                if (o.features) { o.features.forEach(walk) } else if (o.geometry) { walk(o.geometry) } else if (o.coordinates) { walk(o.coordinates) }
            }
            return
        }
        if (typeof v[0] === "number" && typeof v[1] === "number") {
            w = Math.min(w, v[0]); e = Math.max(e, v[0]); s = Math.min(s, v[1]); n = Math.max(n, v[1])
            return
        }
        v.forEach(walk)
    }
    walk(value)
    return Number.isFinite(w) && w < e && s < n ? [w, s, e, n] : null
}

/** Passing hint and cancel changes the guide text (the rectangle of "Insert into query" on the result map; map_query_insert.tsx) */
export const SeedRectPick = ({ map, onDone, hint, cancel }: { map: maplibregl.Map | null, onDone: (bbox: SeedBbox | null) => void, hint?: string, cancel?: string }) => {
    const { layer_seed: L } = useMainLocale()
    const onFinish = useCallback((e: FinishEvent) => {
        const bbox = bboxOf(e.after)
        if (bbox) { onDone(bbox) }
    }, [onDone])
    useMapLibreDraw(map, { idPrefix: DRAW_PREFIX, mode: "rectangle", onFinish })

    // Esc stops it (Esc after placing the first corner only makes draw cancel that rectangle, so this closes too)
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { onDone(null) } }
        window.addEventListener("keydown", onKey)
        return () => window.removeEventListener("keydown", onKey)
    }, [onDone])

    return (
        <Paper elevation={3} style={styles.hint}>
            <Typography variant="body2">{hint ?? L.draw_hint}</Typography>
            <Button size="small" onClick={() => onDone(null)} sx={{ flexShrink: 0 }}>{cancel ?? L.draw_cancel}</Button>
        </Paper>
    )
}
