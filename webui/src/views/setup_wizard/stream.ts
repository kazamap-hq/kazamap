import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"

// Reads the SSE of setup (POST /setup) and of saving on the settings screen (PUT /setup) (progress.tsx and views/main/system_settings/review.tsx)

export interface StreamHandlers {
    onStatus: (status: Record<string, string>) => void
    /** The whole data of the done event (config, db_password_generated, etc.) */
    onDone: (done: AnyObject) => void
    /** data of the error event (e.g. running for a connection switch) */
    onError: (message?: string, data?: AnyObject) => void
    /** Progress of the blank basemaps built after applying, streamed after done (event: generated_basemaps of POST /setup) */
    onGeneratedBasemaps?: (data: AnyObject) => void
    /** Progress of the town blocks and lot numbers for the search box built after applying, streamed after done (event: geocode_places) */
    onGeocodePlaces?: (data: AnyObject) => void
    /** Result of adding the handed-over font zips, streamed once before done (event: fonts) */
    onFonts?: (data: AnyObject) => void
}

/**
 * Reads the SSE stream of `POST /api/setup` as it arrives and passes progress statuses to the handlers.
 *
 * Event format of the server (service/setup.ts):
 *   - `data: <status json>`            ... progress status per category (with all keys)
 *   - `event: done\ndata: {result,config}`  ... everything finished
 *   - `event: error\ndata: {result:false}`  ... failed (already rolled back on the server)
 *   - `event: generated_basemaps\ndata: {basemaps}` ... after done, progress until the chosen blank basemaps are built
 *   - `event: fonts\ndata: {fonts}` ... once before done, the result of adding the handed-over font zips
 *
 * `PUT /api/setup` (saving on the settings screen) streams the same status shape (no error event; the stream closes when it ends. done is sent only when
 * the auth type was switched to oidc or firebase, and its data is the first admin's setup right `{ first_admin_setup }`).
 * `POST /api/setup/db_switch` (switching the connection) has the same shape too (the path differs; the error data has running)
 */
export async function runSetupStream(payload: AnyObject, signal: AbortSignal, handlers: StreamHandlers, method: "POST" | "PUT" = "POST", path = "/api/setup"): Promise<void> {
    const res = await fetch(path, {
        method,
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload),
        signal,
    })

    // 503 when db, redis or app is missing, and the response is not SSE
    // A second request while a previous setup is running gets 409 with reason setup_in_progress in the body. The reason is passed on when present
    if (!res.ok || !res.body) {
        const reason = (await res.json().catch(() => undefined) as AnyObject | undefined)?.reason
        handlers.onError(typeof reason === "string" && reason ? reason : `HTTP ${res.status}`)
        return
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""

    for (;;) {
        const { done, value } = await reader.read()
        if (done) { break }
        buffer += decoder.decode(value, { stream: true })
        // SSE events are separated by a blank line (\n\n)
        let sep: number
        while ((sep = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, sep)
            buffer = buffer.slice(sep + 2)
            dispatchEvent(block, handlers)
        }
    }
}

/** Parses one SSE block (a set of event: and data: lines) and calls the handlers */
function dispatchEvent(block: string, handlers: StreamHandlers): void {
    let event = "message"
    const dataLines: string[] = []
    for (const line of block.split("\n")) {
        if (line.startsWith("event:")) { event = line.slice(6).trim() }
        else if (line.startsWith("data:")) { dataLines.push(line.slice(5).replace(/^ /, "")) }
    }
    const data = dataLines.join("\n")
    if (!data) { return }

    const parsed = _.parseJSON(data) as AnyObject | null
    switch (event) {
        case "done":
            handlers.onDone(parsed ?? {})
            break
        case "error":
            handlers.onError(undefined, parsed ?? undefined)
            break
        case "generated_basemaps":
            if (parsed) { handlers.onGeneratedBasemaps?.(parsed) }
            break
        case "geocode_places":
            if (parsed) { handlers.onGeocodePlaces?.(parsed) }
            break
        case "fonts":
            if (parsed) { handlers.onFonts?.(parsed) }
            break
        default:
            if (parsed && typeof parsed === "object") {
                handlers.onStatus(parsed as Record<string, string>)
            }
    }
}
