import { RequestEvent, RequestParams } from "@src/app"
import { ExpressResponse, ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { GuardTransaction } from "@src/manager/db_guard"
import { AuditActorOf, AuditLog } from "@src/manager/audit_log"
import { MapAccessSql, OwnerNames, ReadShares, SetShares } from "@src/manager/shares"
import { ReadPublicLink, SetPublicLink } from "@src/manager/public_link"
import { ImageResponse, ParseCoverImage, ReadImage, StoreImage } from "@src/manager/images"
import { HandleResponseRequestParams, HandleResponseServiceDef, ServiceDef } from "@src/router"
import { Client, First, Query, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import { AnyObject } from "kazamap-shared/types"
import { UserRole } from "kazamap-shared/types/auth"
import { TargetAccess } from "kazamap-shared/types/shares"
import {
    MAP_HIDDEN_LAYER_PREFIX, MAP_MAX_LAYERS, MAP_NAME_MAX_LENGTH, MapDoc, MapErrorReason, MapLayerEntry, MapLayerItem, MapRasterInfo, MapSummary, MapViewState,
} from "kazamap-shared/types/maps"
import { LAYER_DESTINATION_USAGES, LayerDestinationUsage, LayerStyle } from "kazamap-shared/types/layers"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import { GeomKindOf, LegendSymbol, LegendSymbolOf } from "kazamap-shared/style"
import _ from "ansuko"
import pg from "pg"
import {
    CheckSeedDestination, LayerApiError, LayerState, LayerStates, ParseLayerStyle, PublicLinkOpen, PublicLinkTileColumns, PublishPublicLinkLayers, RelayPmtilesDownload,
    RelayTileSeed, SEED_POSITION, ShareCheckOf, StyleLayersOf, TileSeedError, UnpublishPublicLinkLayers, UsableDestinations,
} from "./layers"
import { DeleteMapRasterStyle, RefreshMapRaster, SendMapRasterStyle } from "@src/manager/raster_style"
import { IsStyleJsonFile, type StyleJsonFile, StyleJsonResponse } from "@src/manager/style_json"
import { CanExport } from "@src/manager/export_access"
import { FindLayerJob, ListLayerSeeds, RecordLayerSeed } from "@src/manager/layer_seeds"
import { FillText, NameTextsFor, UserLocale } from "@src/manager/mail_texts"
import {
    ExportTileMapPmtiles, FetchTileMapPmtilesFile, GetTileMapInfo, GetTileMapJob, MapTileEndpoint, SeedTileMap, TableLayerError, TileMapInfo, TileRasterEnabled,
} from "@src/manager/table_layer"

// Maps: a named save of an overlay (which layers, in what order, visibility, opacity, basemap, view).
//   GET    /maps                   list of own and shared maps (newest first, no count limit; ?owner=me|<user uid> narrows by owner)
//                                   each row has symbols: a summary of legend symbols of up to 3 front layers
//   GET    /maps/:uid              one (layers that are not visible are returned with a missing marker)
//   POST   /maps                   create (also "save as")
//   PUT    /maps/:uid              partial update (optimistic lock with base_created_at). No version is added when nothing changed (also for edit sharers)
//   DELETE /maps/:uid              logical delete (layers are not deleted; owner and admins only)
//   POST   /maps/:uid/duplicate    duplicate (view sharers too; the person who duplicates becomes the owner)
//   GET    /maps/:uid/share        current sharing (owner and admins only)
//   PUT    /maps/:uid/share        replace sharing (owner and admins only)
//   GET/PUT/DELETE /maps/:uid/cover  cover image (WebP; whoever can save may set or remove it)
//   GET/PUT /maps/:uid/share/public  public link (/p/<token>, openable without sign-in; create, recreate, stop; owner and admins only)
//   GET    /maps/:uid/raster       raster tile URL (MapRasterInfo; owner and admins only, the same for the ones below)
//   POST   /maps/:uid/raster/refresh     refresh the map image (raises cache_buster)
//   POST   /maps/:uid/raster/regenerate  recreate the raster tile URL (when the id is unguessable; the previous URL stops working)
//   POST   /maps/:uid/seed         bake the map image (privilege export.access; relays POST /maps/:map_uid/seed of the tile-server, handled like layer seed)
//   POST   /maps/:uid/export/pmtiles PMTiles of the map image (same privilege as seed; always async to the tile-server)
//   GET    /maps/:uid/seeds, /exports  records of seeds and exports (map rows of layer_seeds) plus job state
//   GET    /maps/:uid/jobs/:job    tile-server job state. /file downloads the PMTiles of a download destination (the requester or an admin)
//   GET    /maps/:uid/destinations destinations this user can use (?usage=seed | pmtiles)
//
// A map refers to the latest of each layer (versions are not pinned). Vector tiles belong to each layer. The map-level raster tile
// sends the map style to the tile-server (raising cache_buster) on every save, create and duplicate, and removes the tile-server style on delete (not awaited; a failure does not stop the save).
// Who can see and edit: the creator (created_user_uid of _live), admins (same as layers) and people it is shared with (view or edit; manager/shares.ts).
// The list shows only own and shared maps even for admins (an admin who knows the uid can open, edit and delete others' maps).
// Only the owner and admins can delete or change sharing.
// Only layers visible to the writer (own layers; admins also others') can be placed on a map. When reading, layers not visible to the reader get missing
// (deleted or not viewable; the row is kept until it is saved again, so no version is added on its own).
// An item can hold a map-specific style (style; an override of the layer style). Validation is the same as the layer style,
// and a value equal to the stored one is not validated again (so removing a font later does not block saving other changes to the map; the web UI reports what no longer fits).

const POSITION = "MAPS"
/** Roles that can see and edit other people's maps (same as layers). */
const MAP_ADMIN_ROLES: UserRole[] = ["admin"]
/** Length limit of a basemap id (id of map in app.yaml; unknown ids are accepted: the web UI falls back to the default). */
const BASEMAP_MAX_LENGTH = 100
/** Limit of the view (slightly wider than the maplibre default). */
const VIEW_LIMITS = { zoom: [0, 24], bearing: [-180, 180], pitch: [0, 90] } as const

const mapError = (reason: MapErrorReason, statusCode: number, detail?: unknown): ResponseData =>
    ({ ...ResponseApiError({ position: POSITION, reason, ...(detail ? { detail } : {}) }), statusCode })

const isAdmin = (event: RequestEvent) => MAP_ADMIN_ROLES.includes(event.userInfo?.user?.role ?? "guest")
const userUidOf = (event: RequestEvent) => event.userInfo?.user?.uid ?? ""
const tileEndpoint = () => (GetConfig<AppConfig>("app") || {}).tile_server_endpoint || "/tiles"
/** How the id in the image URL is decided (map_raster_url in app.yaml). */
const rasterUrlId = () => (GetConfig<AppConfig>("app") || {}).map_raster_url ?? "random"

/** Returns a tile-server call failure (unreachable, no config, rejected). */
const tileError = (e: unknown): ResponseData => {
    if (e instanceof TableLayerError) { return LayerApiError(e.reason, e.statusCode, undefined, SEED_POSITION) }
    throw e
}

/** Raster tile information (the URL is null when the tile-server has no row for the map). */
const rasterInfoOf = (enabled: boolean, info: TileMapInfo | null): MapRasterInfo => ({
    enabled,
    tile_url: info ? `${MapTileEndpoint(tileEndpoint())}/${encodeURIComponent(info.public_id)}/{z}/{x}/{y}` : null,
    cache_buster: info ? String(info.cache_buster) : null,
    url_id: rasterUrlId(),
})

// ------------------------------------------------------------------ read

interface MapRow {
    uid: string
    name: string | null
    layers: unknown
    basemap: string | null
    view: unknown
    cover_sha256: string | null
    created_user_uid: string | null
    created_at: Date
    updated_at: Date
    /** Privilege from the caller's side (owner means the owner and admins). */
    access: TargetAccess
}

// $1 = uid, $2 = self, $3 = whether admin, $4 = 'owner' (owner and admins only) or 'any' (people it is shared with too)
const MAP_SQL = `
SELECT m.uid, m.name, m.layers, m.basemap, m.view, m.cover_sha256, m.created_user_uid, m.created_at, m.updated_at, a.access
FROM $T{maps_live} m
CROSS JOIN LATERAL (SELECT ${MapAccessSql("m", "$2::text", "$3::boolean")} AS access) a
WHERE m.uid = $1 AND a.access IS NOT NULL AND ($4::text = 'any' OR a.access = 'owner')
`

// Own and shared maps (admins too). $1 = self, $2 = owner filter (null for all)
const LIST_SQL = `
SELECT m.uid, m.name, COALESCE(json_array_length(CASE WHEN json_typeof(m.layers) = 'array' THEN m.layers END), 0) AS layer_count,
       m.layers, m.cover_sha256, m.created_user_uid, m.created_at, m.updated_at, a.access
FROM $T{maps_live} m
CROSS JOIN LATERAL (SELECT ${MapAccessSql("m", "$1::text", "false")} AS access) a
WHERE a.access IS NOT NULL AND ($2::text IS NULL OR m.created_user_uid = $2)
ORDER BY m.updated_at DESC, m.uid
`

/** Number of layers used for the row symbols of the list (from the front). */
const LIST_SYMBOLS = 3

// Layer styles that are the source of the symbols (not deleted; privileges are not checked: only a summary of symbols is returned)
const SYMBOL_LAYERS_SQL = `SELECT uid, style, geom_column FROM $T{map_layers_live} WHERE uid = ANY($1::text[])`

/**
 * Symbols per map (from the front, the legend symbols of visible layers, up to LIST_SYMBOLS). Summarized with the map-specific style if present, else the layer style.
 * Deleted layers and layers that cannot produce a symbol are skipped. The opacity of the map item is multiplied in.
 */
const listSymbols = async (maps: { uid: string, layers: unknown }[]): Promise<Map<string, LegendSymbol[]>> => {
    const items = new Map(maps.map(m => [m.uid, storedLayers(m.layers).filter(l => l.visible)]))
    const uids = _.uniq([...items.values()].flatMap(ls => ls.map(l => l.layer_uid)))
    const rows = uids.length ? await Rows<{ uid: string, style: LayerStyle | null, geom_column: { geom_type?: string | null } | null }>(SYMBOL_LAYERS_SQL, [uids]) ?? [] : []
    const layers = new Map(rows.map(r => [r.uid.trim(), r]))
    const out = new Map<string, LegendSymbol[]>()
    for (const [uid, list] of items) {
        const symbols: LegendSymbol[] = []
        for (const item of list) {
            const layer = layers.get(item.layer_uid)
            if (!layer) { continue }
            const style = item.style ?? layer.style
            const geomType = layer.geom_column?.geom_type
            const symbol = Array.isArray(style?.style?.layers) ? LegendSymbolOf(style.style.layers, geomType ? GeomKindOf(geomType) : "any") : null
            if (!symbol) { continue }
            symbols.push({ ...symbol, opacity: symbol.opacity * item.opacity })
            if (symbols.length >= LIST_SYMBOLS) { break }
        }
        out.set(uid, symbols)
    }
    return out
}

/**
 * Layers that may be handed out (same condition as GET /layers: not deleted, and the caller is the owner, an admin or a sharee. Strict mode additionally requires being readable with the current role;
 * judged by LayerStates in layers.ts).
 */
const usableLayers = async (event: RequestEvent, uids: string[]): Promise<Map<string, LayerState>> => LayerStates(event, uids)
const isUsable = (states: Map<string, LayerState>, uid: string) => { const s = states.get(uid); return !!s && !s.blocked }

/** Stored layers (malformed ones are skipped). */
const storedLayers = (v: unknown): MapLayerItem[] => parseLayers(v) ?? []

/**
 * One row of the response. For a layer that is not handed out (missing), layer_uid (which would reveal the tile URL) and the map-specific style (which would reveal the layer contents) are not returned
 * (the uid is the `~<position>` marker, MAP_HIDDEN_LAYER_PREFIX; for a shared layer that cannot be handed out, only the reason and name are given).
 */
const toEntry = (l: MapLayerItem, index: number, states: Map<string, LayerState>): MapLayerEntry => {
    const state = states.get(l.layer_uid)
    if (state && !state.blocked) { return { ...l, missing: false } }
    return {
        layer_uid: `${MAP_HIDDEN_LAYER_PREFIX}${index}`, visible: l.visible, opacity: l.opacity, missing: true,
        ...(state ? { blocked: state.blocked! } : {}),
        // The name is given only for reasons that do not reveal whether a privilege exists (RLS, no role chosen)
        ...(state && (state.blocked === "rls" || state.blocked === "role_required") ? { name: state.name } : {}),
    }
}

const toDoc = (r: MapRow, states: Map<string, LayerState>, ownerName: string | null): MapDoc => ({
    uid: r.uid.trim(),
    name: r.name ?? r.uid.trim(),
    layers: storedLayers(r.layers).map((l, i) => toEntry(l, i, states)),
    basemap: r.basemap ?? null,
    view: parseView(r.view) ?? null,
    cover: r.cover_sha256 ?? null,
    access: r.access,
    owner_name: ownerName,
    created_user_uid: r.created_user_uid?.trim() ?? null,
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
})

/** One visible map (owner, admin or sharee; null when absent). With level = "owner", only the owner and admins. */
const loadRow = (event: RequestEvent, uid: string, level: "owner" | "any" = "any") =>
    First<MapRow>(MAP_SQL, [uid, userUidOf(event), isAdmin(event), level])

const docOf = async (event: RequestEvent, row: MapRow): Promise<MapDoc> => {
    const states = await usableLayers(event, storedLayers(row.layers).map(l => l.layer_uid))
    const ownerName = (await OwnerNames([row.created_user_uid])).get(row.created_user_uid?.trim() ?? "") ?? null
    return toDoc(row, states, ownerName)
}

/**
 * Map handed out by a public link (called by service/public.ts). Privileges are not checked (the caller decides the target by token).
 * Returns only the name, order (items of placed layers), basemap and view (the owner's name and uid are not included). null for a deleted map.
 */
export const PublicMapOf = async (uid: string): Promise<{ name: string, items: MapLayerItem[], basemap: string | null, view: MapViewState | null } | null> => {
    const row = await First<Pick<MapRow, "uid" | "name" | "layers" | "basemap" | "view">>(
        `SELECT uid, name, layers, basemap, view FROM $T{maps_live} WHERE uid = $1`, [uid])
    if (!row) { return null }
    return { name: row.name ?? row.uid.trim(), items: storedLayers(row.layers), basemap: row.basemap ?? null, view: parseView(row.view) ?? null }
}

/** uids of the layers shown by the public link of a map (in placed order; empty for a deleted map). */
const publicLinkLayerUids = async (mapUid: string): Promise<string[]> =>
    (await PublicMapOf(mapUid))?.items.map(i => i.layer_uid) ?? []

/**
 * When a map with a live public link is saved, makes the placed layers public (layers placed later are also visible through the public link).
 * Does nothing when the public link cannot be opened (stopped, or no role for public use in strict mode) or there is no link. Returns the uids made public.
 */
const publishMapLayers = async (mapUid: string): Promise<string[]> => {
    if (!PublicLinkOpen() || !(await ReadPublicLink("map", mapUid)).token) { return [] }
    return PublishPublicLinkLayers(await publicLinkLayerUids(mapUid))
}

// ------------------------------------------------------------------ input validation

const parseName = (v: unknown): string | null => {
    const name = typeof v === "string" ? v.trim() : ""
    return name && name.length <= MAP_NAME_MAX_LENGTH ? name : null
}

const isNumberIn = (v: unknown, [min, max]: readonly [number, number]) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max

/** Shape of style (the contents are validated at write time by ParseLayerStyle). null or omitted means "no override". */
const isStyleShape = (v: unknown): v is LayerStyle => {
    const o = v as AnyObject | undefined
    return _.isPlainObject(o) && o!.type === "kazamap" && _.isPlainObject(o!.style) && o!.style.version === 1 && Array.isArray(o!.style.layers)
}

/**
 * Puts back, from the stored rows, the markers of layers not handed out (`~<position>`, the missing rows of GET) in the layers of the body. A marker with no position is left as is (invalid_layers later).
 * A put-back row cannot have its contents changed (returning the marker as is means "keep"; the order follows the body). kept is the uids of put-back rows.
 */
const resolveHiddenRefs = (v: unknown, stored: MapLayerItem[]): { raw: unknown, kept: Set<string> } => {
    const kept = new Set<string>()
    if (!Array.isArray(v)) { return { raw: v, kept } }
    const raw = (v as unknown[]).map(o => {
        const uid = (o as AnyObject | null)?.layer_uid
        if (typeof uid !== "string" || !uid.startsWith(MAP_HIDDEN_LAYER_PREFIX)) { return o }
        const index = /^\d+$/.test(uid.slice(MAP_HIDDEN_LAYER_PREFIX.length)) ? Number(uid.slice(MAP_HIDDEN_LAYER_PREFIX.length)) : -1
        const row = stored[index]
        if (!row) { return o }
        kept.add(row.layer_uid)
        return row
    })
    return { raw, kept }
}

/** layers (null for a wrong shape, too many, or the same layer twice). Extra keys are dropped. */
function parseLayers(v: unknown): MapLayerItem[] | null {
    if (!Array.isArray(v) || v.length > MAP_MAX_LAYERS) { return null }
    const items: MapLayerItem[] = []
    for (const o of v as AnyObject[]) {
        if (!_.isPlainObject(o) || typeof o.layer_uid !== "string" || !o.layer_uid.trim() || typeof o.visible !== "boolean" || !isNumberIn(o.opacity, [0, 1])
            || !(_.isNil(o.style) || isStyleShape(o.style))) {
            return null
        }
        items.push({ layer_uid: o.layer_uid.trim(), visible: o.visible, opacity: o.opacity, ...(_.isNil(o.style) ? {} : { style: o.style }) })
    }
    return new Set(items.map(i => i.layer_uid)).size === items.length ? items : null
}

/** view (null means "no view"; undefined for a wrong shape). Extra keys are dropped. */
function parseView(v: unknown): MapViewState | null | undefined {
    if (v === null) { return null }
    const o = v as AnyObject | undefined
    if (!_.isPlainObject(o) || !Array.isArray(o!.center) || o!.center.length !== 2
        || !isNumberIn(o!.center[0], [-180, 180]) || !isNumberIn(o!.center[1], [-90, 90])
        || !isNumberIn(o!.zoom, VIEW_LIMITS.zoom) || !isNumberIn(o!.bearing, VIEW_LIMITS.bearing) || !isNumberIn(o!.pitch, VIEW_LIMITS.pitch)) {
        return undefined
    }
    return { center: [o!.center[0], o!.center[1]], zoom: o!.zoom, bearing: o!.bearing, pitch: o!.pitch }
}

/** basemap (null is the default; undefined for a wrong shape). Whether the id exists in app.yaml is not checked (the web UI falls back to the default if it is removed later). */
const parseBasemap = (v: unknown): string | null | undefined => {
    if (v === null) { return null }
    return typeof v === "string" && v.trim() && v.length <= BASEMAP_MAX_LENGTH ? v.trim() : undefined
}

/**
 * Validates layers in the body. Layers that are not visible give 400 invalid_layers (uid in detail).
 * A map-specific style is normalized to the kazamap format by the same validation as the layer style (failure is 400 invalid_style). Those equal to stored (the stored order) are not checked.
 */
const layersOr400 = async (event: RequestEvent, v: unknown, stored: MapLayerItem[] = []): Promise<{ layers: MapLayerItem[] } | ResponseData> => {
    const { raw, kept } = resolveHiddenRefs(v, stored)
    const parsed = parseLayers(raw)
    if (!parsed) { return mapError("invalid_layers", 400) }
    // Rows put back from a marker (already in this map) are not checked for visibility: they exist to stay hidden and are not newly handed out
    const states = await usableLayers(event, parsed.filter(l => !kept.has(l.layer_uid)).map(l => l.layer_uid))
    const unknown = parsed.filter(l => !kept.has(l.layer_uid) && !isUsable(states, l.layer_uid)).map(l => l.layer_uid)
    if (unknown.length) { return mapError("invalid_layers", 400, unknown) }
    const storedStyles = new Map(stored.map(l => [l.layer_uid, l.style]))
    const layers: MapLayerItem[] = []
    for (const l of parsed) {
        if (!l.style || _.isEqual(l.style, storedStyles.get(l.layer_uid))) {
            layers.push(l)
            continue
        }
        const style = ParseLayerStyle(l.style)
        if ("issues" in style) { return mapError("invalid_style", 400, { layer_uid: l.layer_uid, issues: style.issues }) }
        if ("invalid" in style || !style.style) { return mapError("invalid_style", 400) }
        layers.push({ ...l, style: style.style })
    }
    return { layers }
}

// ------------------------------------------------------------------ write

interface MapValues {
    name: string
    layers: MapLayerItem[]
    basemap: string | null
    view: MapViewState | null
    /** SHA-256 of the cover image (copied from the previous version when adding a version; null for duplicates and new maps). */
    coverSha256: string | null
}

const INSERT_SQL = `
INSERT INTO $T{maps} (uid, created_user_uid, name, layers, basemap, view, cover_sha256)
VALUES (COALESCE($1, $T{gen_uid}()), $2, $3, $4, $5, $6, $7)
RETURNING uid
`

/** Adds a version. userUid is the person who wrote this version (the owner is whoever wrote the first version; created_user_uid of _live). */
const insertVersion = (uid: string | null, userUid: string | null, v: MapValues, client?: pg.PoolClient) =>
    First<{ uid: string }>(INSERT_SQL, [uid, userUid, v.name, JSON.stringify(v.layers), v.basemap, v.view ? JSON.stringify(v.view) : null, v.coverSha256], client)

/** Creates and returns the response (POST /maps, duplicate). */
const create = async (event: RequestEvent, v: MapValues): Promise<ResponseData> => {
    const inserted = await insertVersion(null, event.userInfo?.user?.uid ?? null, v)
    SendMapRasterStyle(inserted!.uid.trim(), { bump: true })
    const row = await loadRow(event, inserted!.uid.trim())
    return row ? ResponseJson(await docOf(event, row)) : ResponseStatusCode(404)
}

/** Compares base_created_at with the live version in ms (JSON times are to the ms; same as layers). */
const isSameVersion = (updatedAt: Date, base: string) => Math.trunc(new Date(updatedAt).getTime()) === Math.trunc(new Date(base).getTime())

// Optimistic lock check (read again after taking the lock). $1 = uid
const CURRENT_VERSION_SQL = `SELECT updated_at FROM $T{maps_live} WHERE uid = $1`

// Version for logical delete (copies the latest version and sets deleted_at). $1 = uid, $2 = the person who deleted.
// Copy from the table's latest version, not from live: the INSERT trigger cannot REFRESH live within the same statement (55006) (same as map_layers)
const DELETE_SQL = `
INSERT INTO $T{maps} (uid, created_user_uid, deleted_at, properties, tags, name, layers, basemap, view, cover_sha256)
SELECT uid, $2, clock_timestamp(), properties, tags, name, layers, basemap, view, cover_sha256
FROM $T{maps} WHERE uid = $1
ORDER BY created_at DESC, id DESC
LIMIT 1
RETURNING deleted_at
`

// Version that replaces only the cover (copies the latest version and replaces only cover_sha256). $1 = uid, $2 = writer, $3 = cover (null removes it).
// Copies from the table's latest version like DELETE_SQL (copying from live cannot REFRESH live within the same statement)
const COVER_SQL = `
INSERT INTO $T{maps} (uid, created_user_uid, properties, tags, name, layers, basemap, view, cover_sha256)
SELECT uid, $2, properties, tags, name, layers, basemap, view, $3
FROM $T{maps} WHERE uid = $1
ORDER BY created_at DESC, id DESC
LIMIT 1
`

const MapsService = () => {

    /**
     * GET /maps (list; MapSummary[]; own and shared maps; ?owner=me for own, ?owner=<user uid> for that person) and
     * GET /maps/:uid (one; owner, admin or sharee; 404 if not visible) and GET /maps/:uid/share (current sharing; owner and admins)
     */
    const get_index: HandleResponseServiceDef = [
        async (params: HandleResponseRequestParams, event: RequestEvent) => {
            const [uid, action, ...rest] = params.path ?? []
            if (uid && action === "jobs" && rest.length === 2 && rest[1] === "file") { return download(uid, rest[0], params, event) }
            ExpressResponse(params.response, await getIndex(params, event))
        },
        { role: "user", enableSubPath: true, handleResponse: true },
    ]

    const getIndex = async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
        const [uid, action, ...rest] = params.path ?? []
        if (uid && action === "raster" && !rest.length) { return rasterInfo(uid, event) }
        if (uid && action === "seeds" && !rest.length) { return seeds(uid, event, "seed") }
        if (uid && action === "exports" && !rest.length) { return seeds(uid, event, "pmtiles") }
        if (uid && action === "jobs" && rest.length === 1) { return job(uid, rest[0], event) }
        if (uid && action === "destinations" && !rest.length) { return destinations(uid, params.queryString?.usage, event) }
        if (uid && action === "share" && !rest.length) { return getShare(uid, event) }
        if (uid && action === "share" && rest.length === 1 && rest[0] === "check") { return checkShare(uid, event) }
        if (uid && action === "share" && rest.length === 1 && rest[0] === "public") { return getPublicLink(uid, event) }
        if (uid && action === "cover" && !rest.length) { return getCover(uid, event) }
        if (uid && IsStyleJsonFile(action) && !rest.length) { return getStyleJson(uid, action, event) }
        if (action !== undefined) { return ResponseStatusCode(404) }
        if (uid) {
            const row = await loadRow(event, uid)
            return row ? ResponseJson(await docOf(event, row)) : ResponseStatusCode(404)
        }
        const userUid = event.userInfo?.user?.uid
        if (!userUid) { return ResponseJson([]) }
        const owner = params.queryString?.owner
        const ownerFilter = typeof owner === "string" && owner.trim() ? (owner === "me" ? userUid : owner.trim()) : null
        const rows = await Rows<{
            uid: string, name: string | null, layer_count: number, layers: unknown, cover_sha256: string | null, created_user_uid: string | null, created_at: Date, updated_at: Date, access: TargetAccess
        }>(LIST_SQL, [userUid, ownerFilter]) ?? []
        const names = await OwnerNames(rows.map(r => r.created_user_uid))
        const symbols = await listSymbols(rows.map(r => ({ uid: r.uid.trim(), layers: r.layers })))
        return ResponseJson(rows.map(r => ({
            uid: r.uid.trim(),
            name: r.name ?? r.uid.trim(),
            layer_count: Number(r.layer_count),
            symbols: symbols.get(r.uid.trim()) ?? [],
            cover: r.cover_sha256 ?? null,
            access: r.access,
            owner_uid: r.created_user_uid?.trim() ?? null,
            owner_name: names.get(r.created_user_uid?.trim() ?? "") ?? null,
            created_at: new Date(r.created_at).toISOString(),
            updated_at: new Date(r.updated_at).toISOString(),
        }) satisfies MapSummary))
    }

    /**
     * POST /maps - body MapCreateRequest, response MapDoc.
     * POST /maps/:uid/duplicate - body MapDuplicateRequest, response MapDoc (a new uid; layers that are not visible now are not copied)
     */
    const post_index: HandleResponseServiceDef = [
        async (params: HandleResponseRequestParams, event: RequestEvent) => {
            const [uid, action, ...rest] = params.path ?? []
            if (uid && action === "seed" && !rest.length) { return seed(uid, params, event) }
            ExpressResponse(params.response, await postIndex(params, event))
        },
        { role: "user", enableSubPath: true, handleResponse: true },
    ]

    const postIndex = async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
        const [uid, action, ...rest] = params.path ?? []
        const data = (params.data ?? {}) as AnyObject
        if (uid && action === "raster" && rest.length === 1 && (rest[0] === "refresh" || rest[0] === "regenerate")) {
            return refreshRaster(uid, event, rest[0] === "regenerate")
        }
        if (uid && action === "export" && rest.length === 1 && rest[0] === "pmtiles") { return exportPmtiles(uid, data, event) }
        if (uid) {
            return action === "duplicate" && !rest.length ? duplicate(uid, data, event) : ResponseStatusCode(404)
        }
        const name = parseName(data.name)
        if (!name) { return mapError("invalid_name", 400) }
        const basemap = parseBasemap(data.basemap ?? null)
        if (basemap === undefined) { return mapError("invalid_basemap", 400) }
        const view = parseView(data.view ?? null)
        if (view === undefined) { return mapError("invalid_view", 400) }
        const layers = await layersOr400(event, data.layers)
        if (!("layers" in layers)) { return layers }
        return create(event, { name, layers: layers.layers, basemap, view, coverSha256: null })
    }

    /** Target opened only by the owner and admins. 403 not_owner for someone who can see but is not the owner, 404 if not visible. */
    const ownedOr = async (event: RequestEvent, uid: string): Promise<MapRow | ResponseData> => {
        const row = await loadRow(event, uid, "owner")
        if (row) { return row }
        return await loadRow(event, uid) ? mapError("not_owner", 403) : ResponseStatusCode(404)
    }

    // ---------------------------------------------------------------- map raster tiles
    // SECURITY (privileges): the raster tile URL, refresh, seed and export are for the owner and admins only. Giving public_id to a sharee would let layers that are hidden
    // (in strict mode, no role so they cannot be viewed) appear in the map image drawn with the owner's role.
    // Seed and export additionally need export.access (CanExport) and the destination access (same as layers). Whether the requester can see the placed layers is not checked
    // (map images are served without authentication and the baking endpoint only draws the same thing; if a layer of a role that cannot be served exists in strict mode, the tile-server does not return the map at all).

    /** GET /maps/:uid/raster */
    const rasterInfo = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        try {
            const [enabled, info] = await Promise.all([TileRasterEnabled(), GetTileMapInfo(row.uid.trim())])
            return ResponseJson(rasterInfoOf(enabled, info))
        } catch (e) {
            return tileError(e)
        }
    }

    /** POST /maps/:uid/raster/refresh and /raster/regenerate. Rebuilds and sends the map style, then returns the new information after sending (same order as save). */
    const refreshRaster = async (uid: string, event: RequestEvent, regenerate: boolean): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        // Cannot recreate when the URL id is set to the map uid (the tile-server ignores it)
        if (regenerate && rasterUrlId() === "map_uid") { return mapError("raster_url_fixed", 409) }
        try {
            const info = await RefreshMapRaster(row.uid.trim(), { regenerate })
            if (!info) { return mapError("no_raster_style", 409) }
            return ResponseJson(rasterInfoOf(await TileRasterEnabled(), info))
        } catch (e) {
            return tileError(e)
        }
    }

    /** Checks the seed/export body and export.access. Null when fine. */
    const checkSeedBody = async (event: RequestEvent, data: unknown): Promise<ResponseData | null> => {
        if (!await CanExport(event.userInfo?.user)) { return LayerApiError("export_forbidden", 403, undefined, SEED_POSITION) }
        const destination = (data as AnyObject | null)?.destination
        if (!_.isPlainObject(data) || (!_.isNil(destination) && !_.isString(destination))) { return LayerApiError("invalid_body", 400, undefined, SEED_POSITION) }
        return null
    }

    /** POST /maps/:uid/seed - body is the same as layer seed (no params; format is png (default) or webp). Handled like layers (RelayTileSeed). */
    const seed = async (uid: string, params: HandleResponseRequestParams, event: RequestEvent): Promise<void> => {
        const reply = (data: ResponseData) => ExpressResponse(params.response, data)
        const data = params.data ?? {}
        const invalid = await checkSeedBody(event, data)
        if (invalid) { return reply(invalid) }
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return reply(row) }
        const destination = (data as AnyObject).destination
        if (_.isString(destination)) {
            const denied = await CheckSeedDestination(event, destination, "seed")
            if (denied) { return reply(denied) }
        }
        const mapUid = row.uid.trim()
        const payload = _.pick(data as AnyObject, ["min_zoom", "max_zoom", "bbox", "threads", "destination", "mode", "format", "ratio", "colors"])
        const user = event.userInfo?.user
        await RelayTileSeed(params, payload,
            (accept, signal) => SeedTileMap(mapUid, payload, accept, signal),
            jobUid => RecordLayerSeed({ mapUid, jobUid, userUid: user?.uid, request: payload, viaApiKey: !!user?.isApi }))
    }

    /** POST /maps/:uid/export/pmtiles - body is the same as layer export (format is png (default) or webp). The response is the start of the tile-server async job. */
    const exportPmtiles = async (uid: string, data: unknown, event: RequestEvent): Promise<ResponseData> => {
        const invalid = await checkSeedBody(event, data ?? {})
        if (invalid) { return invalid }
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        const destination = (data as AnyObject).destination
        if (_.isString(destination)) {
            const denied = await CheckSeedDestination(event, destination, "pmtiles")
            if (denied) { return denied }
        }
        const mapUid = row.uid.trim()
        const payload = _.pick(data as AnyObject, ["min_zoom", "max_zoom", "destination", "format", "ratio", "colors"])
        const user = event.userInfo?.user
        try {
            const { status, ok, body: started } = await ExportTileMapPmtiles(mapUid, payload)
            if (!ok) { return TileSeedError(status, started) }
            const head = (started?.rows?.[0] ?? {}) as AnyObject
            if (_.isString(head.job_uid)) {
                await RecordLayerSeed({ mapUid, jobUid: head.job_uid, userUid: user?.uid, request: payload, viaApiKey: !!user?.isApi, kind: "pmtiles" })
            }
            return ResponseJson(head)
        } catch (e) {
            return tileError(e)
        }
    }

    /** GET /maps/:uid/seeds and /exports - records plus tile-server job rows (newest first, up to 20; visible whoever requested = read only). */
    const seeds = async (uid: string, event: RequestEvent, kind: "seed" | "pmtiles"): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        const owner = { mapUid: row.uid.trim() }
        return ResponseJson(kind === "seed" ? await ListLayerSeeds(owner) : await ListLayerSeeds(owner, "pmtiles"))
    }

    /** GET /maps/:uid/jobs/:job_uid */
    const job = async (uid: string, jobUid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        try {
            const { status, ok, body } = await GetTileMapJob(row.uid.trim(), jobUid)
            if (ok) { return ResponseJson(body?.rows?.[0] ?? null) }
            return status === 404 ? ResponseStatusCode(404) : TileSeedError(status, body)
        } catch (e) {
            return tileError(e)
        }
    }

    /**
     * GET /maps/:uid/jobs/:job_uid/file - downloads the PMTiles of a map for a download destination. As with layers, only the person who requested that job in the records or an admin.
     * export.access and the destination access are checked again at download
     */
    const download = async (uid: string, jobUid: string, params: HandleResponseRequestParams, event: RequestEvent): Promise<void> => {
        const reply = (data: ResponseData) => ExpressResponse(params.response, data)
        const user = event.userInfo?.user
        const row = await loadRow(event, uid, "owner")
        if (!row) { return reply(ResponseStatusCode(404)) }
        const mapUid = row.uid.trim()
        const entry = await FindLayerJob({ mapUid }, jobUid)
        const mine = user?.role === "admin" || (!!user?.uid && entry?.created_user_uid?.trim() === user.uid)
        if (!entry || entry.kind !== "pmtiles" || !_.isString(entry.request.destination) || !mine) { return reply(ResponseStatusCode(404)) }
        if (!await CanExport(user)) { return reply(LayerApiError("export_forbidden", 403, undefined, SEED_POSITION)) }
        const denied = await CheckSeedDestination(event, entry.request.destination, "pmtiles")
        if (denied) { return reply(denied) }
        await RelayPmtilesDownload(params, (range, signal) => FetchTileMapPmtilesFile(mapUid, jobUid, range, signal))
    }

    /** GET /maps/:uid/destinations?usage=seed|pmtiles (seed when usage is omitted) */
    const destinations = async (uid: string, usageParam: unknown, event: RequestEvent): Promise<ResponseData> => {
        const usage = _.isNil(usageParam) ? "seed" : usageParam as LayerDestinationUsage
        if (!LAYER_DESTINATION_USAGES.includes(usage)) { return LayerApiError("invalid_body", 400, undefined, SEED_POSITION) }
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        return UsableDestinations(event, usage)
    }

    /** GET /maps/:uid/share - current sharing (ShareState) */
    const getShare = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        return ResponseJson(await ReadShares("map", row.uid.trim()))
    }

    /** GET /maps/:uid/share/check - number of people who cannot be handed some of the placed layers (ShareCheck; strict mode only). Owner and admins only. */
    const checkShare = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        const state = await ReadShares("map", row.uid.trim())
        return ResponseJson(await ShareCheckOf(storedLayers(row.layers).map(l => l.layer_uid), state.users))
    }

    /** PUT /maps/:uid/share - body ShareUpdateRequest, response ShareState. Owner and admins only. */
    const putShare = async (uid: string, data: unknown, event: RequestEvent): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        const result = await SetShares("map", row.uid.trim(), row.created_user_uid, event.userInfo?.user?.uid, data)
        if ("error" in result) {
            return { ...ResponseApiError({ position: "MAP_SHARE", reason: result.error, ...(result.detail ? { detail: result.detail } : {}) }), statusCode: result.statusCode }
        }
        // Who shared with whom, or removed (the uid and privilege of the other person; names are not kept)
        AuditLog(POSITION, "share", AuditActorOf(event), { map_uid: row.uid.trim(), ...result.changes })
        return ResponseJson(result.state)
    }

    /** GET /maps/:uid/share/public - current public link (PublicLinkState). Owner and admins only. */
    const getPublicLink = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        // Columns that appear in the tiles of the placed layers (columns anyone can read)
        return ResponseJson({ ...await ReadPublicLink("map", row.uid.trim()), tile_columns: await PublicLinkTileColumns(event, await publicLinkLayerUids(row.uid.trim())) })
    }

    /** PUT /maps/:uid/share/public - body PublicLinkUpdateRequest (create, recreate, stop), response PublicLinkState. Owner and admins only. */
    const putPublicLink = async (uid: string, data: unknown, event: RequestEvent): Promise<ResponseData> => {
        const row = await ownedOr(event, uid)
        if (!("uid" in row)) { return row }
        const result = await SetPublicLink("map", row.uid.trim(), event.userInfo?.user?.uid, data)
        if ("error" in result) {
            return { ...ResponseApiError({ position: "MAP_SHARE", reason: result.error }), statusCode: result.statusCode }
        }
        // Public or private state of the layers of the public link. Create and recreate (enable of the same link too) make the placed layers public; stopping makes them private only when chosen
        const body = data as { op?: unknown, make_private?: unknown } | null
        const visibility = body?.op === "disable"
            ? body.make_private === true
                ? { private: await UnpublishPublicLinkLayers(await publicLinkLayerUids(row.uid.trim()), { kind: "map", uid: row.uid.trim() }) } : {}
            : { public: await PublishPublicLinkLayers(await publicLinkLayerUids(row.uid.trim())) }
        if (result.change !== "none" || Object.values(visibility).some(v => v.length)) {
            AuditLog(POSITION, "public_link", AuditActorOf(event), { map_uid: row.uid.trim(), change: result.change, ...visibility })
        }
        return ResponseJson({ ...result.state, tile_columns: await PublicLinkTileColumns(event, await publicLinkLayerUids(row.uid.trim())) })
    }

    /**
     * GET /maps/:uid/cover - cover image (WebP). Whoever can see the map (owner, admin, sharee). 404 without a cover.
     * A URL with ?v=<sha256> has unchanging contents and may be cached long (private)
     */
    const getCover = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        const image = row ? await ReadImage(row.cover_sha256) : null
        return image ? ImageResponse(image, "private, max-age=31536000, immutable") : ResponseStatusCode(404)
    }

    /**
     * GET /maps/:uid/style.json, style.json5 - the saved map as a style document with its basemap (manager/style_json.ts).
     * SECURITY (authorization): same readers as GET /maps/:uid; layers the reader may not have are left out (a warning in the document) with the
     * same check (StyleLayersOf in layers.ts). Without sign-in only GET /public/:token/style.json (see getStyleJson in layers.ts for why)
     */
    const getStyleJson = async (uid: string, file: StyleJsonFile, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        const doc = await docOf(event, row)
        const layers = await StyleLayersOf(event, doc.layers.filter(l => !l.missing).map(l => l.layer_uid))
        return StyleJsonResponse(file, { kind: "map", uid: doc.uid, name: doc.name, items: doc.layers, layers, basemap: doc.basemap, view: doc.view })
    }

    /**
     * PUT /maps/:uid/cover - body CoverUpdateRequest (base64 WebP), response MapDoc. Only people who can save (owner, admin, edit sharee).
     * DELETE /maps/:uid/cover - removes the cover (same people). The image is deleted IMAGE_KEEP_DAYS days after the latest version stops referencing it.
     * Adds a version that replaces only the cover (name, order, etc. stay as in the previous version; the optimistic lock is not checked = the last captured image is the cover). No version is added for the same image
     */
    const putCover = async (uid: string, data: unknown, event: RequestEvent, remove = false): Promise<ResponseData> => {
        const current = await loadRow(event, uid)
        if (!current) { return ResponseStatusCode(404) }
        if (current.access === "view") { return mapError("not_editable", 403) }
        const image = remove ? null : ParseCoverImage((data as AnyObject | null)?.image)
        if (image && "error" in image) { return mapError(image.error, 400) }
        const client = await Client(true)
        try {
            if (!await GuardTransaction(client, "map", event.userInfo?.user?.uid, current.uid.trim())) { return mapError("busy", 409) }
            const live = await First<{ cover_sha256: string | null }>(`SELECT cover_sha256 FROM $T{maps_live} WHERE uid = $1`, [current.uid], client)
            if (!live) { return ResponseStatusCode(404) }
            const sha256 = image ? await StoreImage(image, event.userInfo?.user?.uid, client) : null
            if (sha256 !== (live.cover_sha256 ?? null)) {
                await Query({ text: COVER_SQL, values: [current.uid.trim(), event.userInfo?.user?.uid ?? null, sha256] }, client)
                AuditLog(POSITION, remove ? "cover_remove" : "cover", AuditActorOf(event), { map_uid: current.uid.trim() })
            }
            await Query({ text: "COMMIT" }, client)
        } finally {
            // Nothing to do if already COMMITted (warning only)
            await RollbackAndRelease(client)
        }
        const row = await loadRow(event, uid)
        return row ? ResponseJson(await docOf(event, row)) : ResponseStatusCode(404)
    }

    const duplicate = async (uid: string, data: AnyObject, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        const name = _.isNil(data.name) ? FillText(NameTextsFor(await UserLocale(userUidOf(event))).copy_name, { name: row.name ?? uid }).slice(0, MAP_NAME_MAX_LENGTH) : parseName(data.name)
        if (!name) { return mapError("invalid_name", 400) }
        const doc = await docOf(event, row)
        return create(event, {
            name,
            layers: doc.layers.filter(l => !l.missing).map(({ missing: _m, ...l }) => l),
            basemap: doc.basemap,
            view: doc.view,
            coverSha256: null,
        })
    }

    /**
     * PUT /maps/:uid - body MapUpdateRequest (partial update), response MapDoc.
     * 409 conflict when base_created_at differs from the live version; 409 busy when the same map is being saved concurrently. No version is added when nothing changed
     */
    const put_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, ...rest] = params.path ?? []
            if (!uid || rest.length > 2) { return ResponseStatusCode(404) }
            if (rest.length === 2) { return rest[0] === "share" && rest[1] === "public" ? putPublicLink(uid, params.data, event) : ResponseStatusCode(404) }
            if (rest.length === 1 && rest[0] === "cover") { return putCover(uid, params.data, event) }
            if (rest.length === 1) { return rest[0] === "share" ? putShare(uid, params.data, event) : ResponseStatusCode(404) }
            const data = (params.data ?? {}) as AnyObject
            if (typeof data.base_created_at !== "string" || Number.isNaN(new Date(data.base_created_at).getTime())) {
                return mapError("invalid_body", 400)
            }
            const current = await loadRow(event, uid)
            if (!current) { return ResponseStatusCode(404) }
            // A view-only share cannot edit (duplicate it to make it your own)
            if (current.access === "view") { return mapError("not_editable", 403) }
            const next: MapValues = {
                name: current.name ?? current.uid.trim(),
                layers: storedLayers(current.layers),
                basemap: current.basemap ?? null,
                view: parseView(current.view) ?? null,
                coverSha256: current.cover_sha256 ?? null,
            }
            if (!_.isUndefined(data.name)) {
                const name = parseName(data.name)
                if (!name) { return mapError("invalid_name", 400) }
                next.name = name
            }
            if (!_.isUndefined(data.basemap)) {
                const basemap = parseBasemap(data.basemap)
                if (basemap === undefined) { return mapError("invalid_basemap", 400) }
                next.basemap = basemap
            }
            if (!_.isUndefined(data.view)) {
                const view = parseView(data.view)
                if (view === undefined) { return mapError("invalid_view", 400) }
                next.view = view
            }
            if (!_.isUndefined(data.layers)) {
                const layers = await layersOr400(event, data.layers, storedLayers(current.layers))
                if (!("layers" in layers)) { return layers }
                next.layers = layers.layers
            }
            if (!isSameVersion(current.updated_at, data.base_created_at)) { return mapError("conflict", 409) }
            const unchanged = next.name === current.name && next.basemap === (current.basemap ?? null)
                && _.isEqual(next.layers, storedLayers(current.layers)) && _.isEqual(next.view, parseView(current.view) ?? null)
            if (unchanged) { return ResponseJson(await docOf(event, current)) }

            const client = await Client(true)
            try {
                if (!await GuardTransaction(client, "map", event.userInfo?.user?.uid, current.uid.trim())) {
                    return mapError("busy", 409)
                }
                const live = await First<{ updated_at: Date }>(CURRENT_VERSION_SQL, [current.uid], client)
                if (!live) { return ResponseStatusCode(404) }
                if (!isSameVersion(live.updated_at, data.base_created_at)) { return mapError("conflict", 409) }
                await insertVersion(current.uid.trim(), event.userInfo?.user?.uid ?? null, next, client)
                await Query({ text: "COMMIT" }, client)
            } finally {
                // Nothing to do if already COMMITted (warning only)
                await RollbackAndRelease(client)
            }
            SendMapRasterStyle(current.uid.trim(), { bump: true })
            const published = await publishMapLayers(current.uid.trim())
            if (published.length) { AuditLog(POSITION, "public_link_layers", AuditActorOf(event), { map_uid: current.uid.trim(), public: published }) }
            const row = await loadRow(event, uid)
            return row ? ResponseJson(await docOf(event, row)) : ResponseStatusCode(404)
        },
        { role: "user", enableSubPath: true },
    ]

    /** DELETE /maps/:uid - logical delete (adds a deleted_at version; placed layers are not deleted). Response { uid, deleted_at } */
    const delete_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, ...rest] = params.path ?? []
            if (uid && rest.length === 1 && rest[0] === "cover") { return putCover(uid, null, event, true) }
            if (!uid || rest.length) { return ResponseStatusCode(404) }
            // Only the owner and admins can delete (edit sharees cannot either)
            const current = await ownedOr(event, uid)
            if (!("uid" in current)) { return current }
            const client = await Client(true)
            try {
                if (!await GuardTransaction(client, "map", event.userInfo?.user?.uid, current.uid.trim())) {
                    return mapError("busy", 409)
                }
                if (!await First(CURRENT_VERSION_SQL, [current.uid], client)) { return ResponseStatusCode(404) }
                const deleted = await First<{ deleted_at: Date }>(DELETE_SQL, [current.uid, event.userInfo?.user?.uid ?? null], client)
                await Query({ text: "COMMIT" }, client)
                DeleteMapRasterStyle(current.uid.trim())
                return ResponseJson({ uid: current.uid.trim(), deleted_at: new Date(deleted!.deleted_at).toISOString() })
            } finally {
                // Nothing to do if already COMMITted (warning only)
                await RollbackAndRelease(client)
            }
        },
        { role: "user", enableSubPath: true },
    ]

    return {
        get_index,
        post_index,
        put_index,
        delete_index,
    }
}

export default MapsService
