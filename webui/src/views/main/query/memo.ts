import { useSyncExternalStore } from "react"

// Query memo field (right of the editor in the SQL panel and query tab).
// Plain text that is never run. Kept only in this device's localStorage; every query screen shows the same one (and other open screens update at once).

const TEXT_KEY = "query_memo"
const OPEN_KEY = "query_memo_open"

// Still works for the session when localStorage is unavailable (private mode and so on)
const memory = new Map<string, string>()
const listeners = new Set<() => void>()

const read = (key: string): string | null => {
    try { return localStorage.getItem(key) ?? memory.get(key) ?? null } catch { return memory.get(key) ?? null }
}
const write = (key: string, value: string) => {
    memory.set(key, value)
    try { localStorage.setItem(key, value) } catch { /* keep it in memory when it cannot be stored */ }
    listeners.forEach(l => l())
}
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

// Created once here so the function stays stable in callers' dependency lists
const setText = (v: string) => write(TEXT_KEY, v)
const setOpen = (v: boolean) => write(OPEN_KEY, v ? "1" : "0")

export const useQueryMemo = () => {
    const text = useSyncExternalStore(subscribe, () => read(TEXT_KEY) ?? "")
    const open = useSyncExternalStore(subscribe, () => read(OPEN_KEY) === "1")
    return { text, setText, open, setOpen }
}
