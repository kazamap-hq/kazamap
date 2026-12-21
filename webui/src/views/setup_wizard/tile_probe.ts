import type * as MapLibre from "maplibre-gl"

// Picks up the status of the tiles of the basemap preview.
// MapLibre treats a 404 tile as an empty tile and raises no error (the normal form for places without tiles), so a wrong URL or a place without tiles
// leaves the preview blank and silent. Only the raster tiles of the preview get kzprobe:// and are fetched here, so the status can be reported.
// The fetch shape and how failures are thrown are the same as kzt:// in tile_loading.ts (an AJAXError like MapLibre's makeFetchRequest; a 404 stays an empty tile).
// Like the user's browser, it fetches directly from here (the preview's promise). The prefix is not added to saved definitions.
// maplibre is not in the first setup bundle, so only its type is imported here; registration is done by RegisterTileProbe when the map is loaded.

const PREFIX = "kzprobe://"

/** Tile URL to give to the preview */
export const ProbeTileUrl = (url: string) => `${PREFIX}${url}`

type Listener = (status: number) => void
const listeners = new Set<Listener>()

/** Calls the listener with the status when a tile arrives or fails (0 for no connection or CORS). The return value removes it */
export const OnProbedTile = (listener: Listener): (() => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}

const notify = (status: number) => listeners.forEach(l => l(status))

let registered = false

/** Registers kzprobe:// with MapLibre (once, when the map is loaded) */
export const RegisterTileProbe = (lib: typeof MapLibre) => {
    if (registered) { return }
    registered = true
    const { AJAXError } = lib
    lib.addProtocol("kzprobe", async (params, abort) => {
        const url = params.url.slice(PREFIX.length)
        let res: Response
        try {
            res = await fetch(url, {
                method: params.method ?? "GET",
                headers: params.headers,
                credentials: params.credentials,
                cache: params.cache,
                referrerPolicy: params.referrerPolicy,
                signal: abort.signal,
            })
        } catch (e) {
            if (abort.signal.aborted) { throw e }
            notify(0)
            throw new AJAXError(0, e instanceof Error ? e.message : String(e), url, new Blob())
        }
        notify(res.status)
        if (!res.ok) {
            throw new AJAXError(res.status, res.statusText, url, await res.blob())
        }
        return {
            data: await res.arrayBuffer(),
            cacheControl: res.headers.get("Cache-Control"),
            expires: res.headers.get("Expires"),
            etag: res.headers.get("ETag") ?? undefined,
        }
    })
}
