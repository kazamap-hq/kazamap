export type { DialogAPI } from "./dialog"

// ---------------------------------------------------------------------------
// Singleton (set by the Provider)
// ---------------------------------------------------------------------------

import type { DialogAPI } from "./dialog"

let _api: DialogAPI | undefined

export function setDialogAPI(api: DialogAPI) {
    _api = api
}

/** Call from outside the Provider (event handlers, async code, etc.). */
export function getDialog(): DialogAPI {
    if (!_api) { throw new Error("DialogProvider not mounted") }
    return _api
}

/** Call from inside components (alias of getDialog). */
export function useDialog(): DialogAPI {
    return getDialog()
}
