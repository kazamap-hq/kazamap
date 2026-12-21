import { SvgIcon, type SvgIconProps } from "@mui/material"
import { useTheme } from "@mui/material/styles"
import { type ReactElement, useId } from "react"
import { CUSTOM_SVGS, type CustomIconName } from "./custom_svgs"
import { MS_PATHS, type MsName } from "./ms_paths"

/**
 * Icon components. Screen code uses `import * as Icon from "@_resources/icons"` and `<Icon.Map />`, and does not use this file directly.
 * - Material Symbols Rounded (outline, weight 400) draws the path with viewBox "0 -960 960 960".
 * - `filled` is for the selected or on state only. An icon without a fill path stays an outline.
 * - Directional icons (mirror) are flipped horizontally in RTL (SVG does not flip automatically like the font version).
 */
export type IconProps = SvgIconProps & { filled?: boolean }
export type IconComponent = ((props: IconProps) => ReactElement) & { muiName: string; displayName?: string }

const useMirror = (mirror: boolean | undefined, sx: SvgIconProps["sx"]) => {
    const theme = useTheme()
    if (!mirror || theme.direction !== "rtl") return sx
    return [{ transform: "scaleX(-1)" }, ...(Array.isArray(sx) ? sx : [sx])] as SvgIconProps["sx"]
}

/** An icon from Material Symbols Rounded */
export const MsIcon = (name: MsName, opts: { mirror?: boolean } = {}): IconComponent => {
    const C = ({ filled, sx, ...props }: IconProps) => {
        const fillName = `${name}_fill` as MsName
        const d = filled && fillName in MS_PATHS ? MS_PATHS[fillName] : MS_PATHS[name]
        return (
            <SvgIcon {...props} sx={useMirror(opts.mirror, sx)} viewBox="0 -960 960 960">
                <path d={d} />
            </SvgIcon>
        )
    }
    C.displayName = `Icon(${name})`
    // Marker that lets IconButton, ListItemIcon and InputAdornment treat it as an inner SvgIcon (to match size and color)
    C.muiName = "SvgIcon"
    return C
}

/** A custom icon (custom_svgs.ts; 24x24) */
export const CustomIcon = (name: CustomIconName, opts: { mirror?: boolean; rotate?: number } = {}): IconComponent => {
    const C = ({ filled, sx, ...props }: IconProps) => {
        void filled // Custom icons have no filled variant (it is only taken so it is not passed to SvgIcon)
        const id = useId().replace(/:/g, "")
        const html = CUSTOM_SVGS[name].replace(/__ID__/g, `kzm${id}`)
        const mirrored = useMirror(opts.mirror, sx)
        const rotated = opts.rotate ? [{ transform: `rotate(${opts.rotate}deg)` }, ...(Array.isArray(mirrored) ? mirrored : [mirrored])] as SvgIconProps["sx"] : mirrored
        return (
            <SvgIcon {...props} sx={rotated} viewBox="0 0 24 24">
                <g dangerouslySetInnerHTML={{ __html: html }} />
            </SvgIcon>
        )
    }
    C.displayName = `Icon(${name})`
    C.muiName = "SvgIcon"
    return C
}

/** Uses a Material Symbols icon rotated by a fixed angle (not animated on hover; e.g. a pin at 45 degrees) */
export const RotatedMsIcon = (name: MsName, deg: number): IconComponent => {
    const Base = MsIcon(name)
    const C = ({ sx, ...props }: IconProps) => <Base {...props} sx={[{ transform: `rotate(${deg}deg)` }, ...(Array.isArray(sx) ? sx : [sx])]} />
    C.displayName = `Icon(${name}@${deg})`
    C.muiName = "SvgIcon"
    return C
}
