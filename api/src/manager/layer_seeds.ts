import _ from "ansuko"
import { First, Query, Rows } from "kazamap-shared/helpers/db"
import type { AnyObject } from "kazamap-shared/types"
import type { LayerPmtilesJob, LayerSeedJob } from "kazamap-shared/types/layers"
import { GetTileLayerJob, GetTileMapJob } from "./table_layer"

// Records of seed and PMTiles export jobs. Both run on the tile server (tile_seeds, pmtiles_exports), which does not know
// users, so the API remembers who requested which layer (or map).
// No state is kept here: each list reads the jobs from the tile server.

/** Owner of a record: a layer or a map (map rows have a NULL layer_uid). */
export type SeedOwner = { layerUid: string } | { mapUid: string }

const ownerColumn = (owner: SeedOwner) => "mapUid" in owner ? "map_uid" : "layer_uid"
const ownerUid = (owner: SeedOwner) => "mapUid" in owner ? owner.mapUid : owner.layerUid
const ownerJob = (owner: SeedOwner, jobUid: string) => "mapUid" in owner ? GetTileMapJob(owner.mapUid, jobUid) : GetTileLayerJob(owner.layerUid, jobUid)

/** Record kind (seed: POST /layers/:uid/seed, pmtiles: POST /layers/:uid/export/pmtiles). */
export type LayerJobKind = "seed" | "pmtiles"

/**
 * Maximum rows returned by a list. Each row reads its job from the tile server, so keep it small. The web UI shows 20 (HISTORY_ROWS)
 * and reloads every 2 seconds while a job is running, so a larger limit means that many round trips per viewer every 2 seconds.
 */
const LIST_LIMIT = 20

/**
 * Adds a row once the tile server has created the job (the job_uid is known). On failure it only logs and does not throw:
 * the seed is already running on the tile server. A seed may then be missing from the records; its state can still be read by job_uid.
 */
export const RecordLayerSeed = async (input: SeedOwner & {
    jobUid: string, userUid: string | undefined, request: AnyObject, viaApiKey: boolean, kind?: LayerJobKind
}): Promise<void> => {
    try {
        await Query({
            text: `INSERT INTO $T{layer_seeds} (created_user_uid, ${ownerColumn(input)}, job_uid, request, via_api_key, kind) VALUES ($1, $2, $3, $4, $5, $6)
                   ON CONFLICT (job_uid) DO NOTHING`,
            values: [input.userUid ?? null, ownerUid(input), input.jobUid, JSON.stringify(input.request), input.viaApiKey, input.kind ?? "seed"],
        })
    } catch (e) {
        console.error("[LAYER_SEEDS]", "could not record the seed", ownerUid(input), input.jobUid, (e as Error)?.message)
    }
}

interface SeedRow {
    job_uid: string
    layer_uid: string | null
    map_uid: string | null
    created_at: Date
    created_user_uid: string | null
    display_name: string | null
    request: AnyObject
    via_api_key: boolean
}

/**
 * GET /layers/:uid/seeds and /exports (for maps, /maps/:uid/seeds and /exports). Returns seeds (or PMTiles exports), newest first,
 * each with its tile server job row (job: null if it cannot be read).
 */
export function ListLayerSeeds(owner: SeedOwner, kind?: "seed"): Promise<LayerSeedJob[]>
export function ListLayerSeeds(owner: SeedOwner, kind: "pmtiles"): Promise<LayerPmtilesJob[]>
export async function ListLayerSeeds(owner: SeedOwner, kind: LayerJobKind = "seed"): Promise<(LayerSeedJob | LayerPmtilesJob)[]> {
    const rows = await Rows<SeedRow>(
        `SELECT s.job_uid, s.layer_uid, s.map_uid, s.created_at, s.created_user_uid, u.display_name, s.request, s.via_api_key
         FROM $T{layer_seeds} s LEFT JOIN $T{users_live} u ON u.uid = s.created_user_uid
         WHERE s.${ownerColumn(owner)} = $1 AND s.kind = $2 ORDER BY s.created_at DESC, s.id DESC LIMIT ${LIST_LIMIT}`, [ownerUid(owner), kind],
    ) ?? []
    return Promise.all(rows.map(async (r) => ({
        job_uid: r.job_uid.trim(),
        layer_uid: r.layer_uid?.trim() ?? null,
        ...(r.map_uid ? { map_uid: r.map_uid.trim() } : {}),
        created_at: new Date(r.created_at).toISOString(),
        requested_by: r.created_user_uid ? { uid: r.created_user_uid.trim(), display_name: r.display_name } : null,
        request: r.request,
        via_api_key: r.via_api_key,
        job: await ownerJob(owner, r.job_uid.trim())
            .then(({ ok, body }) => ok ? body?.rows?.[0] as AnyObject ?? null : null)
            .catch(e => { console.warn("[LAYER_SEEDS]", "could not read the job", r.job_uid, (e as Error)?.message); return null }),
    }) as LayerSeedJob))
}

/** One record row, used to decide who may download the file (GET /layers/:uid/jobs/:job_uid/file, /maps/:uid/jobs/:job_uid/file). */
export const FindLayerJob = (owner: SeedOwner, jobUid: string): Promise<{ kind: LayerJobKind, created_user_uid: string | null, request: AnyObject } | undefined> =>
    First<{ kind: LayerJobKind, created_user_uid: string | null, request: AnyObject }>(
        `SELECT kind, created_user_uid, request FROM $T{layer_seeds} WHERE ${ownerColumn(owner)} = $1 AND job_uid = $2`, [ownerUid(owner), jobUid],
    ).then(r => r ?? undefined)

/** Picks the job_uid from the first line of a text/plain stream (the tile server's seedStream: `seed <job_uid>: layer ...`). */
export const JobUidFromTextStart = (text: string): string | null => text.match(/^seed (\S+?):/)?.[1] ?? null

/** Event name and data (JSON) of one SSE block (separated by `\n\n`). */
export const ParseSseBlock = (block: string): { event: string | null, data: AnyObject | null } => ({
    event: block.match(/^event: (.*)$/m)?.[1] ?? null,
    data: _.parseJSON(block.match(/^data: (.*)$/m)?.[1] ?? "") ?? null,
})
