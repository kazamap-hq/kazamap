import * as Icon from "@_resources/icons"
import { Box } from "@mui/material"
import { alpha } from "@mui/material/styles"
import type { ReactNode } from "react"
import { type GeomKind, geomKind } from "../layer/default_layers"

/** Geometry type icon from geom_type ("Point" / "MultiPolygon" / "Geometry" etc.; e.g. the marker for the geometry column in the Info tab) */
export const GeomKindIcon = ({ geomType, ...props }: Icon.IconProps & { geomType: string | null }) => {
    const C = { point: Icon.GeomPoint, line: Icon.GeomLine, polygon: Icon.GeomPolygon, any: Icon.GeomMixed }[geomType ? geomKind(geomType) : "any"]
    return <C {...props} />
}

const ICONS: Record<GeomKind, ReactNode> = {
    point: <Icon.GeomPoint fontSize="inherit" />,
    line: <Icon.GeomLine fontSize="inherit" />,
    polygon: <Icon.GeomPolygon fontSize="inherit" />,
    any: <Icon.GeomMixed fontSize="inherit" />,
}

/**
 * Layer heading marker (geometry type icon plus representative color). Polygon, line and point can be told apart at a glance, unlike a plain color dot.
 * color is the layer color (null if undecided), geomType is geom_type (null if unknown).
 * none is a table without a geometry column (the data list; used as the table marker). temporary is a temporarily overlaid item (dotted frame)
 */
export const GeomAvatar = ({ color, geomType, size = 28, dimmed = false, none = false, temporary = false }: {
    color: string | null
    geomType: string | null
    size?: number
    dimmed?: boolean
    none?: boolean
    temporary?: boolean
}) => (
    <Box
        sx={{
            width: size,
            height: size,
            flexShrink: 0,
            borderRadius: `${Math.round(size * 0.3)}px`,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: Math.round(size * 0.64),
            color: color ?? "text.disabled",
            bgcolor: color ? alpha(color, 0.16) : "action.hover",
            opacity: dimmed ? 0.4 : 1,
            boxSizing: "border-box",
            border: temporary ? "1px dashed" : undefined,
        }}
    >
        {none ? <Icon.GeomNone fontSize="inherit" /> : ICONS[geomType ? geomKind(geomType) : "any"]}
    </Box>
)
