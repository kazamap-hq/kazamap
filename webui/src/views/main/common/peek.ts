import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react"

// Preview of a list row (map list, layer list). Hovering a row briefly shows it on the right map,
// and it stays while the cursor is on either the list or the right map. It stops if the cursor leaves both and does not come back shortly

/** From hovering a row until the preview starts (rows swept over are not previewed) */
export const PEEK_DELAY_MS = 300
/** From leaving both the list and the right map until the preview stops (stays while crossing the boundary) */
export const PEEK_LEAVE_MS = 400

/**
 * What is being previewed (the map side on the right; owned by MainView). Stops when it is no longer active (left the list or the preview state ended).
 * hold is called on entering the list or the right map, release on leaving
 */
export const usePeekHold = (active: boolean) => {
    const [uid, setUid] = useState<string | null>(null)
    if (!active && uid) { setUid(null) }
    const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
    const hold = useCallback(() => {
        if (leaveTimer.current) { clearTimeout(leaveTimer.current) }
        leaveTimer.current = null
    }, [])
    // Do not stop when leaving the browser (no relatedTarget), so it does not revert the moment the pointer leaves
    const release = useCallback((e?: { relatedTarget: EventTarget | null }) => {
        if (e && !e.relatedTarget) { return }
        hold()
        leaveTimer.current = setTimeout(() => setUid(null), PEEK_LEAVE_MS)
    }, [hold])
    useEffect(() => hold, [hold])
    // Also when leaving the browser through the header etc., drop the pending stop (a wait started when leaving the map frame used to expire outside and revert the preview)
    useEffect(() => {
        if (!uid) { return }
        const onOut = (e: globalThis.MouseEvent) => { if (!e.relatedTarget) { hold() } }
        document.addEventListener("mouseout", onOut)
        return () => document.removeEventListener("mouseout", onOut)
    }, [uid, hold])
    return { uid, set: setUid, hold, release }
}

/**
 * List side: after entering a row, waits and then notifies via onPeek. Leaving a row drops the pending one (rows at the edge passed over while sweeping,
 * and stopping on the search field outside the rows or the empty space below do not switch). When the pointer leaves the list (stop), onPeekLeave decides whether to stop (without it, stops at once)
 */
export const usePeekRows = (onPeek?: (uid: string | null) => void, onPeekLeave?: (e: MouseEvent) => void) => {
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
    const clear = useCallback(() => {
        if (timer.current) { clearTimeout(timer.current) }
        timer.current = null
    }, [])
    const later = useCallback((uid: string | null) => {
        clear()
        if (onPeek) { timer.current = setTimeout(() => onPeek(uid), PEEK_DELAY_MS) }
    }, [clear, onPeek])
    const stop = useCallback((e: MouseEvent) => {
        clear()
        if (onPeekLeave) { onPeekLeave(e) } else { onPeek?.(null) }
    }, [clear, onPeek, onPeekLeave])
    useEffect(() => clear, [clear])
    return { later, clear, stop }
}
