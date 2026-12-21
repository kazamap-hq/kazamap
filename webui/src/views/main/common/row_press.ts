import { keyframes } from "@mui/material"
import { type MouseEvent, type PointerEvent, useEffect, useRef, useState } from "react"

// Select by long-pressing a list row (shared by the data list and the layer list: press = open, long press = select, like selecting photos on a phone).
// Selects after LONG_PRESS_MS from the press; cancelled if the pointer moves more than LONG_PRESS_MOVE_PX (scroll or drag).
// The fill starts at LONG_PRESS_FILL_DELAY_MS (so an ordinary click does not flash the row)

const LONG_PRESS_MS = 500
const LONG_PRESS_MOVE_PX = 8
const LONG_PRESS_FILL_DELAY_MS = 150
const pressFill = keyframes({ from: { transform: "scaleX(0)" }, to: { transform: "scaleX(1)" } })

/** sx that fills the row from the left during a long press (add to the row's ListItemButton) */
export const pressingSx = (pressing: boolean) => pressing ? {
    "&::after": {
        content: '""', position: "absolute", inset: 0, pointerEvents: "none", bgcolor: "action.selected",
        transformOrigin: "left", transform: "scaleX(0)",
        animation: `${pressFill} ${LONG_PRESS_MS - LONG_PRESS_FILL_DELAY_MS}ms linear ${LONG_PRESS_FILL_DELAY_MS}ms forwards`,
    },
} : {}

/** Stops text selection and the iOS callout on a long press */
export const noSelectSx = { userSelect: "none", WebkitTouchCallout: "none" } as const

/** Pressing the left marker (geometry marker, tag) selects / deselects. Hover turns it into a check (like Gmail icons). Contains .kz-face and .kz-check */
export const selectIconSx = {
    position: "relative", flexShrink: 0, borderRadius: "8px", cursor: "pointer",
    "& > .kz-check": { display: "none", position: "absolute", inset: 0, alignItems: "center", justifyContent: "center", color: "text.secondary" },
    "@media (hover: hover)": {
        "&:hover > .kz-face": { visibility: "hidden" },
        "&:hover > .kz-check": { display: "flex" },
    },
} as const

/**
 * How a row is pressed: long press = onSelect; while selecting, and Cmd/Ctrl + click = onSelect; other clicks = onOpen.
 * The returned handlers go on the row's ListItemButton. isTouchPress discards the contextmenu of a long press on a touch screen
 */
export const useRowPress = ({ selecting, onSelect, onOpen }: { selecting: boolean, onSelect: () => void, onOpen: () => void }) => {
    // fired marks that the click right after a long-press selection is discarded (touch screens may not send a click, so it is also reset on the next press)
    const press = useRef<{ timer: number, x: number, y: number, fired: boolean, touch: boolean } | null>(null)
    const [pressing, setPressing] = useState(false)
    const cancel = () => {
        if (press.current) { window.clearTimeout(press.current.timer) }
        setPressing(false)
    }
    useEffect(() => () => { if (press.current) { window.clearTimeout(press.current.timer) } }, [])
    const onPointerDown = (e: PointerEvent<HTMLElement>) => {
        cancel()
        if (e.button !== 0) { press.current = null; return }
        const touch = e.pointerType === "touch"
        const timer = window.setTimeout(() => {
            if (!press.current) { return }
            press.current.fired = true
            setPressing(false)
            onSelect()
        }, LONG_PRESS_MS)
        press.current = { timer, x: e.clientX, y: e.clientY, fired: false, touch }
        setPressing(true)
    }
    const onPointerMove = (e: PointerEvent<HTMLElement>) => {
        const p = press.current
        if (p && !p.fired && Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_MOVE_PX) { cancel() }
    }
    const onClick = (e: MouseEvent) => {
        if (press.current?.fired) {
            press.current = null
            return
        }
        if (selecting || e.metaKey || e.ctrlKey) {
            onSelect()
            return
        }
        onOpen()
    }
    return {
        pressing,
        isTouchPress: () => !!press.current?.touch,
        handlers: { onClick, onPointerDown, onPointerMove, onPointerUp: cancel, onPointerLeave: cancel, onPointerCancel: cancel },
    }
}

/** className of the left marker (to tell whether the marker was pressed) */
export const SELECT_ICON_CLASS = "kazamap-row-select"
