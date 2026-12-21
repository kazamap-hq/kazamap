// Version check between the web UI and the API: detects a stale browser tab calling a newer API and prompts a reload.
// The version is `version` in the repository root package.json (one number, since the web UI and API are deployed together).
// It is baked in at build time (API: esbuild define in bin/build.sh; web UI: define in vite.config.ts); dev runs (tsx, vite dev)
// have no version and skip the check.
// A mismatch in major or minor counts as incompatible; patch differences are ignored.

/** Response header carrying the API's version (set on every response; api/src/app.ts) */
export const BUILD_ID_HEADER = "X-Kazamap-Build"

/** The "1.2" of "1.2.3" (null if unparsable) */
const majorMinorOf = (version: string): string | null => {
    const m = /^v?(\d+)\.(\d+)/.exec(version.trim())
    return m ? `${Number(m[1])}.${Number(m[2])}` : null
}

/**
 * Whether the web UI and API versions match. Treated as compatible (no check) if either is missing (dev) or unparsable
 */
export const IsBuildCompatible = (webui: string | null | undefined, api: string | null | undefined): boolean => {
    if (!webui || !api) { return true }
    const w = majorMinorOf(webui)
    const a = majorMinorOf(api)
    if (w === null || a === null) { return true }
    return w === a
}
