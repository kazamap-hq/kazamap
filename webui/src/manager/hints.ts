import { useSyncExternalStore } from "react"

// Display state of hint and constraint notices (the "hints" and "constraints" settings). Kept only in this device's localStorage.
//   hint_mode:<kind>      "off" hides every notice of that kind (shown when absent)
//   hint_seen:<kind>:<id> a notice closed with "do not show again". Cleared when the setting of that kind is switched (so it is shown again).

export const HINT_KINDS = ["hint", "constraint"] as const
export type HintKind = typeof HINT_KINDS[number]

const MODE_PREFIX = "hint_mode:"
const SEEN_PREFIX = "hint_seen:"

const listeners = new Set<() => void>()
// Even where localStorage is unavailable (private mode and so on), the setting still applies for now
const memory = new Map<string, string>()
let version = 0
const emit = () => { version++; listeners.forEach(l => l()) }

const read = (key: string): string | null => {
    try { return localStorage.getItem(key) } catch { return memory.get(key) ?? null }
}
const write = (key: string, value: string | null) => {
    try {
        if (value === null) { localStorage.removeItem(key) } else { localStorage.setItem(key, value) }
    } catch { /* Even if saving fails, the memory below makes it apply */ }
    if (value === null) { memory.delete(key) } else { memory.set(key, value) }
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
const snapshot = () => version

/** Whether notices of this kind are shown. */
export const HintsEnabled = (kind: HintKind) => read(MODE_PREFIX + kind) !== "off"
/** Whether the notice was closed with "do not show again". */
export const HintDismissed = (kind: HintKind, id: string) => read(`${SEEN_PREFIX}${kind}:${id}`) === "1"

/** Records that the notice was closed with "do not show again". */
export const DismissHint = (kind: HintKind, id: string) => {
    write(`${SEEN_PREFIX}${kind}:${id}`, "1")
    emit()
}

/** Switches notices of a kind on or off. Closed records are cleared either way (on shows everything; off hides everything). */
export const SetHintsEnabled = (kind: HintKind, enabled: boolean) => {
    write(MODE_PREFIX + kind, enabled ? null : "off")
    const prefix = `${SEEN_PREFIX}${kind}:`
    const keys = new Set<string>(memory.keys())
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i)
            if (k) { keys.add(k) }
        }
    } catch { /* ignored */ }
    keys.forEach(k => { if (k.startsWith(prefix)) { write(k, null) } })
    emit()
}

/** Re-render trigger (HintsEnabled and HintDismissed return the current value on each read) */
export const useHintsVersion = () => useSyncExternalStore(subscribe, snapshot)
