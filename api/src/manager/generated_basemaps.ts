import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import path from "node:path"
import { Job, Queue, type Worker } from "bullmq"
import IORedis from "ioredis"
import _ from "ansuko"
import { First, GetSystemPrefix, GetSystemSchemaName, IsDbSwitchedError, Query, Rows, RunInDbGeneration, ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { CurrentRegions, GeneratedBasemapEntries, MasterOf, ScenarioOf } from "kazamap-shared/plugin/registry"
import { CheckGeneratedBasemapStyle, GENERATED_DETAIL_MINZOOM, GENERATED_SOURCE, GeneratedBasemapViews, GeneratedLayerZooms, MasterListLevels, type GeneratedBasemapDef, type LoadedPack } from "kazamap-shared/plugin/types"
import type {
    GeneratedBasemapFinish, GeneratedBasemapImportRequest, GeneratedBasemapOrigin, GeneratedBasemapProgress, GeneratedBasemapState, GeneratedBlockedReason, GeneratedBuildProgress, GeneratedBuildStage, GeneratedBuiltWith, GeneratedImportStep, GeneratedStaleReason, GetGeneratedBasemapPackageResult,
} from "kazamap-shared/types/generated_basemap"
import type { BasemapDefinition, GeneratedBasemapMark } from "kazamap-shared/types/map"
import type { AppConfig } from "kazamap-shared/types/setup"
import { ParseBasemapPackage } from "kazamap-shared/helpers/basemap_package"
import type { BasemapPackage } from "kazamap-shared/types/basemap_package"
import { BasemapPackageError, DownloadBasemapPackage, ReadBasemapPackage } from "@src/manager/basemap_packages"
import { NewBullMQConnection } from "@src/manager/bullmq"
import { PausableWorker } from "@src/manager/pausable_worker"
import { BuildVersion, RecordServerError } from "@src/manager/error_report"
import { IngestError } from "@src/manager/ingest/error"
import { GetImportConfig, IngestTempRoot } from "@src/manager/ingest/store"
import { ClaimUploads, UploadFilename } from "@src/manager/ingest/upload"
import { AppOrigin } from "@src/manager/public_url"
import {
    LoadRegionMasterDetails, MasterDaysChanged, RegionMasterDetailError, RegionMasterDetailEstimates, RegionMasterDetailGroups, type RegionMasterDetailProgress,
} from "@src/manager/region_master_details"
import { EnsureRegionMasters, MasterToday, PackDataDirs } from "@src/manager/region_masters"
import { GetTileBasemapBuild, GetTileBasemapFile, PostTileBasemapBuild, PutTileBasemapFile, TableLayerError, TileServerConfigured, type TileBasemapBuildRow } from "@src/manager/table_layer"

// Blank basemaps built from region masters.
// - Build: an admin presses build (POST /system/generated_basemaps/:id/build). An api BullMQ job (generated_basemap, one at a time)
//   fetches the source boundaries (LoadRegionMasterDetails: only outdated sets, or all with force), then calls tile-server's
//   POST /basemaps/:id/build (async) and polls until it finishes.
// - The record is the system schema table generated_basemaps. It keeps the served version separately from the one being built or the one
//   that failed, so the previous version keeps being served during a rebuild.
// - Import (POST /system/generated_basemaps/:id/import): instead of building, the same job puts a ready-made PMTiles in place, downloaded from the place the
//   pack names or handed over by an administrator (basemap_packages.ts). The recorded inputs are those of the package, so staleness works the same way.
//   GET /system/generated_basemaps/:id/package describes the served version so that it can be handed over to another kazamap.
// - Whether it is stale is decided by comparing the inputs recorded at build time (built_with: layer definition, master sha256, version
//   of each source boundary scenario, date of each layer) with the current ones. It is never rebuilt automatically.
// - Serving: GET /system/basemaps/:id/style.json puts the built PMTiles URL into the pack template's "kazamap" source; ?locale= switches
//   the language of names. The basemap list of GET /system/map includes only finished builds (with a stale marker).

/** Failure of a blank basemap build or request, with a reason code and an HTTP status. */
export class GeneratedBasemapError extends Error {
    constructor(public reason: string, public statusCode: number, message?: string) {
        super(message ?? reason)
    }
}

/** Interval of the heartbeat of a building row, and how long without one counts as stopped (api died or the job disappeared). */
const HEARTBEAT_MS = 30_000
const LOST_MS = 5 * 60_000
/** Interval for polling tile-server's status and for writing progress. */
const POLL_MS = 3000
/**
 * How long to keep waiting when the status cannot be read (no connection, or a tile-server 5xx). tile-server continues a build in
 * progress after a restart, so one failed poll must not fail the build (a 6-second tile-server stop once made us_blank fail with tile_server_unavailable).
 */
const POLL_GRACE_MS = 5 * 60_000
const PROGRESS_MS = 1000

interface Row {
    basemap_id: string
    tile_url: string | null
    built_with: GeneratedBuiltWith | null
    tile_count: string | null
    bytes: string | null
    tiles_elapsed_ms: string | null
    built_at: Date | null
    build_status: "building" | "error" | null
    build_stage: GeneratedBuildStage | null
    build_progress: GeneratedBuildProgress | null
    build_error: string | null
    build_force: boolean
    tile_job_uid: string | null
    build_started_at: Date | null
    /** When the latest build finished (success or failure); used by the header's job slot. */
    build_finished_at: Date | null
    stale_reasons: GeneratedStaleReason[] | null
    stale_key: string | null
    origin: GeneratedBasemapOrigin | null
    updated_at: Date
}

type Entry = { def: GeneratedBasemapDef, pack: LoadedPack }

const entries = (): Entry[] => GeneratedBasemapEntries(CurrentRegions() ?? undefined)
const entryOf = (id: string): Entry | null => entries().find(e => e.def.id === id) ?? null
const layerDay = (layer: GeneratedBasemapDef["layers"][number]): string => layer.asOf ?? MasterToday(layer.master)

const readRows = async (): Promise<Map<string, Row>> =>
    new Map((await Rows<Row>("SELECT * FROM $T{generated_basemaps}") ?? []).map(r => [r.basemap_id, r]))

/** Head of build_error when a build is considered stopped (we only stopped watching; reviveTileWatch restores it if tile-server is still building tiles). */
const LOST_PREFIX = "lost:"
const LOST_ERROR = `${LOST_PREFIX} the build stopped without finishing`
/** Interval for re-reading tile-server's job for lost rows (when it cannot be read; tile-server is not called on every status read). */
const REVIVE_RETRY_MS = 30_000

/** Basemap ids watched by this process (inside ProcessGeneratedBasemapBuild) -> count. */
const watching = new Map<string, number>()
/** When tile-server's job for a lost row could not be read (not retried for REVIVE_RETRY_MS). */
const reviveFailedAt = new Map<string, number>()

/**
 * Marks stalled builds (heartbeat older than LOST_MS) as error, when the status is read or a build is requested. Exceptions:
 * - A row watched by this process is alive, so it is excluded by raising updated_at. The heartbeat age is a wall-clock difference: if
 *   the host sleeps and the whole VM stops, it jumps by the stopped time right after waking, and if the status is read before the next
 *   heartbeat (every 30 seconds) the row would look stale (dev's us_blank became lost on every Mac sleep).
 * - A row in the tile stage (has tile_job_uid) asks tile-server for the job and keeps watching it if it is building or finished
 *   (reviveTileWatch). Rows already marked lost get the same treatment: even if the watching job is gone, tile-server's tile build
 *   continues, and a 6-hour us_blank must not be thrown away.
 * - If tile-server cannot be reached, the row becomes lost as before (a lost row is restored the next time it can be read).
 * - A row waiting in the api queue (behind another blank basemap; builds run one at a time) only has no heartbeat, so it is left alone.
 *   The ids of such basemaps are returned (shown as "waiting" on the screen). A row that has reached the tile stage (the watching job
 *   returned to the queue after an api restart) is still being built by tile-server, so it is not reported as waiting (reviveTileWatch
 *   picks up its progress); otherwise jp_blank and us_blank would each show as waiting for the other.
 */
const markLost = async (): Promise<Set<string>> => {
    const queued = await waitingIds()
    const tiles = new Set((await Rows<{ basemap_id: string }>(
        "SELECT basemap_id FROM $T{generated_basemaps} WHERE build_stage = 'tiles' AND tile_job_uid IS NOT NULL") ?? []).map(r => r.basemap_id))
    const waiting = new Set([...queued].filter(id => !tiles.has(id)))
    const mine = [...watching.keys(), ...waiting]
    if (mine.length > 0) {
        await Query({
            text: "UPDATE $T{generated_basemaps} SET updated_at = pg_catalog.clock_timestamp() WHERE build_status = 'building' AND basemap_id = ANY($1::text[])",
            values: [mine],
        })
    }
    const candidates = await Rows<Row>(
        `SELECT * FROM $T{generated_basemaps}
         WHERE build_stage = 'tiles' AND tile_job_uid IS NOT NULL AND NOT (basemap_id = ANY($2::text[]))
           AND ((build_status = 'building' AND updated_at < pg_catalog.clock_timestamp() - pg_catalog.make_interval(secs => $1))
                OR (build_status = 'error' AND pg_catalog.starts_with(build_error, $3)))`,
        [LOST_MS / 1000, mine, LOST_PREFIX]) ?? []
    for (const row of candidates) { await reviveTileWatch(row) }
    await Query({
        text: `UPDATE $T{generated_basemaps} SET build_status = 'error', build_error = $3, build_finished_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
               WHERE build_status = 'building' AND updated_at < pg_catalog.clock_timestamp() - pg_catalog.make_interval(secs => $1)
                 AND NOT (basemap_id = ANY($2::text[]))`,
        values: [LOST_MS / 1000, mine, LOST_ERROR],
    })
    return waiting
}

/** How long to wait when reading the queue before giving up (so reading the status does not hang with it). */
const QUEUE_READ_TIMEOUT_MS = 3000

/** Ids of basemaps waiting in the api queue (not yet taken by a worker). Empty if Redis is not configured or cannot be read. */
const waitingIds = async (): Promise<Set<string>> => {
    if (!RedisValidConfig()) { return new Set() }
    const read = async () => new Set((await queue().getJobs(["waiting", "prioritized", "delayed"], 0, 100, true)).flatMap(j => j?.data?.basemap_id ? [j.data.basemap_id] : []))
    return Promise.race([
        read().catch(() => new Set<string>()),
        new Promise<Set<string>>(resolve => setTimeout(() => resolve(new Set()), QUEUE_READ_TIMEOUT_MS).unref()),
    ])
}

/**
 * Progress of a row that is waiting (queued, plus the name of the basemap being built ahead of it). A row that is not waiting is returned
 * as it is. The one ahead is a building row that is not waiting (builds run one at a time).
 */
const queuedProgressOf = (row: Row | undefined, waiting: Set<string>, rows: Map<string, Row>): GeneratedBuildProgress | null => {
    if (!row || row.build_status !== "building" || !waiting.has(row.basemap_id)) { return row?.build_progress ?? null }
    const ahead = [...rows.values()].find(r => r.build_status === "building" && !waiting.has(r.basemap_id))
    const label = ahead ? entryOf(ahead.basemap_id)?.def.label ?? { en_US: ahead.basemap_id } : null
    return { queued: true, ...label ? { queued_after: label } : {} }
}

/**
 * Reads tile-server's job once for a tile-stage row nobody is watching (it looks stopped or was marked lost); one round of ProcessGeneratedBasemapBuild.
 * If it is building, the row goes back to building with progress written; if it finished, it is recorded; if it failed, the row becomes error.
 * The watching job is queued again (if Redis is available). If tile-server has no such job, tile_job_uid is cleared so it is not read again.
 * If it cannot be read, nothing is done (a row that is still building is marked lost by the caller, markLost).
 */
const reviveTileWatch = async (row: Row): Promise<void> => {
    const id = row.basemap_id
    const jobUid = row.tile_job_uid!
    const lost = row.build_status === "error"
    if (lost && Date.now() - (reviveFailedAt.get(id) ?? 0) < REVIVE_RETRY_MS) { return }
    let build: TileBasemapBuildRow | null
    try {
        build = await GetTileBasemapBuild(id, jobUid)
        reviveFailedAt.delete(id)
    } catch (e) {
        reviveFailedAt.set(id, Date.now())
        console.warn("[GENERATED_BASEMAP]", `could not read the tile build of ${id} to resume watching`, (e as Error)?.message)
        return
    }
    // Only rewrite rows that still point at the same tile-server job and look stopped or lost (a row requested again after the read is left alone).
    const sameRow = (uid: string) => `basemap_id = $1 AND tile_job_uid = ${uid} AND build_stage = 'tiles'
        AND (build_status = 'building' OR (build_status = 'error' AND pg_catalog.starts_with(build_error, '${LOST_PREFIX}')))`
    if (!build || build.status === "error") {
        await Query({
            text: build
                ? `UPDATE $T{generated_basemaps} SET build_status = 'error', build_error = $3, build_finished_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp() WHERE ${sameRow("$2")}`
                : `UPDATE $T{generated_basemaps} SET tile_job_uid = NULL WHERE ${sameRow("$2")}`,
            values: build ? [id, jobUid, `tile_build_failed: ${build.error_message ?? ""}`.slice(0, 2000)] : [id, jobUid],
        })
        return
    }
    const entry = entryOf(id)
    if (!entry) { return }
    const startedAt = row.build_progress?.step_started_at ? Date.parse(row.build_progress.step_started_at) : row.build_started_at?.getTime() ?? Date.now()
    if (build.status === "active") {
        await recordBuilt(id, build, builtHere(entry, currentBuiltWith(entry.def, await masterVersions()), startedAt), sameRow("$10"), jobUid)
        console.log("[GENERATED_BASEMAP]", `recorded the tile build of ${id} that finished while no one was watching`, jobUid)
        return
    }
    const progress: GeneratedBuildProgress = {
        tiles_done: Number(build.tiles_done ?? 0), tiles_total: Number(build.tiles_total ?? 0), step_started_at: new Date(startedAt).toISOString(),
    }
    const revived = await Rows(
        `UPDATE $T{generated_basemaps} SET build_status = 'building', build_error = NULL, build_progress = $3::jsonb, updated_at = pg_catalog.clock_timestamp()
         WHERE ${sameRow("$2")} RETURNING basemap_id`, [id, jobUid, JSON.stringify(progress)])
    if (_.isEmpty(revived)) { return }
    console.log("[GENERATED_BASEMAP]", `the tile build of ${id} is still running; watching it again`, jobUid)
    if (!RedisValidConfig()) { return }
    try {
        await StartGeneratedBasemapWorker()
        await queue().add("build", { basemap_id: id }, { jobId: `${id}-resume-${Date.now()}`, attempts: 1, removeOnComplete: { age: 60 * 60 }, removeOnFail: { age: 24 * 60 * 60 } })
    } catch (e) {
        // Even if it cannot be queued, each status read advances the row by one round here.
        console.warn("[GENERATED_BASEMAP]", `could not queue watching the tile build of ${id}`, (e as Error)?.message)
    }
}

/** Versions of this kazamap and of the pack (origin.generator of what is built here). */
const generatorOf = (pack: LoadedPack): GeneratedBasemapOrigin["generator"] =>
    ({ kazamap: BuildVersion().build, pack: { id: pack.manifest.id, version: pack.manifest.version } })

/** What is recorded with finished tiles. elapsedMs is the time the tiles took, used for the estimate of the next build (null for an import: the previous value stays). */
interface BuiltRecord { builtWith: GeneratedBuiltWith, origin: GeneratedBasemapOrigin, elapsedMs: number | null }

/** The record of tiles built here. */
const builtHere = (entry: Entry, builtWith: GeneratedBuiltWith, startedAt: number): BuiltRecord =>
    ({ builtWith, origin: { kind: "built", built_at: new Date().toISOString(), generator: generatorOf(entry.pack) }, elapsedMs: Date.now() - startedAt })

/**
 * Records the finished tiles (they become the served version and the building columns are cleared). where is the condition of the row to write ($1 = id; extra
 * values start at $10). Tiles built here are up to date; for an import the staleness is computed at the next read (no stale_key).
 */
const recordBuilt = async (id: string, build: TileBasemapBuildRow, { builtWith, origin, elapsedMs }: BuiltRecord, where = "basemap_id = $1", ...extra: unknown[]): Promise<void> => {
    const fresh = origin.kind === "built"
    await Query({
        text: `UPDATE $T{generated_basemaps} SET tile_url = $2, built_with = $3::jsonb, tile_count = $4, bytes = $5, tiles_elapsed_ms = COALESCE($6, tiles_elapsed_ms),
                   built_at = pg_catalog.clock_timestamp(), stale_reasons = $7::jsonb, stale_key = $8, origin = $9::jsonb,
                   build_status = NULL, build_stage = NULL, build_progress = NULL, build_error = NULL, build_force = false, tile_job_uid = NULL, build_started_at = NULL,
                   build_finished_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
               WHERE ${where}`,
        values: [id, build.tile_url, JSON.stringify(builtWith), Number(build.tile_count ?? 0), Number(build.bytes ?? 0), elapsedMs,
            fresh ? "[]" : null, fresh ? staleKey(builtWith, builtWith) : null, JSON.stringify(origin), ...extra],
    })
    console.log("[GENERATED_BASEMAP]", `${fresh ? "built" : "imported"} ${id}: ${build.tile_count} tiles, ${build.bytes} bytes`)
}

// ------------------------------------------------------------------ inputs and staleness

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

/** sha256 of the copied masters (master -> sha256; read once before checking staleness). */
const masterVersions = async (): Promise<Map<string, string>> =>
    new Map((await Rows<{ master_id: string, sha256: string }>("SELECT master_id, sha256 FROM $T{region_master_versions}") ?? []).map(r => [r.master_id, r.sha256]))

/** The current inputs (written to built_with when a build finishes; compared when checking staleness). */
const currentBuiltWith = (def: GeneratedBasemapDef, versions: Map<string, string>): GeneratedBuiltWith => {
    const masterIds = _.uniq(def.layers.map(l => l.master))
    return {
        definition: sha256(JSON.stringify(def.layers)),
        masters: Object.fromEntries(masterIds.map(id => [id, { sha256: versions.get(id) ?? "", as_of: MasterOf(id)?.source.asOf ?? null }])),
        details: Object.fromEntries(_.uniq(def.layers.flatMap(l => l.detail ? [l.detail.scenario] : [])).map(id => [id, ScenarioOf(id)?.version ?? ""])),
        days: Object.fromEntries(def.layers.map(l => [l.id, layerDay(l)])),
    }
}

/** Reasons for being stale (empty if up to date). A date change is not stale if the rows that would be chosen are the same. */
const staleReasons = async (def: GeneratedBasemapDef, built: GeneratedBuiltWith, now: GeneratedBuiltWith): Promise<GeneratedStaleReason[]> => {
    const reasons: GeneratedStaleReason[] = []
    if (now.definition !== built.definition) { reasons.push("definition") }
    // A master that is not loaded ("") cannot be compared; loading it changes stale_key, so it is compared then
    if (Object.entries(now.masters).some(([id, m]) => m.sha256 !== "" && built.masters[id]?.sha256 !== m.sha256)) { reasons.push("master") }
    if (!_.isEqual(now.details, built.details)) { reasons.push("detail") }
    if (!reasons.includes("definition")) {
        for (const layer of def.layers) {
            const from = built.days[layer.id]
            if (from && from !== now.days[layer.id] && await MasterDaysChanged(layer.master, [from], [now.days[layer.id]])) {
                reasons.push("days")
                break
            }
        }
    }
    return reasons
}

/** Key of the staleness cache (stale_key): the inputs at build time and the current inputs. */
const staleKey = (built: GeneratedBuiltWith, now: GeneratedBuiltWith) => sha256(JSON.stringify([built, now]))

/**
 * Reasons for being stale. If the build-time inputs and the current inputs match the cached key (stale_key), the recorded stale_reasons
 * are returned; otherwise they are computed and written back (so the DB comparison only happens when inputs change: pack update,
 * master replacement, or a date change). The write-back only applies while the served version is the same (same built_with).
 */
const staleOf = async (def: GeneratedBasemapDef, row: Row & { built_with: GeneratedBuiltWith }, versions: Map<string, string>): Promise<GeneratedStaleReason[]> => {
    const now = currentBuiltWith(def, versions)
    const key = staleKey(row.built_with, now)
    if (row.stale_key === key && row.stale_reasons) { return row.stale_reasons }
    const reasons = await staleReasons(def, row.built_with, now)
    await Query({
        text: "UPDATE $T{generated_basemaps} SET stale_reasons = $2::jsonb, stale_key = $3 WHERE basemap_id = $1 AND built_with = $4::jsonb",
        values: [def.id, JSON.stringify(reasons), key, JSON.stringify(row.built_with)],
    }).catch(e => console.warn("[GENERATED_BASEMAP]", "failed to save stale reasons", def.id, (e as Error)?.message))
    return reasons
}

/** The point in time of the masters at build time (the oldest one). */
const builtAsOf = (built: GeneratedBuiltWith | null): string | null => _.min(Object.values(built?.masters ?? {}).flatMap(m => m.as_of ? [m.as_of] : [])) ?? null

// ------------------------------------------------------------------ list and status (admin)

/** The basemaps the enabled packs can build, with each one's state and the estimate shown before pressing build (GET /system/generated_basemaps). */
export const GeneratedBasemapStates = async (): Promise<GeneratedBasemapState[]> => {
    const waiting = await markLost()
    const rows = await readRows()
    const versions = await masterVersions()
    let blocked: GeneratedBlockedReason | null = TileServerConfigured() ? null : "tile_server_unavailable"
    // A build refetches all outdated sets, so the estimate is the total for all of them.
    let details = { normal: 0, force: 0 }
    try {
        await EnsureRegionMasters()
        const sum = async (force: boolean) => _.sum((await RegionMasterDetailEstimates({ force })).map(e => e.seconds))
        details = { normal: await sum(false), force: await sum(true) }
    } catch (e) {
        if (!(e instanceof RegionMasterDetailError) || !["master_not_loaded", "scenario_not_found"].includes(e.reason)) { throw e }
        blocked ??= e.reason as GeneratedBlockedReason
    }
    const out: GeneratedBasemapState[] = []
    for (const { def, pack } of entries()) {
        const row = rows.get(def.id)
        out.push({
            id: def.id,
            label: def.label,
            variants: (def.variants ?? []).map(v => ({ id: v.id, label: v.label })),
            pack: pack.manifest.id,
            built: row?.tile_url && row.built_with && row.built_at ? {
                built_at: row.built_at.toISOString(),
                tile_count: Number(row.tile_count ?? 0),
                bytes: Number(row.bytes ?? 0),
                as_of: builtAsOf(row.built_with),
                stale: await staleOf(def, { ...row, built_with: row.built_with }, versions),
                origin: row.origin,
            } : null,
            build: row?.build_status && row.build_started_at ? {
                status: row.build_status,
                stage: row.build_stage,
                progress: queuedProgressOf(row, waiting, rows),
                error: row.build_error,
                started_at: row.build_started_at.toISOString(),
                updated_at: row.updated_at.toISOString(),
            } : null,
            estimate: {
                details_seconds: details.normal,
                details_force_seconds: details.force,
                tiles_seconds: row?.tiles_elapsed_ms ? Math.ceil(Number(row.tiles_elapsed_ms) / 1000) : null,
            },
            blocked,
            prebuilt: def.prebuilt ? { bytes: def.prebuilt.bytes, available: GetImportConfig().scenario_fetch } : null,
        })
    }
    return out
}

/** Sets the row to building (409 if it is already building). The first half of StartGeneratedBasemapBuild (golden tests call ProcessGeneratedBasemapBuild directly after this). */
export const ClaimGeneratedBasemapBuild = async (id: string, options: { force?: boolean, stage?: GeneratedBuildStage } = {}): Promise<void> => {
    if (!entryOf(id)) { throw new GeneratedBasemapError("not_found", 404) }
    if (!TileServerConfigured()) { throw new GeneratedBasemapError("tile_server_unavailable", 503) }
    await markLost()
    const started = await First<{ basemap_id: string }>(
        `INSERT INTO $T{generated_basemaps} (basemap_id, build_status, build_force, build_stage, build_started_at)
         VALUES ($1, 'building', $2, $3, pg_catalog.clock_timestamp())
         ON CONFLICT (basemap_id) DO UPDATE SET build_status = 'building', build_stage = EXCLUDED.build_stage, build_progress = NULL, build_error = NULL,
             build_force = EXCLUDED.build_force, tile_job_uid = NULL, build_started_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
         WHERE $T{generated_basemaps}.build_status IS DISTINCT FROM 'building'
         RETURNING basemap_id`,
        [id, !!options.force, options.stage ?? null],
    )
    if (!started) { throw new GeneratedBasemapError("building", 409) }
}

/** Names that cannot be used for an uploaded file (path separators, a leading dot, control characters). */
const badUploadName = (name: string) => path.basename(name) !== name || name.startsWith(".") || /[\\/\x00-\x1f]/.test(name) || name.length > 255

/**
 * Moves source boundary files uploaded with tus (for closed networks) into a work directory. Only scenarios the basemaps being built use
 * are accepted, and files keep the name they were uploaded with (the original distribution name; uploadedSources matches by name).
 * dir is removed when the job ends. check sees the files (in the order of uploads) before they are moved; if it throws, they stay uploaded.
 */
export const ClaimScenarioUploads = async (
    uploads: Record<string, string[]>, userUid: string | null, known: Set<string>, rootName = "generated_basemap_uploads",
    check?: (paths: string[]) => Promise<unknown>,
): Promise<{ dir: string, files: Record<string, string[]> }> => {
    const root = path.join(IngestTempRoot(), rootName)
    await mkdir(root, { recursive: true })
    const dir = await mkdtemp(path.join(root, "build-"))
    try {
        // Validate all scenarios first and then move once, so a failure midway does not leave only the files moved so far gone.
        const files: Record<string, string[]> = {}
        const claims: { id: string, uses: number, dest: string }[] = []
        for (const [i, [scenario, ids]] of Object.entries(uploads).entries()) {
            if (!known.has(scenario) || !Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === "string")) { throw new GeneratedBasemapError("invalid_uploads", 400, scenario) }
            // The scenario id is never used in a path (directories are numbered).
            const scenarioDir = path.join(dir, String(i))
            await mkdir(scenarioDir)
            const dests: string[] = []
            for (const id of _.uniq(ids)) {
                // The same file cannot be used for two scenarios (moving it removes it).
                if (claims.some(c => c.id === id)) { throw new GeneratedBasemapError("invalid_uploads", 400, id) }
                const name = await UploadFilename(id, userUid)
                if (!name) { throw new GeneratedBasemapError("upload_not_found", 404, id) }
                if (badUploadName(name) || dests.some(d => path.basename(d) === name)) { throw new GeneratedBasemapError("invalid_uploads", 400, name) }
                dests.push(path.join(scenarioDir, name))
                claims.push({ id, uses: 1, dest: dests[dests.length - 1] })
            }
            files[scenario] = dests
        }
        await ClaimUploads(claims, userUid, check)
        return { dir, files }
    } catch (e) {
        await rm(dir, { recursive: true, force: true })
        if (e instanceof IngestError) { throw new GeneratedBasemapError(e.reason, e.reason === "upload_not_found" ? 404 : 400, e.message) }
        throw e
    }
}

/**
 * Builds or rebuilds (POST /system/generated_basemaps/:id/build, and after the setup apply). 409 if it is already building. force also
 * refetches the source boundaries. uploads are source boundary files uploaded with tus for closed networks (scenario -> upload ids; owned by userUid).
 * The row is set to building before the job is queued (and set back to error if queueing fails).
 */
export const StartGeneratedBasemapBuild = async (id: string, options: { force?: boolean, uploads?: Record<string, string[]>, userUid?: string | null } = {}): Promise<void> => {
    if (!RedisValidConfig()) { throw new GeneratedBasemapError("queue_unavailable", 503) }
    if (!entryOf(id)) { throw new GeneratedBasemapError("not_found", 404) }
    const uploads = options.uploads && !_.isEmpty(options.uploads) ? options.uploads : null
    if (uploads) { await assertCanStart(id) }
    const claimed = uploads ? await ClaimScenarioUploads(uploads, options.userUid ?? null, new Set(RegionMasterDetailGroups().map(g => g.scenario))) : null
    await claimAndQueue(id, options, claimed ? { files: claimed.files, upload_dir: claimed.dir } : {})
}

/** Uploaded files are removed when moved, so 503 and 409, which can be known beforehand, are returned before moving (races are settled by ClaimGeneratedBasemapBuild). */
const assertCanStart = async (id: string): Promise<void> => {
    if (!TileServerConfigured()) { throw new GeneratedBasemapError("tile_server_unavailable", 503) }
    await markLost()
    if ((await readRows()).get(id)?.build_status === "building") { throw new GeneratedBasemapError("building", 409) }
}

/** Sets the row to building and queues the job. data.upload_dir is removed if that fails. */
const claimAndQueue = async (id: string, options: { force?: boolean, stage?: GeneratedBuildStage }, data: Omit<JobData, "basemap_id">): Promise<void> => {
    const dropUploads = async () => { if (data.upload_dir) { await rm(data.upload_dir, { recursive: true, force: true }) } }
    try {
        await ClaimGeneratedBasemapBuild(id, options)
    } catch (e) {
        await dropUploads()
        throw e
    }
    try {
        await StartGeneratedBasemapWorker()
        await queue().add("build", { basemap_id: id, ...data }, { jobId: `${id}-${Date.now()}`, attempts: 1, removeOnComplete: { age: 60 * 60 }, removeOnFail: { age: 24 * 60 * 60 } })
    } catch (e) {
        await dropUploads()
        await failBuild(id, `queue: ${(e as Error)?.message ?? e}`)
        throw e
    }
}

/** What an import job reads: the pack's ready-made basemap, or the two files handed over (paths in the job's upload_dir). */
export type GeneratedBasemapImportSource = { type: "prebuilt" } | { type: "files", description: string, pmtiles: string }

/** Validates the body of POST /system/generated_basemaps/:id/import. null when the shape is wrong. */
export const ParseGeneratedBasemapImport = (v: unknown): GeneratedBasemapImportRequest | null => {
    if (!_.isPlainObject(v)) { return null }
    const { source, uploads } = v as { source?: unknown, uploads?: unknown }
    if (source === "prebuilt") { return uploads === undefined ? { source } : null }
    if (source !== "files" || !_.isPlainObject(uploads)) { return null }
    const { description, pmtiles } = uploads as { description?: unknown, pmtiles?: unknown }
    return typeof description === "string" && typeof pmtiles === "string" ? { source, uploads: { description, pmtiles } } : null
}

/**
 * Puts a ready-made basemap in place (POST /system/generated_basemaps/:id/import). 409 while building. Handed-over files are read here as far as the
 * description, so a wrong pair is answered at once and stays uploaded. Downloads follow import.scenario_fetch.
 */
export const StartGeneratedBasemapImport = async (id: string, request: GeneratedBasemapImportRequest, userUid: string | null): Promise<void> => {
    if (!RedisValidConfig()) { throw new GeneratedBasemapError("queue_unavailable", 503) }
    const entry = entryOf(id)
    if (!entry) { throw new GeneratedBasemapError("not_found", 404) }
    if (request.source === "prebuilt") {
        assertPrebuilt(entry.def)
        await claimAndQueue(id, { stage: "import" }, { import: { type: "prebuilt" } })
        return
    }
    await assertCanStart(id)
    const { description, pmtiles } = request.uploads
    const claimed = await ClaimScenarioUploads({ description: [description], pmtiles: [pmtiles] }, userUid, new Set(["description", "pmtiles"]), "generated_basemap_uploads",
        async ([descriptionPath, pmtilesPath]) => {
            await ReadBasemapPackage(descriptionPath, entry.def, pmtilesPath).catch(e => { throw importError(e) })
        })
    await claimAndQueue(id, { stage: "import" }, { import: { type: "files", description: claimed.files.description[0], pmtiles: claimed.files.pmtiles[0] }, upload_dir: claimed.dir })
}

/** Most blank basemaps one setup prepares. */
const SETUP_GENERATED_MAX = 20

/** Reads generated_basemaps of POST /setup (SetupGeneratedBasemap[]). Items of another shape are dropped, and an id counts once. */
export const ReadSetupGeneratedBasemaps = (v: unknown): { id: string, prebuilt: boolean }[] =>
    _.uniqBy((Array.isArray(v) ? v as unknown[] : []).flatMap(item => {
        if (typeof item === "string") { return [{ id: item, prebuilt: false }] }
        const { id, source } = (_.isPlainObject(item) ? item : {}) as { id?: unknown, source?: unknown }
        return typeof id === "string" && source === "prebuilt" ? [{ id, prebuilt: true }] : []
    }), "id").slice(0, SETUP_GENERATED_MAX)

/** The pack's ready-made basemap, if it has one and downloads are allowed. */
const assertPrebuilt = (def: GeneratedBasemapDef): NonNullable<GeneratedBasemapDef["prebuilt"]> => {
    if (!def.prebuilt) { throw new GeneratedBasemapError("no_prebuilt", 404) }
    if (!GetImportConfig().scenario_fetch) { throw new GeneratedBasemapError("scenario_fetch_disabled", 403) }
    return def.prebuilt
}

/** Failures of reading or fetching a package, with their reason. Anything else is returned as it is. */
const importError = (e: unknown): unknown =>
    e instanceof BasemapPackageError ? new GeneratedBasemapError("invalid_package", 422, `invalid_package: ${e.message}`)
        : e instanceof IngestError ? new GeneratedBasemapError(e.reason, 502, `${e.reason}: ${e.message}`)
            : e

/**
 * The description of the served version (GET /system/generated_basemaps/:id/package). For an imported one, built_at and generator stay those of the kazamap
 * that built it. 409 if the tile-server serves something other than what is recorded here (a build finished in between).
 */
export const GeneratedBasemapPackage = async (id: string): Promise<GetGeneratedBasemapPackageResult> => {
    const entry = entryOf(id)
    if (!entry) { throw new GeneratedBasemapError("not_found", 404) }
    const row = (await readRows()).get(id)
    if (!row?.tile_url || !row.built_with || !row.built_at) { throw new GeneratedBasemapError("not_built", 404) }
    const file = await GetTileBasemapFile(id)
    if (!file) { throw new GeneratedBasemapError("not_built", 404) }
    if (file.bytes !== Number(row.bytes) || file.tile_count !== Number(row.tile_count)) { throw new GeneratedBasemapError("basemap_changed", 409) }
    const pkg: BasemapPackage = {
        format: "kazamap-basemap", version: 1, basemap_id: id, file: `${id}.pmtiles`,
        sha256: file.sha256, bytes: file.bytes, tile_count: file.tile_count, min_zoom: file.min_zoom, max_zoom: file.max_zoom, layers: file.layers,
        built_with: row.built_with,
        built_at: row.origin?.built_at ?? row.built_at.toISOString(),
        attribution: entry.def.attribution,
        generator: row.origin?.generator ?? generatorOf(entry.pack),
    }
    // Checked with the reader's own rules, so a description that no kazamap would accept is never handed out.
    const parsed = ParseBasemapPackage(JSON.stringify(pkg))
    if (!parsed.package) { throw new GeneratedBasemapError("package_unavailable", 409, `package_unavailable: ${parsed.error}`) }
    return { package: parsed.package, url: pmtilesUrl(row.tile_url) }
}

/**
 * Progress of builds in flight (the header's job slot: only basemaps being built; the setup apply screen: the ones queued).
 * With ids, only those (a missing row or definition is an error); without, only the ones being built.
 */
export const GeneratedBasemapProgresses = async (ids?: readonly string[]): Promise<GeneratedBasemapProgress[]> => {
    const waiting = await markLost()
    const rows = await readRows()
    const defs = new Map(entries().map(e => [e.def.id, e.def]))
    const progressOf = (id: string): GeneratedBasemapProgress => {
        const row = rows.get(id)
        const status = row?.build_status ?? (row?.tile_url ? "done" : "error")
        return {
            id,
            label: defs.get(id)?.label ?? {},
            status,
            stage: row?.build_stage ?? null,
            progress: queuedProgressOf(row, waiting, rows),
            error: status === "error" ? row?.build_error ?? "not_found" : null,
            started_at: row?.build_started_at?.toISOString() ?? null,
            updated_at: status === "building" ? row?.updated_at?.toISOString() ?? null : null,
        }
    }
    return ids
        ? ids.map(progressOf)
        : [...defs.keys()].filter(id => rows.get(id)?.build_status === "building").map(progressOf)
}

/**
 * Blank basemaps whose latest build finished (success or failure); shown until the header's job slot clears them. Ones still building
 * and ones removed from the pack are excluded.
 */
export const GeneratedBasemapFinished = async (): Promise<GeneratedBasemapFinish[]> => {
    const rows = await readRows()
    return entries().flatMap(({ def }) => {
        const row = rows.get(def.id)
        if (!row?.build_finished_at || row.build_status === "building") { return [] }
        const error = row.build_status === "error"
        return [{ id: def.id, label: def.label, status: error ? "error" : "done", error: error ? row.build_error ?? "error" : null, finished_at: row.build_finished_at.toISOString() } satisfies GeneratedBasemapFinish]
    })
}

// ------------------------------------------------------------------ jobs

/** Name of the basemap being built ahead of a waiting one (tile-server's basemap_id -> label in the pack definition; the id itself if unknown). */
const aheadLabel = (basemapId: string | null | undefined): { queued_after?: Record<string, string> } => {
    if (!basemapId) { return {} }
    return { queued_after: entries().find(e => e.def.id === basemapId)?.def.label ?? { en_US: basemapId } }
}

const failBuild = (id: string, message: string) => Query({
    text: `UPDATE $T{generated_basemaps} SET build_status = 'error', build_error = $2, build_finished_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
           WHERE basemap_id = $1 AND build_status = 'building'`,
    values: [id, message.slice(0, 2000)],
})

const setProgress = (id: string, stage: GeneratedBuildStage, progress: GeneratedBuildProgress | null, jobUid?: string) => Query({
    text: `UPDATE $T{generated_basemaps} SET build_stage = $2, build_progress = $3::jsonb, tile_job_uid = COALESCE($4, tile_job_uid), updated_at = pg_catalog.clock_timestamp()
           WHERE basemap_id = $1 AND build_status = 'building'`,
    values: [id, stage, progress ? JSON.stringify(progress) : null, jobUid ?? null],
})

/**
 * Progress of fetching the source boundaries -> the summary shown on screen. The ratio is only given when it can be known from bytes
 * fetched, rows read or the number of steps. When values are fetched per range (chunk), each chunk is split into download (first half)
 * and read (second half) and combined with the number of finished chunks, so the ratio does not drop back to 0 on every chunk.
 */
export const DetailProgress = (p: RegionMasterDetailProgress, stepStartedAt: string): GeneratedBuildProgress => {
    const i = p.import
    const part = i?.total_bytes && i.processed_bytes !== undefined ? i.processed_bytes / i.total_bytes
        : i?.total_rows && i.processed_rows !== null ? i.processed_rows / i.total_rows
        : p.step?.total ? p.step.done / p.step.total : undefined
    const chunk = p.chunk && (p.stage === "downloading" || p.stage === "reading") ? p.chunk : undefined
    const ratio = chunk
        ? (chunk.index + (p.stage === "downloading" ? 0 : 0.5) + Math.min(1, part ?? 0) / 2) / chunk.labels.length
        : part
    const zoom = p.stage === "simplifying" && p.step && p.step.done < p.step.total ? GENERATED_DETAIL_MINZOOM + p.step.done : undefined
    return {
        scenario: p.scenario, index: p.index, total: p.total, step: p.stage,
        ...ratio !== undefined ? { ratio: Math.min(1, ratio) } : {},
        ...chunk && chunk.labels.length > 1 ? { chunks: { labels: chunk.labels, index: chunk.index } } : {},
        ...p.group ? { group: p.group } : {},
        ...zoom !== undefined ? { zoom } : {},
        step_started_at: stepStartedAt,
    }
}

/** Key that tells when the step changes (scenario, stage, group, zoom; chunks per range value count as one step). */
const detailStepKey = (p: RegionMasterDetailProgress): string =>
    [p.scenario, p.stage === "downloading" || p.stage === "reading" ? "fetch" : p.stage, p.group ?? "", p.stage === "simplifying" ? p.step?.done ?? "" : ""].join("|")

/** Body sent to tile-server, built by the api from the pack definition. day is the layer's asOf or the master's today. */
export const GeneratedBasemapRequest = (def: GeneratedBasemapDef, pack: LoadedPack): Record<string, unknown> => ({
    schema: GetSystemSchemaName(),
    prefix: GetSystemPrefix() ?? "",
    name_locale: pack.manifest.recommended?.locale ?? "en_US",
    layers: def.layers.map(l => {
        const z = GeneratedLayerZooms(l)
        return {
            id: l.id, kind: l.kind, master: l.master, levels: MasterListLevels(l), day: layerDay(l), minzoom: z.minzoom, maxzoom: z.maxzoom,
            detail: l.detail && z.detailMinzoom !== null ? { source: l.detail.scenario, minzoom: z.detailMinzoom } : null,
        }
    }),
    destination: null,
})

const TILE_REJECTED: Record<string, string> = {
    basemap_source_unreadable: "source_unreadable",
    basemap_build_running: "tile_build_running",
    basemap_build_busy: "tile_build_running",
}

/** Record of the number of tiles for the remaining-time estimate (time and tiles done). */
export interface TileSample { at: number, done: number }
/** Width of the window used for the rate (the latest 5 minutes) and the shortest width before an estimate is shown (1 minute). */
const ETA_WINDOW_MS = 5 * 60_000
const ETA_MIN_SPAN_MS = 60_000

/**
 * Estimated remaining seconds of the tile stage. Tiles done progress faster in the first half (empty tiles are skipped and inner-only
 * tiles are reused), so the remaining count is divided by the rate of the latest 5 minutes, not the overall average.
 * Adds the current sample to samples and drops samples older than 5 minutes. null until a minute of samples has accumulated, and when no progress is made.
 */
export const TilesEtaSeconds = (samples: TileSample[], now: TileSample, total: number): number | null => {
    samples.push(now)
    while (samples.length > 2 && now.at - samples[1].at >= ETA_WINDOW_MS) { samples.shift() }
    const first = samples[0]
    const span = now.at - first.at
    const rate = span > 0 ? (now.done - first.done) / span : 0
    if (span < ETA_MIN_SPAN_MS || rate <= 0 || total <= 0) { return null }
    return Math.ceil(Math.max(0, total - now.done) / rate / 1000)
}

/** Fetches the source boundaries (refetches outdated sets). The elapsed time of a step is counted from when the step changed. */
const fetchDetails = async (id: string, row: Row, signal: AbortSignal, files?: Record<string, string[]>): Promise<void> => {
    await setProgress(id, "details", null)
    let lastAt = 0
    let step = { key: "", startedAt: "" }
    await LoadRegionMasterDetails({
        force: row.build_force,
        ...files ? { files } : {},
        signal,
        progress: p => {
            // Detect a step change before throttling.
            const key = detailStepKey(p)
            const changed = key !== step.key
            if (changed) { step = { key, startedAt: new Date().toISOString() } }
            if (!changed && Date.now() - lastAt < PROGRESS_MS) { return }
            lastAt = Date.now()
            void setProgress(id, "details", DetailProgress(p, step.startedAt)).catch(() => undefined)
        },
    })
    signal.throwIfAborted()
}

/**
 * Runs the body of a job on a building row, with a heartbeat, and sets the row to error if it fails. Does not throw.
 * It runs under the DB generation it started with: no connection is borrowed while files are downloaded or tile-server is polled, so a switch of the
 * DB connection does not wait for it, and the job must not go on to write into the new DB. The row is left as it is (markLost: a row in the
 * tile stage is watched again, any other becomes error).
 */
const runJob = (id: string, f: (entry: Entry, row: Row) => Promise<void>): Promise<void> => RunInDbGeneration(async () => {
    const heartbeat = setInterval(() => {
        void Query({ text: "UPDATE $T{generated_basemaps} SET updated_at = pg_catalog.clock_timestamp() WHERE basemap_id = $1 AND build_status = 'building'", values: [id] })
            .catch(e => console.warn("[GENERATED_BASEMAP]", "heartbeat failed", id, (e as Error)?.message))
    }, HEARTBEAT_MS)
    heartbeat.unref()
    watching.set(id, (watching.get(id) ?? 0) + 1)
    try {
        const entry = entryOf(id)
        if (!entry) { throw new GeneratedBasemapError("not_found", 404) }
        const row = (await readRows()).get(id)
        if (row?.build_status !== "building") { return }
        await f(entry, row)
    } catch (e) {
        if (IsDbSwitchedError(e)) {
            console.warn("[GENERATED_BASEMAP]", `stopped ${id}: the database connection was changed`)
            return
        }
        const message = e instanceof RegionMasterDetailError ? `${e.reason}: ${e.message}` : (e as Error)?.message ?? String(e)
        console.error("[GENERATED_BASEMAP]", "build failed", id, message)
        await failBuild(id, message).catch(() => undefined)
        if (!(e instanceof GeneratedBasemapError) && !(e instanceof RegionMasterDetailError)) { void RecordServerError("worker", e as Error, null) }
    } finally {
        clearInterval(heartbeat)
        const n = (watching.get(id) ?? 1) - 1
        if (n > 0) { watching.set(id, n) } else { watching.delete(id) }
    }
})

/** The body of a build job: finishes a building row or sets it to error. Does not throw. */
export const ProcessGeneratedBasemapBuild = (id: string, signal: AbortSignal, files?: Record<string, string[]>): Promise<void> => runJob(id, async (entry, row) => {
    // If the api restarts during a build (dev watch, replacement), BullMQ runs the same job again. If the tile build requested from
    // tile-server is still running, keep watching that job instead of requesting again (which would be a 409; jp_blank once stopped
    // with basemap_build_running this way).
    // A build that finished while nobody was watching is also recorded without requesting again (a job requeued by reviveTileWatch).
    const resumed = row.build_stage === "tiles" && row.tile_job_uid
        ? await GetTileBasemapBuild(id, row.tile_job_uid).then(b => b?.status === "building" || b?.status === "active" ? row.tile_job_uid : null)
        : null
    if (!resumed) { await oneAtATime(id, signal, () => fetchDetails(id, row, signal, files)) }
    // Master and source boundary versions at the time tiles are requested (when resuming, the earlier request time is unknown, so the time the build finished is used).
    let builtAtStart = resumed ? null : currentBuiltWith(entry.def, await masterVersions())
    const startedAt = resumed && row.build_progress?.step_started_at ? Date.parse(row.build_progress.step_started_at) : Date.now()
    let tilesStartedAt = new Date(startedAt).toISOString()
    let jobUid = resumed
    if (jobUid) {
        console.log("[GENERATED_BASEMAP]", `resumed watching the tile build of ${id}`, jobUid)
    } else {
        const posted = await PostTileBasemapBuild(id, GeneratedBasemapRequest(entry.def, entry.pack))
        if ("running_job_uid" in posted) {
            // The previous request's tile build is still running in tile-server (for example the api lost track and set error, then requested again).
            // Keep watching that job instead of requesting again. The versions at request time are unknown, so, as when resuming above,
            // the versions at the time the build finished are recorded.
            jobUid = posted.running_job_uid
            builtAtStart = null
            console.log("[GENERATED_BASEMAP]", `adopted the running tile build of ${id}`, jobUid)
        } else if ("job_uid" in posted) {
            jobUid = posted.job_uid
        } else {
            throw new GeneratedBasemapError(TILE_REJECTED[posted.reason ?? ""] ?? "tile_server_error", 502, `${posted.reason ?? "tile-server"} (${posted.status})`)
        }
        await setProgress(id, "tiles", { tiles_done: 0, tiles_total: 0, step_started_at: tilesStartedAt }, jobUid)
    }
    const samples: TileSample[] = []
    let lastPolledAt = Date.now()
    for (;;) {
        await new Promise(resolve => setTimeout(resolve, POLL_MS))
        signal.throwIfAborted()
        let build: Awaited<ReturnType<typeof GetTileBasemapBuild>>
        try {
            build = await GetTileBasemapBuild(id, jobUid)
            lastPolledAt = Date.now()
        } catch (e) {
            const transient = e instanceof TableLayerError && (e.reason === "tile_server_unavailable" || e.reason === "tile_server_error")
            if (!transient || Date.now() - lastPolledAt >= POLL_GRACE_MS) { throw e }
            console.warn("[GENERATED_BASEMAP]", `could not read the tile build of ${id} (retrying)`, e.reason)
            continue
        }
        if (!build) { throw new GeneratedBasemapError("tile_build_lost", 502) }
        if (build.status === "building" && build.queued) {
            // Waiting behind another basemap in tile-server (builds run one at a time). The step's elapsed time is counted from when the build starts.
            tilesStartedAt = new Date().toISOString()
            await setProgress(id, "tiles", { tiles_done: 0, tiles_total: 0, step_started_at: tilesStartedAt, queued: true, ...aheadLabel(build.queued_after) })
            continue
        }
        if (build.status === "building") {
            const done = Number(build.tiles_done ?? 0), total = Number(build.tiles_total ?? 0)
            const eta = TilesEtaSeconds(samples, { at: Date.now(), done }, total)
            await setProgress(id, "tiles", { tiles_done: done, tiles_total: total, step_started_at: tilesStartedAt, ...eta !== null ? { eta_seconds: eta } : {} })
            continue
        }
        if (build.status === "error") { throw new GeneratedBasemapError("tile_build_failed", 502, `tile_build_failed: ${build.error_message ?? ""}`) }
        await recordBuilt(id, build, builtHere(entry, builtAtStart ?? currentBuiltWith(entry.def, await masterVersions()), startedAt))
        return
    }
})

/** The body of an import job: puts a ready-made basemap in place, or sets the row to error (the previous version keeps being served). Does not throw. */
export const ProcessGeneratedBasemapImport = (id: string, signal: AbortSignal, source: GeneratedBasemapImportSource): Promise<void> => runJob(id, async ({ def }) => {
    const stepStartedAt = new Map<GeneratedImportStep, string>()
    const report = (step: GeneratedImportStep, ratio?: number) => {
        if (!stepStartedAt.has(step)) { stepStartedAt.set(step, new Date().toISOString()) }
        return setProgress(id, "import", { step, ...ratio !== undefined ? { ratio } : {}, step_started_at: stepStartedAt.get(step) })
    }
    // One job per basemap runs at a time, so the directory is named after the basemap; what a stopped api left behind is removed first.
    const dir = path.join(IngestTempRoot(), "generated_basemap_downloads", id)
    try {
        let ready: { package: BasemapPackage, pmtiles: string }
        if (source.type === "prebuilt") {
            const prebuilt = assertPrebuilt(def)
            await rm(dir, { recursive: true, force: true })
            await mkdir(dir, { recursive: true })
            await report("downloading")
            let lastAt = 0
            ready = await DownloadBasemapPackage(def, prebuilt, dir, {
                signal,
                progress: ratio => {
                    if (Date.now() - lastAt < PROGRESS_MS) { return }
                    lastAt = Date.now()
                    void report("downloading", ratio).catch(() => undefined)
                },
            })
        } else {
            ready = { package: await ReadBasemapPackage(source.description, def, source.pmtiles), pmtiles: source.pmtiles }
        }
        signal.throwIfAborted()
        await report("sending")
        const pkg = ready.package
        const sent = await PutTileBasemapFile(id, _.pick(pkg, ["sha256", "bytes", "tile_count", "min_zoom", "max_zoom", "layers"]), ready.pmtiles, signal)
        if (!("job_uid" in sent)) {
            throw sent.reason === "basemap_file_invalid" ? new BasemapPackageError(sent.message ?? "the file was not accepted")
                : new GeneratedBasemapError(TILE_REJECTED[sent.reason ?? ""] ?? "tile_server_error", 502, `${sent.reason ?? "tile-server"} (${sent.status})`)
        }
        await recordBuilt(id, sent, {
            builtWith: pkg.built_with, elapsedMs: null,
            origin: { kind: source.type === "prebuilt" ? "prebuilt" : "file", built_at: pkg.built_at, generator: pkg.generator },
        })
    } catch (e) {
        throw importError(e)
    } finally {
        if (source.type === "prebuilt") { await rm(dir, { recursive: true, force: true }) }
    }
})

// ------------------------------------------------------------------ queue (separate from imports and exports; one at a time)

/** Name of the BullMQ queue for blank basemap builds. */
export const GENERATED_BASEMAP_QUEUE_NAME = "generated_basemap"
/**
 * Makes the preparation of source boundaries one at a time in this process (heavy fetch and read; tile-server builds tiles one at a time).
 * While waiting, progress shows the queue position (the name of the basemap being prepared). The jobs themselves run side by side
 * (the tile stage only watches), so other basemaps' progress does not stop.
 */
let detailsTail: Promise<void> = Promise.resolve()
let detailsHolder: string | null = null
const oneAtATime = async (id: string, signal: AbortSignal, f: () => Promise<void>): Promise<void> => {
    const before = detailsTail
    let release!: () => void
    detailsTail = new Promise<void>(resolve => { release = resolve })
    try {
        if (detailsHolder) {
            await setProgress(id, "details", { queued: true, ...aheadLabel(detailsHolder) })
        }
        await before
        signal.throwIfAborted()
        detailsHolder = id
        await f()
    } finally {
        if (detailsHolder === id) { detailsHolder = null }
        release()
    }
}

/** upload_dir is the directory the passed files were moved to (removed when the job ends). */
interface JobData { basemap_id: string, files?: Record<string, string[]>, import?: GeneratedBasemapImportSource, upload_dir?: string }

/** Ids of the basemaps being imported by this process. */
const importing = new Set<string>()

let connection: IORedis | undefined
let jobQueue: Queue<JobData> | undefined
let worker: Worker<JobData> | undefined

const queue = (): Queue<JobData> => {
    connection ??= NewBullMQConnection("GENERATED_BASEMAP_QUEUE")
    jobQueue ??= new Queue<JobData>(GENERATED_BASEMAP_QUEUE_NAME, { connection })
    return jobQueue
}

/** Number of jobs run at once (more than the number of blank basemaps; building is one at a time either way). */
const GENERATED_BASEMAP_JOBS = 8

/** Starts the worker (one per process, GENERATED_BASEMAP_JOBS in parallel). Does not start if the DB or Redis is not configured. */
export const StartGeneratedBasemapWorker = async (): Promise<boolean> => {
    if (!DBValidConfig() || !RedisValidConfig()) { return false }
    if (worker) { return true }
    queue()
    worker = new PausableWorker<JobData>(GENERATED_BASEMAP_QUEUE_NAME, async (job: Job<JobData>, _token, signal) => {
        const { basemap_id: id, import: source, files } = job.data
        // An import still running in this process was handed out again as stalled: a second one would remove the files the first is reading.
        if (source && importing.has(id)) { return }
        if (source) { importing.add(id) }
        const abort = signal ?? new AbortController().signal
        try {
            await (source ? ProcessGeneratedBasemapImport(id, abort, source) : ProcessGeneratedBasemapBuild(id, abort, files))
        } finally {
            if (source) { importing.delete(id) }
            if (job.data.upload_dir) { await rm(job.data.upload_dir, { recursive: true, force: true }) }
        }
    }, {
        connection: connection!,
        // Source boundary preparation is one at a time via oneAtATime and tile-server builds one at a time. Jobs only watch during the tile stage, so they run side by side
        // (with one, a job requested later waiting for its turn at tile-server kept the job watching the earlier basemap from running, and progress stopped).
        concurrency: GENERATED_BASEMAP_JOBS,
        // Every api restart makes a running job count as "stalled" and it fails once past the default (1 time). A rerun in the tile stage only
        // resumes watching (resumed in ProcessGeneratedBasemapBuild), so many are allowed (two dev api restarts once made us_blank fail
        // with "job stalled more than allowable limit").
        maxStalledCount: 20,
    })
    worker.on("failed", (job, err) => console.error("[GENERATED_BASEMAP]", "job failed", job?.id, err))
    return true
}

/** Stops this process's worker from taking new jobs (used when the DB connection target changes; same as PauseIngestWorker). A running one stops by itself (RunInDbGeneration). */
export const PauseGeneratedBasemapWorker = async (): Promise<void> => {
    await worker?.pause(true)
}

/** Lets the worker take jobs again. */
export const ResumeGeneratedBasemapWorker = (): void => {
    void worker?.resume()
}

/** Closes the worker, queue and Redis connection. */
export const CloseGeneratedBasemapQueue = async (): Promise<void> => {
    await worker?.close()
    await jobQueue?.close()
    await connection?.quit()
    worker = undefined
    jobQueue = undefined
    connection = undefined
}

// ------------------------------------------------------------------ serving (style and list)

const LOCALE_RE = /^[a-z]{2,3}_[A-Z]{2}$/
/** Reference to a name in the template (["get", "name"]). */
const isNameGet = (v: unknown): boolean => Array.isArray(v) && v.length === 2 && v[0] === "get" && v[1] === "name"

/** Rewrites ["get", "name"] in an expression to look at the screen language's name first (falling back to name in the pack's default language). */
const localizeNames = (v: unknown, locale: string): unknown => {
    if (isNameGet(v)) { return ["coalesce", ["get", `name_${locale}`], ["get", "name"]] }
    if (Array.isArray(v)) { return v.map(x => localizeNames(x, locale)) }
    if (_.isPlainObject(v)) { return _.mapValues(v as Record<string, unknown>, x => localizeNames(x, locale)) }
    return v
}

/**
 * URL of the built PMTiles. tile-server's tile_url is absolute for an output destination, or a path inside tile-server
 * (/basemaps/<id>/latest.pmtiles) for PMTILES_DIR. tile_server_endpoint points at tile-server's /tiles, so, as for map images
 * (MapTileEndpoint), the trailing /tiles is removed before appending. With the default /tiles this is /basemaps/<id>/latest.pmtiles on
 * the same origin as the screen (nginx and vite relay it to tile-server).
 */
const pmtilesUrl = (tileUrl: string): string => {
    if (/^https?:\/\//.test(tileUrl)) { return tileUrl }
    const endpoint = ((GetConfig<AppConfig>("app") || null)?.tile_server_endpoint || "/tiles").replace(/\/+$/, "").replace(/\/tiles$/, "")
    const url = `${endpoint}${tileUrl}`
    return /^https?:\/\//.test(url) ? url : `${AppOrigin() ?? ""}${url}`
}

/** URL of the style (the api on the same origin as the web UI; the reader adds ?locale=). */
const styleUrl = (id: string): string => `/api/system/basemaps/${encodeURIComponent(id)}/style.json`

const warned = new Set<string>()

/**
 * The style that is served (GET /system/basemaps/:id/style.json). null if the build is not finished, the definition is missing, or the
 * template cannot be read. The template is checked again before serving (CheckGeneratedBasemapStyle, the same check as when the pack is loaded).
 */
export const GeneratedBasemapStyle = async (id: string, locale: string | null): Promise<Record<string, unknown> | null> => {
    // id is the parent or one of its variants. The PMTiles and the record belong to the parent.
    const entry = entries().find(e => GeneratedBasemapViews(e.def).some(v => v.id === id))
    const view = entry && GeneratedBasemapViews(entry.def).find(v => v.id === id)
    if (!entry?.pack.dir || !view) { return null }
    const row = await First<{ tile_url: string | null }>("SELECT tile_url FROM $T{generated_basemaps} WHERE basemap_id = $1", [entry.def.id])
    if (!row?.tile_url) { return null }
    // The pack dir is relative to plugins.gen.ts (all_jp/jp and so on). Found the same way as masters: use the directory that has the template.
    const dir = PackDataDirs(entry.pack.dir).find(d => existsSync(path.join(d, view.style)))
    if (!dir) {
        if (!warned.has(id)) { warned.add(id); console.warn("[GENERATED_BASEMAP]", "style template not found", id, view.style) }
        return null
    }
    const buf = await readFile(path.join(dir, view.style))
    const raw = JSON.parse(buf.toString("utf8")) as unknown
    const styleFiles = await readdir(path.join(dir, "data/styles")).catch(() => [] as string[])
    const check = CheckGeneratedBasemapStyle(entry.pack.manifest.id, { style: view.style, layers: entry.def.layers }, buf.length, raw, styleFiles)
    if (check.error) {
        if (!warned.has(id)) { warned.add(id); console.warn("[GENERATED_BASEMAP]", "invalid style template", id, check.error) }
        return null
    }
    const style = raw as { sources: Record<string, Record<string, unknown>>, layers: Record<string, unknown>[] } & Record<string, unknown>
    style.sources[GENERATED_SOURCE] = { ...style.sources[GENERATED_SOURCE], url: `pmtiles://${pmtilesUrl(row.tile_url)}`, attribution: entry.def.attribution }
    if (locale && LOCALE_RE.test(locale)) {
        style.layers = style.layers.map(l => l?.source === GENERATED_SOURCE ? localizeNames(l, locale) as Record<string, unknown> : l)
    }
    return style
}

/** Definitions added to the basemap list of GET /system/map (finished builds only, with a stale marker). Empty if the DB cannot be read (the list itself is still returned). */
export const GeneratedBasemapDefinitions = async (): Promise<(BasemapDefinition & { generated: GeneratedBasemapMark })[]> => {
    const list = entries()
    if (!list.length || !DBValidConfig()) { return [] }
    let rows: Map<string, Row>
    let versions: Map<string, string>
    try {
        rows = await readRows()
        versions = await masterVersions()
    } catch (e) {
        console.warn("[GENERATED_BASEMAP]", "failed to read generated_basemaps", (e as Error)?.message)
        return []
    }
    const out: (BasemapDefinition & { generated: GeneratedBasemapMark })[] = []
    for (const { def } of list) {
        const row = rows.get(def.id)
        if (!row?.tile_url || !row.built_with) { continue }
        const stale = (await staleOf(def, { ...row, built_with: row.built_with }, versions).catch(() => [])).length > 0
        // Variants use the same PMTiles and the same stale marker, listed under their own ids.
        for (const v of GeneratedBasemapViews(def)) {
            out.push({
                id: v.id,
                label: v.label,
                type: "style",
                url: styleUrl(v.id),
                attribution: def.attribution,
                ...v.uses ? { uses: v.uses } : {},
                ...v.tone ? { tone: v.tone } : {},
                ...v.colors ? { colors: v.colors } : {},
                ...v.locales ? { locales: v.locales } : {},
                generated: { stale, as_of: builtAsOf(row.built_with) },
            })
        }
    }
    return out
}
