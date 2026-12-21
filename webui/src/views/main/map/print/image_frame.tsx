import type { StyleSet } from "@_src/types"
import { Box } from "@mui/material"
import { ATTR_STYLE, type ImageLayout, type ImageSpec } from "./image"

// Image frame. Overlaid on the map that fills the preview: darkens outside the frame, paints margins in the margin color and shows where the attribution is drawn.
// The map can be moved under the frame (pointer-events: none).

const styles = {
    overlay: {
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        zIndex: 2,
    },
    attribution: {
        position: "absolute",
        boxSizing: "border-box",
        overflow: "hidden",
        whiteSpace: "pre",
    },
} satisfies StyleSet

const rectPath = (x: number, y: number, w: number, h: number) => `M${x} ${y}H${x + w}V${y + h}H${x}Z`

/** Frame over the preview map (outside darkened, margins painted, attribution position) */
export const ImageFrame = ({ layout, spec, area }: { layout: ImageLayout, spec: ImageSpec, area: { width: number, height: number } }) => {
    const { frame, map, attribution: a } = layout
    const mapX = frame.x + map.x
    const mapY = frame.y + map.y
    const framePath = rectPath(frame.x, frame.y, frame.w, frame.h)
    const mapPath = rectPath(mapX, mapY, map.w, map.h)
    const below = spec.place === "below"
    return (
        <Box style={styles.overlay}>
            <svg width={area.width} height={area.height} style={{ position: "absolute", inset: 0 }}>
                <path fillRule="evenodd" fill="rgba(0, 0, 0, 0.5)" d={`${rectPath(0, 0, area.width, area.height)} ${framePath}`} />
                {/* A transparent margin is shown with a checkerboard */}
                <defs>
                    <pattern id="kazamap-image-checker" width="12" height="12" patternUnits="userSpaceOnUse">
                        <rect width="12" height="12" fill="#fff" />
                        <rect width="6" height="6" fill="#ccc" />
                        <rect x="6" y="6" width="6" height="6" fill="#ccc" />
                    </pattern>
                </defs>
                <path fillRule="evenodd" fill={spec.marginColor ?? "url(#kazamap-image-checker)"} d={`${framePath} ${mapPath}`} />
                <rect x={frame.x - 0.5} y={frame.y - 0.5} width={frame.w + 1} height={frame.h + 1} fill="none" stroke="#fff" strokeWidth={1} />
            </svg>
            {a && (
                <Box
                    style={{
                        ...styles.attribution,
                        left: `${frame.x + a.x}px`,
                        top: `${frame.y + a.y}px`,
                        width: `${a.w}px`,
                        height: `${a.h}px`,
                        padding: `${ATTR_STYLE.pad}px`,
                        font: layout.font,
                        lineHeight: ATTR_STYLE.line,
                        textAlign: below ? "right" : "left",
                        background: below ? "transparent" : spec.attrBackground,
                        color: a.color,
                    }}
                >
                    {a.lines.join("\n")}
                </Box>
            )}
        </Box>
    )
}
