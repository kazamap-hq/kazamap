import { useLocale } from "@_src/locales/helper"
import { Box, Link, Typography, type SxProps, type Theme, type TypographyProps } from "@mui/material"
import { type ReactNode, useLayoutEffect, useRef, useState } from "react"

// Long text (such as a list of column names): when it would take CLAMP_FROM lines or more, it is cut to CLAMP_LINES lines and a "show all" link is added below ("show less" once expanded).
// The link sits inside the text frame. For text that does something when pressed (such as a problem row), wrap puts the whole frame in a button, with the text and the link inside
// (the link does not forward the button press). Text that cannot be pressed gets its frame (background, padding) from boxSx.

/** Text is clamped only when its expanded height is at least this many lines. */
const CLAMP_FROM = 4
/** Number of lines shown while clamped. */
const CLAMP_LINES = 2

const clamped = { display: "-webkit-box", WebkitLineClamp: CLAMP_LINES, WebkitBoxOrient: "vertical", overflow: "hidden" } as const

type Props = Omit<TypographyProps, "ref"> & {
    children: ReactNode
    /** Wraps the text and the "show all" link (a button for pressable text; toggle is null when not clamped). */
    wrap?: (text: ReactNode, toggle: ReactNode) => ReactNode
    /** sx of the outer box (text and link stacked vertically; the frame when wrap is not given). */
    boxSx?: SxProps<Theme>
}

export const ClampText = ({ children, wrap, boxSx, sx, ...rest }: Props) => {
    const L = useLocale().clamp
    const ref = useRef<HTMLElement>(null)
    const [long, setLong] = useState(false)
    const [open, setOpen] = useState(false)
    // Line count comes from the full text height (scrollHeight is the full height even when clamped) and the line height. Re-measured when the width changes.
    useLayoutEffect(() => {
        const el = ref.current
        if (!el) { return }
        const measure = () => {
            const line = parseFloat(getComputedStyle(el).lineHeight)
            if (line > 0) { setLong(el.scrollHeight >= line * (CLAMP_FROM - 0.5)) }
        }
        measure()
        const ro = new ResizeObserver(measure)
        ro.observe(el)
        return () => ro.disconnect()
    }, [children])
    const text = (
        <Typography ref={ref} {...rest} sx={[...Array.isArray(sx) ? sx : [sx], long && !open && clamped]}>
            {children}
        </Typography>
    )
    const toggle = long ? (
        <Link
            component="button"
            variant="caption"
            onClick={e => { e.stopPropagation(); setOpen(o => !o) }}
            onMouseDown={e => e.stopPropagation()}
            aria-expanded={open}
            sx={{ alignSelf: "flex-start", mt: 0.25 }}
        >
            {open ? L.less : L.more}
        </Link>
    ) : null
    return (
        <Box sx={[{ display: "flex", flexDirection: "column", minWidth: 0 }, ...Array.isArray(boxSx) ? boxSx : [boxSx]]}>
            {wrap ? wrap(text, toggle) : <>{text}{toggle}</>}
        </Box>
    )
}
