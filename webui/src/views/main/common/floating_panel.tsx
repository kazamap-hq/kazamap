import type { StyleSet } from "@_src/types"
import { Box } from "@mui/material"
import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react"

// Movable, resizable box floating over the map (feature selection and detail popup).
//   Placed inside a map component (children of MapView, a position: relative box) and moves inside it. It does not follow when the map moves.
//   Initially shown at the lower right of the click (left/up if it would overflow). Drag the heading to move and the 4 edges or 4 corners to resize (the lower right has a handle mark).
//   Does not use react-draggable because it throws in the Vite dev server (same as the table explorer)

export interface PanelSize {
    width: number
    height: number
}

const DEFAULT_WIDTH = 320
/** Width when showing the list of overlapping features (move button at the right of each row) */
export const LIST_PANEL_WIDTH = 380
/** Animation time (ms) when "Go to this feature" in the list moves the map */
export const FLY_DURATION_MS = 1500
/** Maximum height when fitting to the content */
const MAX_HEIGHT = 320
const MIN_WIDTH = 220
const MIN_HEIGHT = 120
/** Gap kept from the edge of the map */
const MARGIN = 8
/** Gap from the clicked point */
const GAP = 12

const styles = {
    root: {
        position: "absolute",
        display: "flex",
        flexDirection: "column",
        fontSize: "0.8125rem",
        borderRadius: "4px",
        overflow: "hidden",
        // In front of the buttons and search on the map
        zIndex: 5,
    },
    head: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.25rem",
        padding: "0.25rem 0.25rem 0.25rem 0.75rem",
        cursor: "move",
        userSelect: "none",
        touchAction: "none",
        flexShrink: 0,
    },
    // Resize edges (an edge is EDGE wide, a corner is a CORNER square; in front of the content)
    edge: {
        position: "absolute",
        touchAction: "none",
        zIndex: 2,
    },
    // Handle mark at the lower right (the clickable area is the corner edge; the mark is only a visual cue)
    grip: {
        position: "absolute",
        right: "2px",
        bottom: "2px",
        width: "10px",
        height: "10px",
        pointerEvents: "none",
        zIndex: 1,
    },
} satisfies StyleSet

/** Direction of a resize edge (combination of n, s, e, w) */
type Dir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw"
const EDGE = 6
const CORNER = 12
const EDGES: { dir: Dir, style: CSSProperties }[] = [
    { dir: "n", style: { top: 0, left: CORNER, right: CORNER, height: EDGE, cursor: "ns-resize" } },
    { dir: "s", style: { bottom: 0, left: CORNER, right: CORNER, height: EDGE, cursor: "ns-resize" } },
    { dir: "w", style: { left: 0, top: CORNER, bottom: CORNER, width: EDGE, cursor: "ew-resize" } },
    { dir: "e", style: { right: 0, top: CORNER, bottom: CORNER, width: EDGE, cursor: "ew-resize" } },
    { dir: "nw", style: { top: 0, left: 0, width: CORNER, height: CORNER, cursor: "nwse-resize" } },
    { dir: "se", style: { bottom: 0, right: 0, width: CORNER, height: CORNER, cursor: "nwse-resize" } },
    { dir: "ne", style: { top: 0, right: 0, width: CORNER, height: CORNER, cursor: "nesw-resize" } },
    { dir: "sw", style: { bottom: 0, left: 0, width: CORNER, height: CORNER, cursor: "nesw-resize" } },
]

interface Pos {
    left: number
    top: number
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, Math.max(min, max)))

/** Position where the box fits inside the parent (returns the same object if unchanged) */
const fit = (p: Pos, el: HTMLElement, parent: HTMLElement): Pos => {
    const left = clamp(p.left, MARGIN, parent.clientWidth - el.offsetWidth - MARGIN)
    const top = clamp(p.top, MARGIN, parent.clientHeight - el.offsetHeight - MARGIN)
    return left === p.left && top === p.top ? p : { left, top }
}

/**
 * at: where the opening click happened (clientX, clientY). Change key to reopen.
 * size: size changed by the handle (null = default width and a height that fits the content). If the parent holds it, the size stays after reopening
 */
export const FloatingPanel = ({ at, size, width = DEFAULT_WIDTH, onSizeChange, head, onClose, children }: {
    at: { clientX: number, clientY: number }
    size: PanelSize | null
    /** Width when not resized by the handle (wider when the list has move buttons) */
    width?: number
    onSizeChange: (size: PanelSize) => void
    /** Contents of the heading row (grab here to move; not grabbable on buttons) */
    head: ReactNode
    /** Close with Esc */
    onClose: () => void
    children: ReactNode
}) => {
    const ref = useRef<HTMLDivElement>(null)
    const [pos, setPos] = useState<Pos | null>(null)
    const [parentHeight, setParentHeight] = useState<number | null>(null)

    // Initial position: measure the rendered size, then put it at the lower right of the click (left/up if it would overflow). Decided before painting (no flicker)
    useLayoutEffect(() => {
        const el = ref.current
        const parent = el?.parentElement
        if (!el || !parent) { return }
        const r = parent.getBoundingClientRect()
        const x = at.clientX - r.left
        const y = at.clientY - r.top
        const w = el.offsetWidth
        const h = el.offsetHeight
        // Vertically, check whether it fits at the maximum height so it does not overflow the bottom even when the content grows (after rows are removed)
        const room = Math.max(h, size?.height ?? Math.min(MAX_HEIGHT, parent.clientHeight - 2 * MARGIN))
        const left = x + GAP + w <= parent.clientWidth - MARGIN ? x + GAP : x - GAP - w
        const top = y + GAP + room <= parent.clientHeight - MARGIN ? y + GAP : y - GAP - h
        setParentHeight(parent.clientHeight)
        setPos(fit({ left, top }, el, parent))
        // Only on open (when at changes, the component is recreated via key)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    // When the content (after rows are removed) or the map size changes, nudge the panel back inside
    useLayoutEffect(() => {
        const el = ref.current
        const parent = el?.parentElement
        if (!el || !parent) { return }
        const ro = new ResizeObserver(() => {
            setParentHeight(parent.clientHeight)
            setPos(p => p && fit(p, el, parent))
        })
        ro.observe(el)
        ro.observe(parent)
        return () => ro.disconnect()
    }, [])

    // Move by dragging the heading
    const grab = useRef<{ dx: number, dy: number } | null>(null)
    const onHeadDown = (e: PointerEvent<HTMLElement>) => {
        if (e.button !== 0 || !pos || (e.target as HTMLElement).closest("button")) { return }
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        grab.current = { dx: e.clientX - pos.left, dy: e.clientY - pos.top }
    }
    const onHeadMove = (e: PointerEvent<HTMLElement>) => {
        const el = ref.current
        const parent = el?.parentElement
        if (!grab.current || !el || !parent) { return }
        setPos(fit({ left: e.clientX - grab.current.dx, top: e.clientY - grab.current.dy }, el, parent))
    }
    const onHeadUp = () => { grab.current = null }

    // Resize by dragging an edge (only the grabbed edge moves, the opposite one stays; limited to what fits in the map)
    const resize = useRef<{ dir: Dir, x: number, y: number, left: number, top: number, width: number, height: number } | null>(null)
    const onResizeDown = (dir: Dir) => (e: PointerEvent<HTMLElement>) => {
        const el = ref.current
        if (e.button !== 0 || !el || !pos) { return }
        e.preventDefault()
        e.stopPropagation()
        e.currentTarget.setPointerCapture(e.pointerId)
        resize.current = { dir, x: e.clientX, y: e.clientY, left: pos.left, top: pos.top, width: el.offsetWidth, height: el.offsetHeight }
    }
    const onResizeMove = (e: PointerEvent<HTMLElement>) => {
        const parent = ref.current?.parentElement
        const s = resize.current
        if (!s || !parent) { return }
        const dx = e.clientX - s.x
        const dy = e.clientY - s.y
        let { left, top, width, height } = s
        if (s.dir.includes("e")) { width = clamp(s.width + dx, MIN_WIDTH, parent.clientWidth - MARGIN - s.left) }
        if (s.dir.includes("w")) {
            left = clamp(s.left + dx, MARGIN, s.left + s.width - MIN_WIDTH)
            width = s.width + s.left - left
        }
        if (s.dir.includes("s")) { height = clamp(s.height + dy, MIN_HEIGHT, parent.clientHeight - MARGIN - s.top) }
        if (s.dir.includes("n")) {
            top = clamp(s.top + dy, MARGIN, s.top + s.height - MIN_HEIGHT)
            height = s.height + s.top - top
        }
        setPos(p => p && p.left === left && p.top === top ? p : { left, top })
        onSizeChange({ width: Math.round(width), height: Math.round(height) })
    }
    const onResizeUp = () => { resize.current = null }

    const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
            e.stopPropagation()
            onClose()
        }
    }

    const maxHeight = Math.min(MAX_HEIGHT, (parentHeight ?? MAX_HEIGHT + 2 * MARGIN) - 2 * MARGIN)
    return (
        <Box
            ref={ref}
            role="dialog"
            onKeyDown={onKeyDown}
            style={{
                ...styles.root,
                left: pos?.left ?? 0,
                top: pos?.top ?? 0,
                // Hidden until the position is decided (while measuring on the first render)
                visibility: pos ? "visible" : "hidden",
                ...(size ? { width: size.width, height: size.height } : { width, maxHeight }),
            }}
            sx={{ bgcolor: "background.paper", color: "text.primary", boxShadow: 4 }}
        >
            <Box
                style={styles.head}
                sx={{ borderBottom: 1, borderColor: "divider" }}
                onPointerDown={onHeadDown}
                onPointerMove={onHeadMove}
                onPointerUp={onHeadUp}
                onPointerCancel={onHeadUp}
            >
                {head}
            </Box>
            {children}
            <Box component="svg" viewBox="0 0 10 10" style={styles.grip} sx={{ color: "text.disabled" }} aria-hidden>
                <path d="M9 1L1 9M9 5L5 9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </Box>
            {EDGES.map(({ dir, style }) => (
                <Box
                    key={dir}
                    style={{ ...styles.edge, ...style }}
                    onPointerDown={onResizeDown(dir)}
                    onPointerMove={onResizeMove}
                    onPointerUp={onResizeUp}
                    onPointerCancel={onResizeUp}
                    aria-hidden
                />
            ))}
        </Box>
    )
}
