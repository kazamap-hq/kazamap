import { Box, Button, CircularProgress, Fade, Paper, Popper, Typography, useMediaQuery, useTheme, type PopperPlacementType } from "@mui/material"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { FormatText } from "@_src/locales/helper"

/**
 * On-screen tour. Points at a part with a bubble and moves on with "Next". The surroundings are dimmed and nothing but the bubble can be pressed.
 * Target parts are found by the data-tour attribute (not by class names or texts). If a part does not become visible within its wait time (wait of the step, or WAIT_MS), that step is skipped (such as on narrow screens).
 * Moving to another screen is done by the step's enter (the caller navigates).
 */

/** Button of the bubble. to is the id of the step to jump to (the next step if omitted). end finishes the tour. */
export type TourAction = { label: string, to?: string, end?: boolean }

/** Illustration of a step. large is wide above the heading (616x280); small is 192x144 left of the heading (shrunk on narrow screens). Shown at its own size. Decorative, so it is not read aloud. */
export type TourImage = { src: string, size: "large" | "small" }

export type TourStep = {
    id: string
    /** data-tour value of the part to point at. Without it, a card in the center of the screen. */
    target?: string
    placement?: PopperPlacementType
    title: string
    body: string
    image?: TourImage
    /** What to do before showing this step (such as moving to another screen). */
    enter?: () => unknown
    /** Group in which progress (n / total) is counted. Without it, no progress is shown. */
    group?: string
    /** What the step explains ("Getting started", "The Map screen", etc.). On wide screens it is shown in the header above the bubble, next to the progress. */
    heading?: string
    /** Buttons that replace "Next" (the last one is the primary button). */
    actions?: TourAction[]
    /** Text button placed to the left of "Back". */
    extra?: TourAction
    /** A step reached only by skipping (when going on normally, the tour ends before it). */
    skipOnly?: boolean
    /** Time to wait for the part to appear (ms). WAIT_MS if omitted. Make it longer for slow-loading parts and for steps right after moving to another screen. */
    wait?: number
}

export type TourLabels = {
    next: string
    back: string
    skip: string
    done: string
    /** {n} and {total} */
    progress: string
}

type Props = {
    steps: TourStep[]
    labels: TourLabels
    /** finished: reached the end. skipped: left with skip or Esc (after showing the skipTo step). */
    onEnd: (finished: boolean, skipped: boolean) => void
    /** Id of the step to show before finishing on skip or Esc (such as "You can see this again here"). */
    skipTo?: string
}

// Kept short, because only the dim backdrop is shown while waiting
const WAIT_MS = 1000
// The hole is slightly larger than the part
const HOLE_PAD = 6
const ARROW = 12
const BACKDROP = "rgba(0, 0, 0, 0.5)"

const findTarget = (target: string): HTMLElement | null => {
    const el = document.querySelector<HTMLElement>(`[data-tour="${CSS.escape(target)}"]`)
    if (!el) { return null }
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 ? el : null
}

type Rect = { x: number, y: number, width: number, height: number }

/** The step that normally follows index in list (skipOnly steps are skipped). -1 if none. */
const nextIndexIn = (list: readonly { skipOnly?: boolean }[], index: number) => list.findIndex((s, i) => i > index && !s.skipOnly)

const sameRect = (a: DOMRect | null, b: DOMRect | null) =>
    a === b || (!!a && !!b && a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height)

export const Tour = ({ steps, labels, onEnd, skipTo }: Props) => {
    const theme = useTheme()
    const wide = useMediaQuery(theme.breakpoints.up("sm"))
    const z = theme.zIndex.tooltip + 1
    // The caller rebuilds steps on every render, so they are read only when moving between steps
    const stepsRef = useRef(steps)
    const onEndRef = useRef(onEnd)
    useLayoutEffect(() => {
        stepsRef.current = steps
        onEndRef.current = onEnd
    })

    // The step we want to go to (dir is the direction to skip when the part is missing) and the step being shown (after the part is found)
    // depth: how many steps "Back" can go (history.current.length when the request was made)
    const [request, setRequest] = useState({ index: 0, dir: 1 as 1 | -1, depth: 0 })
    const [shown, setShown] = useState<{ index: number, el: HTMLElement | null } | null>(null)
    const [rect, setRect] = useState<DOMRect | null>(null)
    // Where "Back" goes (stack of shown step numbers; after jumping to another step with a button, it still goes back to where we came from)
    const history = useRef<number[]>([])
    // Arrived at the skipTo step by skipping (finish at that step)
    const [skipped, setSkipped] = useState(false)

    /** nextIndexIn over the latest steps (for effects and callbacks). */
    const nextIndex = (index: number) => nextIndexIn(stepsRef.current, index)

    useEffect(() => {
        const { index, dir } = request
        const list = stepsRef.current
        const step = list[index]
        if (!step) {
            onEndRef.current(true, false)
            return
        }
        setShown(null)
        step.enter?.()
        if (!step.target) {
            setShown({ index, el: null })
            return
        }
        const target = step.target
        let done = false
        const found = (el: HTMLElement) => {
            done = true
            el.scrollIntoView({ block: "nearest", inline: "nearest" })
            setRect(el.getBoundingClientRect())
            setShown({ index, el })
        }
        // Right after moving to another screen the previous screen remains, so wait one render before searching
        let observer: MutationObserver | null = null
        const raf = requestAnimationFrame(() => {
            const el = findTarget(target)
            if (el) { found(el); return }
            observer = new MutationObserver(() => {
                const el = findTarget(target)
                if (el && !done) { observer?.disconnect(); found(el) }
            })
            observer.observe(document.body, { childList: true, subtree: true, attributes: true })
        })
        // If the part is not visible, skip the step (to the next when going forward, to the one before when going back)
        const timer = setTimeout(() => {
            if (done) { return }
            done = true
            observer?.disconnect()
            if (dir < 0) {
                const prev = history.current.pop()
                if (prev !== undefined) { setRequest({ index: prev, dir: -1, depth: history.current.length }); return }
            }
            const nx = nextIndex(index)
            if (nx < 0) { onEndRef.current(true, false) } else { setRequest({ index: nx, dir: 1, depth: history.current.length }) }
        }, step.wait ?? WAIT_MS)
        return () => {
            done = true
            cancelAnimationFrame(raf)
            clearTimeout(timer)
            observer?.disconnect()
        }
    }, [request])

    // Follow the position of the pointed part (pane width changes, scroll, window size). Look it up again if a part with the same data-tour is recreated
    const shownEl = shown?.el ?? null
    const shownTarget = shown ? steps[shown.index]?.target : undefined
    useEffect(() => {
        if (!shownEl || !shownTarget) { return }
        let el = shownEl
        let raf = 0
        const tick = () => {
            if (!el.isConnected) { el = findTarget(shownTarget) ?? el }
            const r = el.getBoundingClientRect()
            setRect(prev => sameRect(prev, r) ? prev : r)
            raf = requestAnimationFrame(tick)
        }
        raf = requestAnimationFrame(tick)
        return () => cancelAnimationFrame(raf)
    }, [shownEl, shownTarget])

    const popperRef = useRef<{ update: () => void } | null>(null)
    const rectRef = useRef(rect)
    useLayoutEffect(() => {
        rectRef.current = rect
        popperRef.current?.update()
    }, [rect])
    const anchor = useMemo(() => ({ getBoundingClientRect: () => rectRef.current ?? new DOMRect() }), [])
    const [arrowEl, setArrowEl] = useState<HTMLElement | null>(null)

    const step = shown ? steps[shown.index] : undefined
    const atSkipTo = !!step && step.id === skipTo
    // A skipTo step reached by skipping ends there
    const ending = atSkipTo && skipped

    const go = useCallback((to: number) => {
        if (!shown) { return }
        history.current.push(shown.index)
        setRequest({ index: to, dir: 1, depth: history.current.length })
    }, [shown])
    const finish = useCallback(() => onEndRef.current(!skipped, skipped), [skipped])
    const next = useCallback(() => {
        if (!shown) { return }
        if (ending) { finish(); return }
        const nx = nextIndex(shown.index)
        if (nx < 0) { finish() } else { go(nx) }
    }, [shown, ending, finish, go])
    const runAction = useCallback((a: TourAction) => {
        if (a.end) { finish(); return }
        const to = a.to ? stepsRef.current.findIndex(s => s.id === a.to) : -1
        if (to >= 0) { go(to) } else { next() }
    }, [finish, go, next])
    const back = useCallback(() => {
        const prev = history.current.pop()
        if (prev !== undefined && !ending) { setRequest({ index: prev, dir: -1, depth: history.current.length }) }
    }, [ending])
    const skip = useCallback(() => {
        const to = skipTo ? stepsRef.current.findIndex(s => s.id === skipTo) : -1
        if (to < 0 || ending || atSkipTo) { onEndRef.current(false, true); return }
        setSkipped(true)
        history.current = []
        setRequest({ index: to, dir: 1, depth: 0 })
    }, [skipTo, ending, atSkipTo])

    // Progress is counted within the same group
    const group = step?.group
    const inGroup = group ? steps.filter(s => s.group === group && !s.skipOnly) : []
    const n = step ? inGroup.indexOf(step) + 1 : 0
    const last = !!shown && (ending || nextIndexIn(steps, shown.index) < 0)
    const canBack = request.depth > 0 && !ending
    const primary = step?.actions?.at(-1)

    // Right/Enter for next, Left for back, Esc for skip. Not passed on to the screen behind
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const action = e.key === "Escape" ? skip
                : e.key === "ArrowRight" || e.key === "Enter" ? (primary && !ending ? () => runAction(primary) : next)
                : e.key === "ArrowLeft" ? back
                : null
            if (!action) { return }
            e.preventDefault()
            e.stopPropagation()
            action()
        }
        window.addEventListener("keydown", onKey, true)
        return () => window.removeEventListener("keydown", onKey, true)
    }, [next, back, skip, primary, ending, runAction])

    const hole = shown?.el && rect
        ? { top: rect.top - HOLE_PAD, left: rect.left - HOLE_PAD, width: rect.width + HOLE_PAD * 2, height: rect.height + HOLE_PAD * 2 }
        : null

    // Hide the arrow when the bubble overlaps the part (a large part on a narrow screen), because the direction would no longer point at the part
    const overlapModifier = useMemo(() => ({
        name: "tourOverlap",
        enabled: true,
        phase: "afterWrite" as const,
        fn: ({ state }: { state: { elements: { popper: HTMLElement }, rects: { reference: Rect, popper: Rect }, modifiersData: { popperOffsets?: { x: number, y: number } } } }) => {
            const o = state.modifiersData.popperOffsets
            const r = state.rects.reference
            const p = state.rects.popper
            const overlap = !!o && o.x < r.x + r.width && o.x + p.width > r.x && o.y < r.y + r.height && o.y + p.height > r.y
            state.elements.popper.toggleAttribute("data-tour-overlap", overlap)
        },
    }), [])

    // The header showing what is explained is only for wide screens (narrow screens show only the progress at the bottom, as before)
    const band = wide && !!step?.heading
    const card = step && (
        <Paper
            elevation={8}
            role="dialog"
            aria-labelledby="tour-title"
            // Width is the large image (616px) plus side margins. A step with a large image uses this width even if the text is short. On narrow screens the image shrinks with the screen width.
            sx={{ position: "relative", maxWidth: "min(648px, calc(100vw - 16px))", width: step.image?.size === "large" ? 648 : undefined, p: 2, borderRadius: 3 }}
        >
            {hole && <Box component="span" className={band ? "tour-arrow tour-arrow-band" : "tour-arrow"} ref={setArrowEl} />}
            {band && (
                // Header showing what is explained (extends beyond the Paper padding. The arrow sticks out, so Paper does not clip with overflow; only the corners are matched)
                <Box sx={{
                    display: "flex", alignItems: "baseline", gap: 1, mx: -2, mt: -2, mb: 1.5, px: 2, py: 1,
                    bgcolor: "action.hover", borderBottom: 1, borderColor: "divider", borderTopLeftRadius: "inherit", borderTopRightRadius: "inherit",
                }}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700, flex: 1, minWidth: 0 }}>{step.heading}</Typography>
                    {n > 0 && <Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(labels.progress, { n, total: inGroup.length })}</Typography>}
                </Box>
            )}
            {step.image?.size === "large" && (
                // Decide the size first (so that the bubble does not move before and after loading)
                <Box component="img" src={step.image.src} alt="" aria-hidden width={616} height={280} sx={{ display: "block", width: "100%", height: "auto", borderRadius: 1.5, mb: 1.5 }} />
            )}
            <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1.5 }}>
                {step.image?.size === "small" && (
                    <Box component="img" src={step.image.src} alt="" aria-hidden width={192} height={144} sx={{ display: "block", flexShrink: 0, width: { xs: 96, sm: 192 }, height: "auto", borderRadius: 1 }} />
                )}
                <Box sx={{ minWidth: 0 }}>
                    <Typography id="tour-title" variant="subtitle1" sx={{ fontWeight: 700, mb: 0.5 }}>{step.title}</Typography>
                    <Typography variant="body2" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{step.body}</Typography>
                </Box>
            </Box>
            <Box sx={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 1, mt: 2 }}>
                {n > 0 && !band && (
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                        {FormatText(labels.progress, { n, total: inGroup.length })}
                    </Typography>
                )}
                <Box sx={{ flex: 1 }} />
                {step.extra && !ending && <Button size="small" color="inherit" onClick={() => runAction(step.extra!)}>{step.extra.label}</Button>}
                {/* A branching card (actions) is chosen with its buttons. "Skip" would be confusing next to them, so it is not shown (Esc still works) */}
                {!last && !atSkipTo && !step.actions && <Button size="small" color="inherit" onClick={skip}>{labels.skip}</Button>}
                {canBack && <Button size="small" onClick={back}>{labels.back}</Button>}
                {step.actions && !ending
                    ? step.actions.map((a, i, all) => i === all.length - 1
                        ? <Button key={`${step.id}:${i}`} size="small" variant="contained" disableElevation autoFocus onClick={() => runAction(a)}>{a.label}</Button>
                        : <Button key={`${step.id}:${i}`} size="small" onClick={() => runAction(a)}>{a.label}</Button>)
                    : (
                        <Button key={step.id} size="small" variant="contained" disableElevation autoFocus onClick={next}>
                            {last ? labels.done : labels.next}
                        </Button>
                    )}
            </Box>
        </Paper>
    )

    return (
        <>
            {/* Nothing but the bubble can be pressed. The whole screen is dimmed for the center card and while searching for a part */}
            <Box
                aria-hidden
                sx={{ position: "fixed", inset: 0, zIndex: z, bgcolor: hole ? "transparent" : BACKDROP }}
            />
            {hole && (
                <Box
                    aria-hidden
                    sx={{
                        position: "fixed",
                        zIndex: z,
                        ...hole,
                        borderRadius: 2,
                        boxShadow: `0 0 0 9999px ${BACKDROP}`,
                        outline: 2,
                        outlineStyle: "solid",
                        outlineColor: "primary.main",
                        pointerEvents: "none",
                        transition: "top .2s, left .2s, width .2s, height .2s",
                    }}
                />
            )}
            {!step && (
                <Box aria-hidden sx={{ position: "fixed", inset: 0, zIndex: z, display: "flex", alignItems: "center", justifyContent: "center" }}>
                    {/* Shown after a short wait, so that it does not flicker for steps whose part is found right away */}
                    <Fade in style={{ transitionDelay: "400ms" }}>
                        <CircularProgress size={28} sx={{ color: "common.white" }} />
                    </Fade>
                </Box>
            )}
            {step && !hole && (
                <Box sx={{ position: "fixed", inset: 0, zIndex: z, display: "flex", alignItems: "center", justifyContent: "center", p: 2 }}>
                    {card}
                </Box>
            )}
            {step && hole && (
                <Popper
                    open
                    anchorEl={anchor}
                    placement={step.placement ?? "bottom"}
                    popperRef={inst => { popperRef.current = inst }}
                    modifiers={[
                        { name: "offset", options: { offset: [0, HOLE_PAD + ARROW / 2 + 4] } },
                        // If it does not fit horizontally, go above or below. If it still does not fit (a part fills a narrow screen), place it over the part to keep it inside the screen
                        { name: "flip", options: { fallbackPlacements: ["bottom", "top", "left", "right"], padding: 8 } },
                        { name: "preventOverflow", options: { padding: 8, altAxis: true, tether: false } },
                        { name: "arrow", enabled: !!arrowEl, options: { element: arrowEl, padding: 12 } },
                        overlapModifier,
                    ]}
                    sx={{
                        zIndex: z,
                        "& .tour-arrow": { position: "absolute", width: ARROW, height: ARROW },
                        "& .tour-arrow::before": {
                            content: "\"\"", position: "absolute", inset: 0,
                            // The same background as Paper (in dark mode the elevation overlay color is put on background-image by --Paper-overlay; the arrow is inside Paper, so it inherits the variable)
                            bgcolor: "background.paper", backgroundImage: "var(--Paper-overlay)", transform: "rotate(45deg)",
                        },
                        "&[data-tour-overlap] .tour-arrow": { display: "none" },
                        // When shown below, the arrow attaches to the header above, so overlay the same color as the header
                        "&[data-popper-placement^='bottom'] .tour-arrow-band::before": {
                            backgroundImage: `linear-gradient(${theme.palette.action.hover}, ${theme.palette.action.hover}), var(--Paper-overlay)`,
                        },
                        "&[data-popper-placement^='bottom'] .tour-arrow": { top: -ARROW / 2 },
                        "&[data-popper-placement^='top'] .tour-arrow": { bottom: -ARROW / 2 },
                        "&[data-popper-placement^='right'] .tour-arrow": { left: -ARROW / 2 },
                        "&[data-popper-placement^='left'] .tour-arrow": { right: -ARROW / 2 },
                    }}
                >
                    {card}
                </Popper>
            )}
        </>
    )
}
