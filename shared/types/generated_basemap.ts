import type { BasemapPackage } from "./basemap_package"

// Types of the management endpoints for blank basemaps built from region masters.
// GET /system/generated_basemaps (list and state) and POST /system/generated_basemaps/:id/build (build or rebuild). Both are admin only.

/** Why a build is stale. definition: the pack's layer definition changed. master: the copy of the master changed. detail: the version of the source boundary scenario changed. days: the rows selected by date changed. */
export const GENERATED_STALE_REASONS = ["definition", "master", "detail", "days"] as const
export type GeneratedStaleReason = (typeof GENERATED_STALE_REASONS)[number]

/** The inputs of a build, compared with the current ones to decide whether it is stale (generated_basemaps.built_with, and built_with of a BasemapPackage). */
export interface GeneratedBuiltWith {
    /** sha256 of the layer definition (layers). */
    definition: string
    /** Master -> sha256 of its data file and the point in time of its source. */
    masters: Record<string, { sha256: string, as_of: string | null }>
    /** Source boundary scenario -> version. */
    details: Record<string, string>
    /** Layer -> date (for a layer without asOf, the master's today at build time). */
    days: Record<string, string>
}

/** Stage of a build. details: fetching the source boundaries. tiles: tile-server builds tiles. import: a ready-made basemap is put in place instead of building. */
export type GeneratedBuildStage = "details" | "tiles" | "import"

/** Step of the import stage (progress.step). downloading has a ratio; sending is the transfer to tile-server and its check. */
export type GeneratedImportStep = "downloading" | "sending"

/** Where the served version came from (generated_basemaps.origin). */
export interface GeneratedBasemapOrigin {
    /** built: from the masters here. prebuilt: downloaded from the place the pack names. file: handed over by an administrator (nothing vouches for its contents). */
    kind: "built" | "prebuilt" | "file"
    /** When and with what it was built (for prebuilt and file, by the kazamap that built it; ISO) */
    built_at: string
    generator: { kazamap: string, pack: { id: string, version: string } }
}

/** Progress of a build (for details, the essentials of RegionMasterDetailProgress of the boundary fetch; for tiles, the tile counts) */
export interface GeneratedBuildProgress {
    /** details: which scenario this is, the total, and the step (such as downloading). import: step only (GeneratedImportStep) */
    scenario?: string
    index?: number
    total?: number
    step?: string
    /**
     * Ratio of details (0 to 1; absent if unknown). When the fetch is split per range value (chunks), the overall ratio of download plus load
     * (finished count plus the ratio of the current one). For writing, merging and simplifying, the ratio of that step.
     */
    ratio?: number
    /**
     * When the details fetch is split per range value (prefecture, state, and so on): the name of each fetch (locale to text; null if it has none) and
     * the index of the current one (from 0; earlier ones are done, later ones are pending). Shown in the screen's "details" list.
     */
    chunks?: { labels: (Record<string, string> | null)[], index: number }
    /** The pair of merging and simplifying of details ("master/level"), and the zoom currently being simplified in simplifying */
    group?: string
    zoom?: number
    /** When the current step began (a combination of scenario, step, group and zoom; for tiles, the stage itself). ISO; used to show elapsed time. */
    step_started_at?: string
    /** tiles: tiles built and the total (the total is 0 until enumeration finishes) */
    tiles_done?: number
    tiles_total?: number
    /** tiles: estimated remaining seconds (from the speed of the last 5 minutes; absent until a minute of data has built up) */
    eta_seconds?: number
    /**
     * true when waiting behind another basemap (in the API queue before the boundaries are prepared, or in the tile-server queue at the tiles stage; both run one build at a time),
     * together with the name of the basemap being built first (locale to text).
     */
    queued?: boolean
    queued_after?: Record<string, string>
}

/** Why a build cannot start (known before the button is pressed) */
export type GeneratedBlockedReason = "master_not_loaded" | "scenario_not_found" | "tile_server_unavailable"

export interface GeneratedBasemapState {
    id: string
    label: Record<string, string>
    /** Style variants that become available together (such as a dark version; only the parent is built) */
    variants: { id: string, label: Record<string, string> }[]
    /** Pack that holds the definition */
    pack: string
    /** The version being served (null if nothing has been built yet) */
    built: {
        built_at: string
        tile_count: number
        bytes: number
        /** As-of date of the master when built (asOf of the attribution) */
        as_of: string | null
        /** Why it is stale (empty means up to date) */
        stale: GeneratedStaleReason[]
        /** null for versions recorded before origins were kept (built here) */
        origin: GeneratedBasemapOrigin | null
    } | null
    /** Building, or failed (null once finished) */
    build: {
        status: "building" | "error"
        stage: GeneratedBuildStage | null
        progress: GeneratedBuildProgress | null
        error: string | null
        started_at: string
        /** When the building job last responded (when it last wrote the row with progress or a heartbeat; ISO) */
        updated_at: string
    } | null
    /**
     * Estimates in seconds shown before pressing the button. details: refetching the source boundaries (excluding download time; a build refetches all stale groups,
     * not only those of this basemap, so this is their total). details_force: when "refetch the source boundaries too" is chosen (all groups). tiles: the previous duration (null the first time).
     */
    estimate: { details_seconds: number, details_force_seconds: number, tiles_seconds: number | null }
    blocked: GeneratedBlockedReason | null
    /** The ready-made version the pack names (null if there is none). available is false when import.scenario_fetch turns downloads off. */
    prebuilt: { bytes: number, available: boolean } | null
}

export interface GetGeneratedBasemapsResult {
    basemaps: GeneratedBasemapState[]
}

/**
 * Body of POST /system/generated_basemaps/:id/build. force refetches the source boundaries too. uploads are source boundary files placed with tus (/imports/uploads)
 * for closed networks (scenario to upload ids; names stay as the distributor named them). A scenario given here is read from the given files.
 */
export interface GeneratedBasemapBuildRequest {
    force?: boolean
    uploads?: Record<string, string[]>
}

/**
 * Body of POST /system/generated_basemaps/:id/import (puts a ready-made basemap in place instead of building it). source "prebuilt" downloads the one the pack
 * names. source "files" takes two files placed with tus (/imports/uploads): the description (BasemapPackage JSON) and the PMTiles.
 */
export type GeneratedBasemapImportRequest =
    | { source: "prebuilt" }
    | { source: "files", uploads: { description: string, pmtiles: string } }

/**
 * An item of generated_basemaps in the body of POST /setup: a blank basemap to prepare after applying. A bare id is built from the masters; source "prebuilt"
 * downloads the ready-made one the pack names.
 */
export type SetupGeneratedBasemap = string | { id: string, source: "prebuilt" }

/** GET /system/generated_basemaps/:id/package: the description of the served version, and where its PMTiles is. The two are what "files" above takes. */
export interface GetGeneratedBasemapPackageResult {
    package: BasemapPackage
    url: string
}

/** Files to be supplied for closed networks (GET /system/generated_basemaps/detail_files, per scenario) */
export interface RegionMasterDetailFileSet {
    scenario: string
    /** Scenario name (locale to text) */
    title: Record<string, string>
    /** Approximate total size (bytes) */
    approx_bytes: number
    /** Files to supply (names are the last part of the source URL) */
    files: { name: string, url: string }[]
    /**
     * Whole-extent files that can be supplied instead of files (for scenarios fetched per value, the file used when no range is chosen, such as the single nationwide N03 file). Empty if none.
     * A whole file is read at once and uses memory (see memory). Not present in the list for the search's town block and lot number data.
     */
    whole?: { name: string, url: string }[]
}

/** Memory recommended for the API environment when a whole file is read at once (the loading child process takes about 3.8 GiB for nationwide N03) */
export const WHOLE_FILE_RECOMMENDED_MEMORY_BYTES = 12 * 1024 ** 3

export interface GetRegionMasterDetailFilesResult {
    scenarios: RegionMasterDetailFileSet[]
    /** Memory of the API environment (the container limit, else the whole machine; null if unreadable) and the amount recommended for whole files (blank basemap list only) */
    memory?: { bytes: number | null, recommended_bytes: number }
}

/**
 * Progress while building (for the header's jobs and the setup apply screen). done: finished (a served version exists). error: failed
 * (error has the reason).
 */
/** A blank basemap whose latest build finished (shown in the header's job area until cleared) */
export interface GeneratedBasemapFinish {
    id: string
    label: Record<string, string>
    status: "done" | "error"
    error: string | null
    /** Finish time (ISO) */
    finished_at: string
}

export interface GeneratedBasemapProgress {
    id: string
    label: Record<string, string>
    status: "building" | "error" | "done"
    stage: GeneratedBuildStage | null
    progress: GeneratedBuildProgress | null
    error: string | null
    started_at: string | null
    /** When the building job last responded (ISO; null if not building) */
    updated_at: string | null
}
