import { useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { alpha, Box, ButtonBase, Link, Paper, Typography, useMediaQuery, useTheme } from "@mui/material"
import _ from "ansuko"
import { type PointerEvent, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"

// Minimap for step 3 (deciding the destination): shown on the right when the destination view is at least twice as tall as the screen.
// Draws a shrunk figure from the positions of the rows (data-dest-row) and their boxes (not a screenshot of the page). Red / yellow is per box (data-level of the box). The lines are the main rows' SVG shrunk and overlaid as they are.
// Rows not drawn because of content-visibility: auto use the shape measured earlier (a provisional shape from the column positions if there is none; they are not made to draw just to be measured).
// Measuring happens only when the layout changes (row and box sizes, number of rows, red / yellow, lines); scrolling only moves the frame of the visible range.

const styles = {
    col: {
        position: "sticky",
        alignSelf: "flex-start",
        flex: "none",
        zIndex: 2,
    },
    paper: {
        padding: "6px",
        borderRadius: "10px",
    },
    head: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "0 2px 4px",
    },
    svg: {
        display: "block",
        cursor: "pointer",
        touchAction: "none",
    },
    tab: {
        writingMode: "vertical-rl",
        padding: "10px 4px",
        borderRadius: "8px",
        letterSpacing: "2px",
    },
} satisfies StyleSet

/** Width of the one column of dest_view.tsx. Not shown here */
const NARROW_QUERY = "(max-width: 760px)"
/** Height from which it is shown (how many times the height of the scroll frame) */
const LONG_RATIO = 2
/** Width of the figure */
const MAP_W = 120
/** Padding of the figure's frame (padding of styles.paper), heading height, and top and bottom gaps */
const PAD = 6
const HEAD_H = 22
const GAP = 12
/** Minimum height of the red / yellow marks */
const MARK_MIN = 4
/** Whether it is folded ("0" folds; shown if absent) */
const STORAGE_KEY = "kazamap:import:minimap"

const readOpen = () => { try { return localStorage.getItem(STORAGE_KEY) !== "0" } catch { return true } }
const writeOpen = (open: boolean) => {
    try {
        if (open) { localStorage.removeItem(STORAGE_KEY) } else { localStorage.setItem(STORAGE_KEY, "0") }
    } catch { /* even if it cannot be saved, the state still applies for now */ }
}

interface Rect { x: number, y: number, w: number, h: number }
/** Shapes inside a row (from the top left of the row) */
interface RowShape { boxes: Rect[], lines: { d: string, stroke: string, dash: string | null }[] }
/** levels: red / yellow in the same order as boxes (read from DOM attributes every time; attributes can be read even for rows that are not drawn) */
interface MapRow extends RowShape { key: string, top: number, levels: string[] }
interface Layout {
    long: boolean
        /** Size of the list (the parent of the rows) */
    width: number
    height: number
        /** Visible height of the list inside the scroll frame (excluding the fixed top bar) */
    viewH: number
        /** Height of the fixed top bar (where the figure is pinned) */
    bandH: number
    rows: MapRow[]
}
/** Values used to move the frame while scrolling (not redrawn) */
interface Frame { listTop: number, bandH: number, viewH: number, sy: number, mapH: number }

const EMPTY: Layout = { long: false, width: 0, height: 0, viewH: 0, bandH: 0, rows: [] }

const relRect = (r: DOMRect, base: DOMRect): Rect => ({ x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height })
const BOXES = "[data-file-box], [data-dest-box]"
const worst = (levels: string[]) => levels.includes("stop") ? "stop" : levels.includes("warn") ? "warn" : ""

/** Reads the boxes and lines of a row that is drawn */
const shapeOf = (row: HTMLElement, base: DOMRect): RowShape => ({
    boxes: [...row.querySelectorAll<HTMLElement>(BOXES)].map(el => relRect(el.getBoundingClientRect(), base)),
    lines: [...row.querySelectorAll<SVGPathElement>(":scope > svg > path")].map(p => ({
        d: p.getAttribute("d") ?? "", stroke: p.getAttribute("stroke") ?? "", dash: p.getAttribute("stroke-dasharray"),
    })),
})

/** Provisional shape of a row that was never drawn: a left box, a right box and one line at the column positions of the heading row (the first child without data-dest-row) */
const placeholderOf = (list: HTMLElement, listRect: DOMRect, row: DOMRect, stroke: string): RowShape => {
    const head = list.firstElementChild
    const cells = head && !(head as HTMLElement).dataset.destRow ? [...head.children].map(c => relRect(c.getBoundingClientRect(), listRect)) : []
    const left = cells[0] ?? { x: 0, w: listRect.width * 0.36 }
    const right = cells[2] ?? { x: listRect.width * 0.6, w: listRect.width * 0.4 }
    const h = Math.max(row.height - 8, 1)
    const mid = row.height / 2
    return {
        boxes: [{ x: left.x, y: 4, w: left.w, h }, { x: right.x, y: 4, w: right.w, h }],
        lines: [{ d: `M ${left.x + left.w} ${mid} L ${right.x} ${mid}`, stroke, dash: null }],
    }
}

/**
  * Minimap (MinimapSlot of dest_view.tsx). scroller is the scroll frame of step 3 (its first child is the fixed top bar).
  * Pressing or dragging scrolls so that the place comes to the middle of the visible range
 */
export const Minimap = ({ scroller }: { scroller: RefObject<HTMLDivElement | null> }) => {
    const P = useImportLocale().steps.minimap
    const theme = useTheme()
    const narrow = useMediaQuery(NARROW_QUERY)
    const [open, setOpenState] = useState(readOpen)
    const [layout, setLayout] = useState<Layout>(EMPTY)
    const rootRef = useRef<HTMLDivElement>(null)
    const viewRef = useRef<SVGRectElement>(null)
    const frameRef = useRef<Frame | null>(null)
        // The shape measured last for each row (used only while the row width is the same)
    const cacheRef = useRef(new Map<string, RowShape & { w: number }>())
    const setOpen = (v: boolean) => { writeOpen(v); setOpenState(v) }

    const plain = theme.palette.text.disabled
    const measure = useCallback(() => {
        const sc = scroller.current
        const rowEls = sc ? [...sc.querySelectorAll<HTMLElement>("[data-dest-row]")] : []
        const list = rowEls[0]?.parentElement
        if (!sc || !list || narrow) { setLayout(prev => prev.long ? EMPTY : prev); return null }
        const sr = sc.getBoundingClientRect()
        const lr = list.getBoundingClientRect()
        const bandH = (sc.firstElementChild as HTMLElement | null)?.getBoundingClientRect().height ?? 0
        const base = { long: lr.height >= sc.clientHeight * LONG_RATIO, width: lr.width, height: lr.height, viewH: sc.clientHeight - bandH, bandH }
        const listTop = lr.top - sr.top + sc.scrollTop
        let rows: MapRow[] = []
        if (base.long && open) {
            const cache = cacheRef.current
            rows = rowEls.map(el => {
                const r = el.getBoundingClientRect()
                const key = el.dataset.destRow ?? ""
                const boxEls = [...el.querySelectorAll<HTMLElement>(BOXES)]
                let levels = boxEls.map(b => b.dataset.level ?? "")
                let shape: RowShape
                                // An element with content-visibility: auto is always treated as visible (what is not drawn is its contents), so look at its children
                if (el.firstElementChild?.checkVisibility?.({ contentVisibilityAuto: true }) === false) {
                    const c = cache.get(key)
                    if (c && Math.abs(c.w - r.width) < 1 && c.boxes.length === levels.length) {
                        shape = c
                    } else {
                                                // A provisional shape has one box on each side, so the left uses the heaviest of the file boxes
                        shape = placeholderOf(list, lr, r, plain)
                        levels = [worst(boxEls.filter(b => b.dataset.fileBox !== undefined).map(b => b.dataset.level ?? "")), worst(boxEls.filter(b => b.dataset.destBox !== undefined).map(b => b.dataset.level ?? ""))]
                    }
                } else {
                    shape = shapeOf(el, r)
                    cache.set(key, { ...shape, w: r.width })
                }
                return { key, top: r.top - lr.top, levels, ...shape }
            })
        }
        const next: Layout = { ...base, rows }
        setLayout(prev => _.isEqual(prev, next) ? prev : next)
        return listTop
    }, [scroller, narrow, open, plain])

        // Frame of the visible range (the only thing moved while scrolling)
    const moveView = useCallback(() => {
        const sc = scroller.current
        const f = frameRef.current
        const v = viewRef.current
        if (!sc || !f || !v) { return }
        const top = Math.max(0, (sc.scrollTop + f.bandH - f.listTop) * f.sy)
        v.setAttribute("y", String(Math.min(top, f.mapH)))
        v.setAttribute("height", String(Math.max(2, Math.min(f.viewH * f.sy, f.mapH - top))))
    }, [scroller])

    const listTopRef = useRef(0)
    useEffect(() => {
        const sc = scroller.current
        if (!sc) { return }
        let raf = 0
        const schedule = () => {
            if (raf) { return }
            raf = requestAnimationFrame(() => {
                raf = 0
                const t = measure()
                if (t === null) { return }
                listTopRef.current = t
                if (frameRef.current) { frameRef.current.listTop = t; moveView() }
            })
        }
        const ro = new ResizeObserver(schedule)
        ro.observe(sc)
        let watched: Element | null = null
                // Changes in the number of rows, open / close (the boxes inside), red / yellow (data-level) and lines (d, stroke). Rewriting the figure itself is not counted
        const mo = new MutationObserver(records => {
            if (records.every(r => rootRef.current?.contains(r.target))) { return }
            const list = sc.querySelector("[data-dest-row]")?.parentElement ?? null
            if (list !== watched) { if (watched) { ro.unobserve(watched) } if (list) { ro.observe(list) } watched = list }
            schedule()
        })
        mo.observe(sc, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-level", "data-dest-row", "d", "stroke"] })
        const list = sc.querySelector("[data-dest-row]")?.parentElement ?? null
        if (list) { ro.observe(list); watched = list }
        schedule()
        sc.addEventListener("scroll", moveView, { passive: true })
        return () => { cancelAnimationFrame(raf); ro.disconnect(); mo.disconnect(); sc.removeEventListener("scroll", moveView) }
    }, [scroller, measure, moveView])

    const sx = layout.width ? MAP_W / layout.width : 0
        // With hundreds of rows, shrink vertically to fit inside the scroll frame
    const sy = layout.height ? Math.min(sx, Math.max(layout.viewH - HEAD_H - PAD * 2 - GAP * 2, 40) / layout.height) : 0
    const mapH = layout.height * sy
    useLayoutEffect(() => {
        frameRef.current = { listTop: listTopRef.current, bandH: layout.bandH, viewH: layout.viewH, sy, mapH }
        moveView()
    }, [layout, sy, mapH, moveView])

    const jump = (e: PointerEvent<SVGSVGElement>) => {
        const sc = scroller.current
        const f = frameRef.current
        if (!sc || !f || !f.sy) { return }
        const y = (e.clientY - e.currentTarget.getBoundingClientRect().top) / f.sy
        sc.scrollTop = f.listTop + y - f.viewH / 2 - f.bandH
    }

    if (narrow || !layout.long) { return null }
    const top = layout.bandH + GAP
    if (!open) {
        return (
            <Box ref={rootRef} style={{ ...styles.col, top }}>
                <ButtonBase style={styles.tab} sx={{ border: 1, borderColor: "divider", bgcolor: "background.paper", color: "primary.main", typography: "caption", fontWeight: 700 }} onClick={() => setOpen(true)}>
                    {P.open}
                </ButtonBase>
            </Box>
        )
    }
    const color = { stop: theme.palette.error.main, warn: theme.palette.warning.main }
    const neutral = alpha(theme.palette.text.primary, 0.14)
        // Marks are drawn last (so red and yellow stay on top even when shrunk and overlapping; red above yellow)
    const marked = layout.rows.flatMap(r => r.boxes.map((b, k) => ({ key: `${r.key}\u0000${k}`, top: r.top, box: b, level: r.levels[k] })))
        .filter(m => m.level === "stop" || m.level === "warn")
        .sort((a, b) => (a.level === "stop" ? 1 : 0) - (b.level === "stop" ? 1 : 0))
    const rect = (r: Rect, top: number, fill: string, min: number, key: string) => (
        <rect key={key} x={r.x * sx} y={(top + r.y) * sy} width={Math.max(r.w * sx, 1)} height={Math.max(r.h * sy, min)} rx={1} fill={fill} />
    )
    return (
        <Box ref={rootRef} style={{ ...styles.col, top, width: MAP_W + PAD * 2 }}>
            <Paper variant="outlined" style={styles.paper}>
                <Box style={styles.head}>
                    <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary" }}>{P.title}</Typography>
                    <Link component="button" variant="caption" onClick={() => setOpen(false)}>{P.fold}</Link>
                </Box>
                <svg
                    width={MAP_W}
                    height={mapH}
                    viewBox={`0 0 ${MAP_W} ${mapH}`}
                    style={styles.svg}
                    aria-hidden
                    onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); jump(e) }}
                    onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) { jump(e) } }}
                >
                    <g transform={`scale(${sx} ${sy})`}>
                        {layout.rows.map(r => (
                            <g key={r.key} transform={`translate(0 ${r.top})`}>
                                {r.lines.map((l, k) => <path key={k} d={l.d} fill="none" stroke={l.stroke} strokeWidth={1} strokeDasharray={l.dash ? "2 2" : undefined} vectorEffect="non-scaling-stroke" />)}
                            </g>
                        ))}
                    </g>
                    {layout.rows.flatMap(r => r.boxes.map((b, k) => rect(b, r.top, neutral, 1, `${r.key}\u0000${k}`)))}
                    {marked.map(m => rect(m.box, m.top, color[m.level as "stop" | "warn"], MARK_MIN, `m${m.key}`))}
                    <rect ref={viewRef} x={0} y={0} width={MAP_W} height={0} rx={2} fill={alpha(theme.palette.primary.main, 0.1)} stroke={theme.palette.primary.main} strokeWidth={1.2} />
                </svg>
            </Paper>
        </Box>
    )
}
