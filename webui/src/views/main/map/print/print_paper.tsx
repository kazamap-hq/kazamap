import type { StyleSet } from "@_src/types"
import { Box } from "@mui/material"
import type { ReactNode } from "react"
import { type LegendLayer, PrintLegend } from "../legend"
import { DistanceText, PAPER_MARGIN_MM, type PrintLayout, PX_PER_MM, ScaleBar } from "./paper"

// Print paper. The screen preview and the print use the same component and only the map part (map) is swapped
// (a movable MapLibre for the preview, the drawn PNG for printing). Sizes are in CSS mm and text in pt, so the map part is the same size in both.
// The paper is white and the text black, regardless of the screen theme.

/** Maximum length of the scale bar (mm) */
const SCALE_BAR_MAX_MM = 35

const styles = {
    paper: {
        boxSizing: "border-box",
        padding: `${PAPER_MARGIN_MM}mm`,
        display: "flex",
        flexDirection: "column",
        gap: "3mm",
        background: "#fff",
        color: "#000",
        overflow: "hidden",
    },
    header: {
        display: "flex",
        flexDirection: "column",
        gap: "1mm",
    },
    title: {
        fontSize: "16pt",
        fontWeight: 700,
        lineHeight: 1.3,
    },
    subtitle: {
        fontSize: "10pt",
        lineHeight: 1.3,
    },
    body: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        gap: "4mm",
    },
    map: {
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        position: "relative",
        border: "0.3mm solid #000",
        overflow: "hidden",
    },
    mapSlot: {
        position: "absolute",
        inset: 0,
    },
    north: {
        position: "absolute",
        top: "4mm",
        insetInlineEnd: "4mm",
        width: "9mm",
        pointerEvents: "none",
    },
    legendRight: {
        width: "45mm",
        flexShrink: 0,
        overflow: "hidden",
    },
    legendBottom: {
        flexShrink: 0,
        maxHeight: "45mm",
        overflow: "hidden",
    },
    footer: {
        display: "flex",
        alignItems: "flex-end",
        gap: "6mm",
        fontSize: "8pt",
        lineHeight: 1.4,
    },
    scale: {
        display: "flex",
        flexDirection: "column",
        gap: "1mm",
        flexShrink: 0,
    },
    note: {
        flex: 1,
        minWidth: 0,
        whiteSpace: "pre-wrap",
    },
    attribution: {
        fontSize: "6.5pt",
        lineHeight: 1.4,
        whiteSpace: "pre-wrap",
        wordBreak: "break-all",
    },
} satisfies StyleSet

/** North arrow (an arrow with north up; follows the rotation when the map is rotated) */
const NorthArrow = ({ bearing }: { bearing: number }) => (
    <svg viewBox="0 0 24 36" style={{ display: "block", width: "100%", transform: `rotate(${-bearing}deg)` }} aria-label="N">
        <text x="12" y="9" textAnchor="middle" fontSize="9" fontWeight="700" fill="#000">N</text>
        <polygon points="12,11 19,34 12,28" fill="#000" />
        <polygon points="12,11 5,34 12,28" fill="#fff" stroke="#000" strokeWidth="1" />
    </svg>
)

/** Scale bar (two black and white segments, 0 at the left and the length at the right) */
const ScaleBarView = ({ metersPerPx }: { metersPerPx: number }) => {
    const { meters, px } = ScaleBar(metersPerPx, SCALE_BAR_MAX_MM * PX_PER_MM)
    return (
        <Box sx={{ width: `${px}px` }}>
            <Box sx={{ display: "flex", justifyContent: "space-between", fontSize: "7pt" }}>
                <span>0</span>
                <span>{DistanceText(meters)}</span>
            </Box>
            <Box sx={{ display: "flex", height: "1.6mm", border: "0.25mm solid #000", boxSizing: "border-box" }}>
                <Box sx={{ flex: 1, bgcolor: "#000" }} />
                <Box sx={{ flex: 1, bgcolor: "#fff" }} />
            </Box>
        </Box>
    )
}

/** Props of PrintPaper */
export interface PrintPaperProps {
    widthMm: number
    heightMm: number
    layout: PrintLayout
    title: string
    subtitle: string
    note: string
    /** Date text to show (empty to hide) */
    date: string
    /** Map part (the preview's MapLibre, or the image when printing) */
    map: ReactNode
    legends: LegendLayer[]
    /** Scale bar (ground meters of one CSS px; null to hide) */
    scaleBar: number | null
    /** Scale text (empty to hide) */
    scaleText: string
    /** Bearing (map rotation; null to hide) */
    bearing: number | null
    /** Attribution lines (only those to show) */
    attributions: string[]
}

/** One sheet of paper (real size) */
export const PrintPaper = ({ widthMm, heightMm, layout, title, subtitle, note, date, map, legends, scaleBar, scaleText, bearing, attributions }: PrintPaperProps) => {
    const legend = layout !== "map_only" && legends.length > 0
    return (
        // Trim the height slightly so print does not overflow onto a second page
        <Box style={{ ...styles.paper, width: `${widthMm}mm`, height: `${heightMm - 0.5}mm` }}>
            {(title || subtitle) && (
                <Box style={styles.header}>
                    {title && <Box style={styles.title}>{title}</Box>}
                    {subtitle && <Box style={styles.subtitle}>{subtitle}</Box>}
                </Box>
            )}
            <Box style={{ ...styles.body, flexDirection: layout === "legend_bottom" ? "column" : "row" }}>
                <Box style={styles.map}>
                    <Box style={styles.mapSlot}>{map}</Box>
                    {bearing !== null && <Box style={styles.north}><NorthArrow bearing={bearing} /></Box>}
                </Box>
                {legend && (
                    <Box style={layout === "legend_right" ? styles.legendRight : styles.legendBottom}>
                        <PrintLegend layers={legends} columns={layout === "legend_right" ? 1 : 4} />
                    </Box>
                )}
            </Box>
            {(scaleBar !== null || scaleText || note || date) && (
                <Box style={styles.footer}>
                    {(scaleBar !== null || scaleText) && (
                        <Box style={styles.scale}>
                            {scaleBar !== null && <ScaleBarView metersPerPx={scaleBar} />}
                            {scaleText && <Box>{scaleText}</Box>}
                        </Box>
                    )}
                    <Box style={styles.note}>{note}</Box>
                    {date && <Box sx={{ flexShrink: 0 }}>{date}</Box>}
                </Box>
            )}
            {attributions.length > 0 && <Box style={styles.attribution}>{attributions.join("\n")}</Box>}
        </Box>
    )
}
