import type { GeneratedBuiltWith } from "./generated_basemap"

/**
 * Description of a ready-made blank basemap: a JSON file that travels together with one PMTiles. The same two files are used for the ones a pack points at
 * (GeneratedBasemapDef.prebuilt), for files handed over in the web UI (closed networks), and for a basemap exported from another kazamap.
 * Validated by ParseBasemapPackage (shared/helpers/basemap_package.ts).
 */
export interface BasemapPackage {
    format: "kazamap-basemap"
    version: 1
    /** GeneratedBasemapDef.id (the parent's id; variants use the same PMTiles) */
    basemap_id: string
    /** Name of the PMTiles (no directory; it is next to this file) */
    file: string
    /** sha256 (lowercase hex) and size of the PMTiles */
    sha256: string
    bytes: number
    tile_count: number
    min_zoom: number
    max_zoom: number
    /** MVT layer names in the PMTiles */
    layers: string[]
    /** Inputs of the build. Copied to generated_basemaps.built_with, so the staleness marker works as if it had been built here */
    built_with: GeneratedBuiltWith
    /** When it was built (ISO 8601, UTC) */
    built_at: string
    /** Attribution at build time, for people who read this file. The web UI shows the attribution of the pack, not this one */
    attribution: string
    /** What built it */
    generator: { kazamap: string, pack: { id: string, version: string } }
}
