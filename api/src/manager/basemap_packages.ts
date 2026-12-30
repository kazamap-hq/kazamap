import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { buffer } from "node:stream/consumers"
import { BASEMAP_PACKAGE_MAX_BYTES, BasemapPackageFileUrl, CheckBasemapPackageTarget, ParseBasemapPackage } from "kazamap-shared/helpers/basemap_package"
import { IsAllowedScenarioUrl } from "kazamap-shared/ingest/scenarios"
import type { GeneratedBasemapDef, PrebuiltBasemapDef } from "kazamap-shared/plugin/types"
import type { BasemapPackage } from "kazamap-shared/types/basemap_package"
import type { FetchPolicy } from "@src/manager/ingest/safe_fetch"
import { FETCH_TIMEOUT_MS, FetchToFile } from "@src/manager/ingest/scenario_fetch"
import { GetImportConfig } from "@src/manager/ingest/store"

// Reads ready-made blank basemaps (a description and one PMTiles): downloaded from the place a pack names, or handed over by an administrator.
//
// SECURITY (basemap packages, SSRF): what is fetched comes from outside, and the PMTiles ends up being served without authentication.
// - The only URLs are the pack's prebuilt.url and the PMTiles next to it (the description gives a bare file name, never a URL). They go through SafeFetch,
//   which checks every redirect: https, no port, only the host of prebuilt.url (for github.com also the hosts its release files are redirected to), never a
//   private address, and import.url.deny_hosts applies.
// - The description must have the sha256 written in the pack. A description handed over by an administrator has nothing to be compared with: its sha256 of
//   the PMTiles only shows that the two files belong together.
// - The PMTiles itself (sha256, header, metadata) is checked by the tile-server on the bytes it is going to serve (tile-server basemap_check.ts).
// When changing: keep the sha256 comparison before the description is parsed.

/** A description or file that cannot be used. The message says why (shown to the administrator). */
export class BasemapPackageError extends Error {}

/** Hosts that github.com redirects release files to. */
const GITHUB_RELEASE_HOSTS = ["release-assets.githubusercontent.com", "objects.githubusercontent.com"]

const downloadPolicy = (url: string): FetchPolicy => {
    const host = new URL(url).hostname
    const hosts = host === "github.com" ? [host, ...GITHUB_RELEASE_HOSTS] : [host]
    return { allowHosts: [], denyHosts: GetImportConfig().url.deny_hosts, allowPrivate: null, allowHttp: false, extraCheck: u => IsAllowedScenarioUrl(u.toString(), hosts) }
}

/** Reads a description file, at most one byte over the limit (end is inclusive), so that a larger file is found without reading all of it. */
const readDescription = async (descriptionPath: string): Promise<string> => {
    const bytes = await buffer(createReadStream(descriptionPath, { end: BASEMAP_PACKAGE_MAX_BYTES }))
    if (bytes.length > BASEMAP_PACKAGE_MAX_BYTES) { throw new BasemapPackageError(`description: larger than ${BASEMAP_PACKAGE_MAX_BYTES} bytes`) }
    return bytes.toString("utf8")
}

/** Reads a description file and checks that it is for def and that the PMTiles has the size it says. */
export const ReadBasemapPackage = async (descriptionPath: string, def: GeneratedBasemapDef, pmtilesPath?: string): Promise<BasemapPackage> => {
    const parsed = ParseBasemapPackage(await readDescription(descriptionPath))
    if (!parsed.package) { throw new BasemapPackageError(`description: ${parsed.error}`) }
    const reason = CheckBasemapPackageTarget(parsed.package, def)
    if (reason) { throw new BasemapPackageError(reason) }
    if (pmtilesPath) {
        const { size } = await stat(pmtilesPath)
        if (size !== parsed.package.bytes) { throw new BasemapPackageError(`size: ${size} bytes, expected ${parsed.package.bytes}`) }
    }
    return parsed.package
}

/** Downloads a pack's ready-made basemap into dir. progress receives the ratio of the PMTiles received (0 to 1). */
export const DownloadBasemapPackage = async (
    def: GeneratedBasemapDef, prebuilt: PrebuiltBasemapDef, dir: string, options: { signal: AbortSignal, progress: (ratio: number) => void },
): Promise<{ package: BasemapPackage, pmtiles: string }> => {
    const policy = downloadPolicy(prebuilt.url)
    const fetchTo = (url: string, dest: string, maxBytes: number, onBytes?: (received: number) => void) => {
        const counter = { received: 0, maxBytes, onBytes: () => onBytes?.(counter.received) }
        return FetchToFile(url, dest, policy, counter, AbortSignal.any([options.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]), () => undefined)
    }
    const description = path.join(dir, "description.json")
    await fetchTo(prebuilt.url, description, BASEMAP_PACKAGE_MAX_BYTES)
    if (createHash("sha256").update(await readFile(description)).digest("hex") !== prebuilt.sha256) { throw new BasemapPackageError("description: sha256 differs from the pack") }
    const pkg = await ReadBasemapPackage(description, def)
    if (pkg.bytes !== prebuilt.bytes) { throw new BasemapPackageError(`description: ${pkg.bytes} bytes, the pack says ${prebuilt.bytes}`) }
    const pmtiles = path.join(dir, "basemap.pmtiles")
    await fetchTo(BasemapPackageFileUrl(prebuilt.url, pkg), pmtiles, pkg.bytes, received => options.progress(Math.min(1, received / pkg.bytes)))
    return { package: await ReadBasemapPackage(description, def, pmtiles), pmtiles }
}
