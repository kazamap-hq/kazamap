import { useSyncExternalStore } from "react"

// Files being sent for an import. Sending continues and the import happens even if the user leaves the screen that started it (import, raster, re-import of a table),
// so the progress and result after leaving are shown at the bottom right (sending_dock.tsx, placed in MainView).
// Kept apart from tus (upload.ts) because MainView reads it (tus is not loaded until the import screen is opened)

export interface ImportSending {
    key: number
    file: string
        /** 0 to 1 */
    progress: number
    state: { kind: "sending" } | { kind: "started", importId: string } | { kind: "failed", upload: boolean, message: string | null }
        /** The screen that started sending was left (shown at the bottom right; if not left, that screen shows the progress and result) */
    detached: boolean
}

let sendings: ImportSending[] = []
let nextKey = 0
const listeners = new Set<() => void>()
const update = (fn: (s: ImportSending[]) => ImportSending[]) => {
    sendings = fn(sendings)
    listeners.forEach(l => l())
}
const subscribe = (l: () => void) => {
    listeners.add(l)
    return () => { listeners.delete(l) }
}

/** Those being sent and those that finished after leaving */
export const useImportSendings = () => useSyncExternalStore(subscribe, () => sendings)

export const AddImportSending = (file: string) => {
    const key = nextKey++
    update(s => [...s, { key, file, progress: 0, state: { kind: "sending" }, detached: false }])
    return key
}

export const SetImportSendingProgress = (key: number, progress: number) =>
    update(s => s.map(x => x.key === key ? { ...x, progress } : x))

/** Finished. If the user is still on the screen that started it, remove it (that screen shows the result); if left, keep the result at the bottom right */
export const FinishImportSending = (key: number, state: Exclude<ImportSending["state"], { kind: "sending" }>) =>
    update(s => s.flatMap(x => x.key !== key ? [x] : x.detached ? [{ ...x, state }] : []))

/** The screen that started sending was left (unmount). What is being sent is shown at the bottom right */
export const DetachImportSendings = (keys: Iterable<number>) => {
    const set = new Set(keys)
    update(s => s.map(x => set.has(x.key) ? { ...x, detached: true } : x))
}

export const DismissImportSending = (key: number) => update(s => s.filter(x => x.key !== key))
