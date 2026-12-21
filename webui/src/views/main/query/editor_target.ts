import { useEffect, useSyncExternalStore } from "react"

// Target of "Insert into query" on the map: the query screen currently in front.
// Registered only while a QueryPanel is in front (SQL panel, query tab, the layer SQL edit dialog). When they overlap, the last
// registered one (the dialog) wins.
// Text goes to whichever of that screen's editor and memo field had the cursor last (to; the menu label switches between
// "Insert into query" and "Insert into memo").
// Map components read this directly instead of through props (the result map is in a different tree from the SQL panel).

export interface QueryInsertTarget {
    to: "query" | "memo"
    insert: (text: string) => void
}

const stack: QueryInsertTarget[] = []
const listeners = new Set<() => void>()
const emit = () => listeners.forEach(l => l())
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
const current = () => stack.at(-1) ?? null

/** Registers target as the insert target (not while null or enabled=false) */
export const useRegisterQueryEditor = (target: QueryInsertTarget | null, enabled: boolean) => {
    useEffect(() => {
        if (!target || !enabled) { return }
        stack.push(target)
        emit()
        return () => {
            const i = stack.lastIndexOf(target)
            if (i >= 0) { stack.splice(i, 1) }
            emit()
        }
    }, [target, enabled])
}

/** Current target, or null */
export const useActiveQueryEditor = () => useSyncExternalStore(subscribe, current)

/** Inserts at the textarea cursor (replacing a selection). Uses insertText so the textarea's undo (Ctrl+Z) works */
export const InsertIntoTextarea = (ta: HTMLTextAreaElement, text: string, setValue: (v: string) => void) => {
    ta.focus()
    if (document.execCommand("insertText", false, text)) { return }
    // Browsers without insertText get the value built by hand (undo does not work there)
    const { selectionStart: s, selectionEnd: e, value } = ta
    setValue(value.slice(0, s) + text + value.slice(e))
    requestAnimationFrame(() => ta.setSelectionRange(s + text.length, s + text.length))
}
