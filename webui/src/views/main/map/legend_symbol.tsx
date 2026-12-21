import { Box } from "@mui/material"
import type { LegendSymbol } from "kazamap-shared/style"
import { useId } from "react"
import { GeomAvatar } from "../common/geom_avatar"
import { useSwatchEdge } from "./legend_symbols"

// Legend symbols. Draws the summary from LegendSymbolOf in shared as SVG: point = filled circle with an edge, line = a segment (width, dash),
// polygon = a rectangle with an edge (fill opacity). Categories and steps fill the shape with vertical stripes. The same symbol is used in layer rows,
// map list rows and the legend on the map. Building symbols from styles and items is in legend_symbols.ts.
// A faint outer edge is drawn around the shape so that white or pale colors (a #ffffff line, the first step #ffffcc of ylgnbu) do not vanish into the background.
// The edge color is the text color on the paper, lightened (blackish in light mode, whitish in dark mode).

/** SVG of a symbol (size is the side of the square; polygons and lines are wide, points are circles) */
export const SymbolIcon = ({ symbol, size = 16 }: { symbol: LegendSymbol, size?: number }) => {
    // Drop characters that cannot be used in an SVG id (such as ":" from useId)
    const clipId = `kz-sym-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`
    const edge = useSwatchEdge()
    const { kind, colors, stroke, dashed, opacity } = symbol
    const w = size, h = size
    // Stripes (colors from the left, in order)
    const bands = (x: number, y: number, bw: number, bh: number) => colors.map((c, i) => (
        <rect key={i} x={x + i * bw / colors.length} y={y} width={bw / colors.length + (i < colors.length - 1 ? 0.3 : 0)} height={bh} fill={c} />
    ))
    if (kind === "line") {
        const sw = Math.min(Math.max(symbol.width ?? 2, 1.5), size / 4)
        const y = h / 2, x0 = 1, x1 = w - 1, step = (x1 - x0) / colors.length
        const dash = dashed ? `${sw * 1.6} ${sw}` : undefined
        return (
            <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden style={{ display: "block", flexShrink: 0 }}>
                {/* Edge: a line 1px thicker on each side is laid underneath (dashes keep the same spacing) */}
                <line x1={x0 - 0.5} y1={y} x2={x1 + 0.5} y2={y} stroke={edge} strokeWidth={sw + 2} strokeDasharray={dashed ? `${sw * 1.6 + 1} ${sw - 1}` : undefined} />
                <g opacity={opacity} strokeLinecap="butt" strokeWidth={sw} strokeDasharray={dash}>
                    {colors.map((c, i) => <line key={i} x1={x0 + i * step} y1={y} x2={x0 + (i + 1) * step} y2={y} stroke={c} />)}
                </g>
            </svg>
        )
    }
    if (kind === "point") {
        const r = size * 0.32
        return (
            <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden style={{ display: "block", flexShrink: 0 }}>
                <clipPath id={clipId}><circle cx={w / 2} cy={h / 2} r={r} /></clipPath>
                <g clipPath={`url(#${clipId})`} opacity={opacity}>{bands(w / 2 - r, h / 2 - r, r * 2, r * 2)}</g>
                {stroke && <circle cx={w / 2} cy={h / 2} r={r} fill="none" stroke={stroke} strokeWidth={1} />}
                <circle cx={w / 2} cy={h / 2} r={r + 1} fill="none" stroke={edge} strokeWidth={1} />
            </svg>
        )
    }
    // Polygon: a wide rectangle (fill opacity) with an edge
    const rh = Math.round(size * 0.7), y = (h - rh) / 2
    return (
        <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden style={{ display: "block", flexShrink: 0 }}>
            <g opacity={opacity}>{bands(1, y, w - 2, rh)}</g>
            <rect x={1.5} y={y + 0.5} width={w - 3} height={rh - 1} rx={1} fill="none" stroke={stroke ?? colors[0]} strokeWidth={1.25}
                strokeDasharray={dashed ? "3 2" : undefined} />
            <rect x={0.5} y={y - 0.5} width={w - 1} height={rh + 1} rx={1.5} fill="none" stroke={edge} strokeWidth={1} />
        </svg>
    )
}

/**
 * Mark of a layer row. Falls back to the geometry type icon (GeomAvatar; color is the layer's representative color) when no symbol can be made.
 * temporary is for items overlaid temporarily (tables that are not layers; dotted edge)
 */
export const LayerSymbol = ({ symbol, color, geomType, size = 22, dimmed = false, temporary = false }: {
    symbol: LegendSymbol | null
    color: string | null
    geomType: string | null
    size?: number
    dimmed?: boolean
    temporary?: boolean
}) => symbol
    ? (
        <Box
            sx={{
                width: size, height: size, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", boxSizing: "border-box",
                borderRadius: `${Math.round(size * 0.3)}px`, opacity: dimmed ? 0.4 : 1, border: temporary ? "1px dashed" : undefined, borderColor: "text.disabled",
            }}
        >
            <SymbolIcon symbol={symbol} size={Math.round(size * (temporary ? 0.68 : 0.8))} />
        </Box>
    )
    : <GeomAvatar color={color} geomType={geomType} size={size} dimmed={dimmed} temporary={temporary} />

/** Mark of a map list row: the symbols of the front layers, overlapped with a small offset (the front one at the top left). null when symbols is empty (the caller shows a map picture) */
export const MapSymbols = ({ symbols, size = 30 }: { symbols: readonly LegendSymbol[], size?: number }) => {
    if (!symbols.length) { return null }
    const chip = Math.round(size * 0.6)
    const dx = Math.round(size * 0.2), dy = Math.round(size * 0.13)
    return (
        <Box sx={{ position: "relative", width: size, height: size, flexShrink: 0 }}>
            {symbols.map((s, i) => (
                <Box
                    key={i}
                    sx={{
                        position: "absolute", left: i * dx, top: i * dy + Math.round((size - chip - 2 * dy) / 2), zIndex: symbols.length - i,
                        width: chip, height: chip, display: "flex", alignItems: "center", justifyContent: "center",
                        bgcolor: "background.paper", borderRadius: "4px", border: 1, borderColor: "divider", boxSizing: "border-box",
                    }}
                >
                    <SymbolIcon symbol={s} size={chip - 2} />
                </Box>
            ))}
        </Box>
    )
}
