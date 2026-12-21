import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, Stack, TextField, Typography } from "@mui/material"
import type { MapColors } from "kazamap-shared/types/map"
import type * as maplibregl from "maplibre-gl"
import type { UserLayer } from "../main/map/utils"

// Color fields of the basemap dialog, and the sample shapes drawn on the preview map.
// An empty field falls back to the default for the basemap's tone (shown as the placeholder).
// The sample shows colors by outline instead of fixed fill colors: active = fill + thick outline, selected = line only, point = circle-stroke.

const styles = {
    swatch: {
        width: "22px",
        height: "22px",
        padding: 0,
        border: "none",
        background: "none",
        cursor: "pointer",
        flexShrink: 0,
    },
    // Invisible color input over the palette color swatch (clicking the swatch picks that color)
    paletteSwatch: {
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        opacity: 0,
        cursor: "pointer",
    },
} satisfies StyleSet

const HEX = /^#[0-9A-Fa-f]{6}$/

/** Color field inputs (a field left empty is not written) */
export type ColorsForm = {
    active: string
    palette: string
    halo: string
    fill_opacity: string
}

export type ColorsErrors = Partial<Record<keyof ColorsForm, string>>

/** Palette input -> array of colors (separated by whitespace, "," or the full-width comma) */
export const PaletteOf = (text: string) => text.split(/[\s,、]+/).filter(Boolean)

/** One color field (swatch on the left opens the color picker; when empty, the default color is shown in the swatch) */
const ColorField = ({ label, value, fallback, error, onChange }: { label: string, value: string, fallback: string, error?: string, onChange: (v: string) => void }) => {
    const shown = HEX.test(value) ? value : fallback
    return (
        <TextField size="small" fullWidth label={label} value={value} placeholder={fallback} onChange={e => onChange(e.target.value)}
            error={!!error} helperText={error}
            slotProps={{ input: { startAdornment: <input type="color" style={styles.swatch} value={shown} onChange={e => onChange(e.target.value.toUpperCase())} /> } }} />
    )
}

type FieldsProps = {
    form: ColorsForm
    /** Default for the tone (placeholder and swatch of an empty field) */
    defaults: MapColors
    errors: ColorsErrors
    onChange: (patch: Partial<ColorsForm>) => void
}

/** Color fields, inside the "Details" section of the dialog */
export const BasemapColorsFields = ({ form, defaults, errors, onChange }: FieldsProps) => {
    const { map: { dialog: L } } = useSetupLocale()
    const palette = PaletteOf(form.palette)
    const shownPalette = palette.length ? palette : defaults.palette
    // Replace the i-th palette color (an empty field first gets the default palette written out)
    const changePaletteAt = (i: number, color: string) => onChange({ palette: shownPalette.map((c, j) => j === i ? color : c).join(", ") })
    return (
        <Stack spacing={1.5}>
            <Typography variant="caption" color="text.secondary">{L.colors}</Typography>
            <Stack direction="row" spacing={1}>
                <ColorField label={L.color_active} value={form.active} fallback={defaults.active} error={errors.active} onChange={active => onChange({ active })} />
                <ColorField label={L.color_halo} value={form.halo} fallback={defaults.halo} error={errors.halo} onChange={halo => onChange({ halo })} />
            </Stack>
            <TextField size="small" label={L.color_palette} value={form.palette} placeholder={defaults.palette.join(", ")}
                onChange={e => onChange({ palette: e.target.value })} error={!!errors.palette} helperText={errors.palette ?? L.color_palette_hint}
                slotProps={{ input: { startAdornment: (
                    <Box sx={{ display: "flex", gap: "2px", mr: 1, flexShrink: 0 }}>
                        {shownPalette.map((c, i) => (
                            <Box key={i} sx={{ position: "relative", width: 10, height: 18, borderRadius: "2px", background: HEX.test(c) ? c : "transparent", border: "1px solid rgba(0,0,0,0.2)" }}>
                                <input type="color" style={styles.paletteSwatch} value={HEX.test(c) ? c : "#000000"} onChange={e => changePaletteAt(i, e.target.value.toUpperCase())} />
                            </Box>
                        ))}
                    </Box>
                ) } }} />
            <TextField size="small" label={L.fill_opacity} value={form.fill_opacity} placeholder={String(defaults.fill_opacity)}
                onChange={e => onChange({ fill_opacity: e.target.value })} error={!!errors.fill_opacity} helperText={errors.fill_opacity}
                slotProps={{ inputLabel: { shrink: true } }} />
        </Stack>
    )
}

const SAMPLE_ID = "basemap_colors_sample"

/** Screen point of the map (px from the center) -> lng/lat */
const lngLatAt = (map: maplibregl.Map, dx: number, dy: number): [number, number] => {
    const c = map.project(map.getCenter())
    const p = map.unproject([c.x + dx, c.y + dy])
    return [p.lng, p.lat]
}

/** Square of the given size in px, offset from the center by (dx, dy) */
const square = (map: maplibregl.Map, dx: number, dy: number, size: number) => {
    const h = size / 2
    const ring = [[-h, -h], [h, -h], [h, h], [-h, h], [-h, -h]].map(([x, y]) => lngLatAt(map, dx + x, dy + y))
    return { type: "Polygon" as const, coordinates: [ring] }
}

/**
 * Sample shapes placed around the current view center (offsets in px). The caller re-places them when the view moves.
 * Left: a square for "what you see now". Right: squares (outline only) and points for "selected", one per palette color.
 */
export const SampleLayer = (map: maplibregl.Map, colors: MapColors): UserLayer => {
    const step = 28
    const left = -40
    const features = [
        { type: "Feature" as const, properties: { state: "active", color: colors.active }, geometry: square(map, -130, 0, 70) },
        ...colors.palette.flatMap((color, i) => [
            { type: "Feature" as const, properties: { state: "selected", color }, geometry: square(map, left + i * step, -18, 20) },
            { type: "Feature" as const, properties: { state: "selected", color }, geometry: { type: "Point" as const, coordinates: lngLatAt(map, left + i * step, 22) } },
        ]),
    ]
    const polygon = ["==", ["geometry-type"], "Polygon"]
    const isActive = ["==", ["get", "state"], "active"]
    return {
        id: SAMPLE_ID,
        source: { type: "geojson", data: { type: "FeatureCollection", features } },
        layers: [
            { id: "fill", type: "fill", filter: ["all", polygon, isActive], paint: { "fill-color": colors.active, "fill-opacity": colors.fill_opacity } },
            // Halo (2px wider underneath), then the line on top
            { id: "halo", type: "line", filter: polygon, paint: { "line-color": colors.halo, "line-width": ["case", isActive, 5, 4] } },
            { id: "line", type: "line", filter: polygon, paint: { "line-color": ["get", "color"], "line-width": ["case", isActive, 3, 2] } },
            { id: "point", type: "circle", filter: ["==", ["geometry-type"], "Point"],
                paint: { "circle-radius": 5, "circle-color": ["get", "color"], "circle-stroke-color": colors.halo, "circle-stroke-width": 2 } },
        ],
    } as UserLayer
}
