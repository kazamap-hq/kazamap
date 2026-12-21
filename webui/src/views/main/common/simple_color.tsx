import { useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, Slider, Tooltip, Typography } from "@mui/material"
import { useState } from "react"
import { colorString, rgbaOf } from "../style_editor/color_value"
import { useRafCallback } from "../style_editor/state"
import type { GeomKind } from "../layer/default_layers"

// Line and fill colors of the simple map (the map of the table view, for unsaved tables and query results).
// Used only on this screen (not remembered). "Save as layer" saves with an initial style made from these colors (initialStyle: color = fill, stroke = line, fillOpacity and circleOpacity = fill opacity).
// The highlight color for selection and hover is shifted from the fill color (the line color for line-only types; shiftedHighlight in color_value.ts)

/** Colors of line (lines, polygon outline, around a point) and fill (polygon fill, inside a point), and the fill opacity (0 to 1) */
export interface SimpleColors {
    line: string
    fill: string
    fillOpacity: number
}

const styles = {
    root: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0 0.5rem",
        height: "26px",
        borderRadius: "4px",
        whiteSpace: "nowrap",
    },
    item: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        cursor: "pointer",
    },
    swatch: {
        width: "18px",
        height: "18px",
        padding: 0,
        border: "none",
        background: "none",
        cursor: "pointer",
    },
    // Fill color for types with no fill (line only): shown as gray diagonal lines on white to say it cannot be chosen (about the size of an input color swatch)
    none: {
        width: "14px",
        height: "14px",
        margin: "2px",
        boxSizing: "border-box",
        border: "1px solid #9e9e9e",
        background: "repeating-linear-gradient(45deg, #ffffff 0 2px, #bdbdbd 2px 3px)",
    },
} satisfies StyleSet

/** input type="color" accepts only #rrggbb, so theme colors (rgb() etc.) are converted */
const hexOf = (color: string) => {
    const c = rgbaOf(color)
    return c ? colorString(c, 1) : "#000000"
}

const ColorItem = ({ label, hint, value, opacity = 1, onChange }: { label: string, hint: string, value: string, opacity?: number, onChange: (color: string) => void }) => {
    // While the picker is moving, redraw the map at most once per frame
    const raf = useRafCallback(onChange)
    return (
        <Tooltip title={hint}>
            <Box component="label" style={styles.item}>
                <Typography variant="caption">{label}</Typography>
                <input type="color" aria-label={hint} value={hexOf(value)} onChange={e => raf.call(e.target.value)} onBlur={raf.flush} style={{ ...styles.swatch, opacity: Math.max(0.15, opacity) }} />
            </Box>
        </Tooltip>
    )
}

/** Fill opacity. While dragging it shows the local value, and the map is redrawn at most once per frame */
const OpacitySlider = ({ hint, value, onChange }: { hint: string, value: number, onChange: (opacity: number) => void }) => {
    const raf = useRafCallback(onChange)
    const [drag, setDrag] = useState<number | null>(null)
    return (
        <Tooltip title={hint}>
            <Slider
                size="small"
                min={0}
                max={1}
                step={0.05}
                value={drag ?? value}
                aria-label={hint}
                // Do not save the rounding error of step addition (0.7500000000000001)
                onChange={(_e, v) => { const rounded = Math.round(v * 100) / 100; setDrag(rounded); raf.call(rounded) }}
                onChangeCommitted={() => { raf.flush(); setDrag(null) }}
                sx={{ width: 56, mx: 0.5 }}
            />
        </Tooltip>
    )
}

/** Fill for types without a fill: only a hatched sample (cannot be chosen) */
const NoneItem = ({ label, hint }: { label: string, hint: string }) => (
    <Tooltip title={hint}>
        <Box style={styles.item} sx={{ cursor: "default", color: "text.disabled" }} aria-disabled>
            <Typography variant="caption">{label}</Typography>
            <Box style={styles.none} />
        </Box>
    </Tooltip>
)

/** Wide toolbar control ("Line [swatch] Fill [swatch]"). For points, line = outline and fill = inside. For line-only types the fill is hatched and cannot be chosen. name is the heading when two are shown side by side */
export const SimpleColorControl = ({ kind, value, onChange, name }: { kind: GeomKind, value: SimpleColors, onChange: (value: SimpleColors) => void, name?: string }) => {
    const { map: { simple_color: L } } = useTableLocale()
    return (
        <Box style={styles.root} sx={{ bgcolor: "background.paper", color: "text.primary" }}>
            {name && <Typography variant="caption" sx={{ color: "text.secondary" }}>{name}</Typography>}
            <ColorItem label={L.line} hint={L.line_hint} value={value.line} onChange={line => onChange({ ...value, line })} />
            {kind === "line"
                ? <NoneItem label={L.fill} hint={L.fill_none} />
                : (
                    <>
                        <ColorItem label={L.fill} hint={L.fill_hint} value={value.fill} opacity={value.fillOpacity} onChange={fill => onChange({ ...value, fill })} />
                        <OpacitySlider hint={L.fill_opacity_hint} value={value.fillOpacity} onChange={fillOpacity => onChange({ ...value, fillOpacity })} />
                    </>
                )}
        </Box>
    )
}
