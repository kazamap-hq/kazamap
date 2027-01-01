import { RequestEvent, RequestParams } from "@src/app"
import { ExpressResponse, ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { GuardTransaction } from "@src/manager/db_guard"
import { AuditActorOf, AuditLog } from "@src/manager/audit_log"
import { AliasList, ColumnRef, DescribeUserQuery, QueryRunError, SplitUserSql, ToQueryError, UserStatement } from "@src/manager/query_run"
import { CanUseSql, QueryErrorResponse, WithQueryTransaction } from "@src/manager/query_tx"
import { DescribeLayerColumns, FetchLayerStats, LayerDataExtent, LayerDataSql, StatsSampleOf } from "@src/manager/layer_stats"
import { RasterStyleFor, TableAttributionFor, WatchRasterOverview } from "@src/manager/raster_style"
import { IsStyleJsonFile, type StyleJsonFile, type StyleJsonLayer, StyleJsonResponse } from "@src/manager/style_json"
import {
    BuildTableLayerSql, DeleteTileLayer, EstimateExtent, ExportTileLayerPmtiles, FetchTilePmtilesFile, GetTileDestinations, GetTileLayerJob, GetTileLayers, PatchTileLayer, PatchTileLayerSettings, PostTileLayer, ReadTileServerError, ResolveGeomColumn,
    SeedTileLayer, TABLE_LAYER_SEARCH_PATH, TableLayerError,
    TileLayerRole, TileRoleLogin,
    TileLayerRow, TileUrl, RegisterQueryTileLayer,
    BuildQueryOverviewSql, BuildTableOverviewSql, CheckOverviewSql, LookupTileLayers, OverviewLevelsOf, OverviewSettingOf, SavedOverviewLayerIds, SyncSavedLayerOverview,
    TableOverviewSql, WantsOverview, SetSavedLayerVisibility,
} from "@src/manager/table_layer"
import { HandleResponseRequestParams, HandleResponseServiceDef, ServiceDef } from "@src/router"
import { CanExport, CanUseDestination } from "@src/manager/export_access"
import { FindLayerJob, JobUidFromTextStart, ListLayerSeeds, ParseSseBlock, RecordLayerSeed } from "@src/manager/layer_seeds"
import { Client, First, GetSqlMode, NormalizeSearchPath, Query, RollbackAndRelease, Rows, ValidConfig, pgClient } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { PreferredMediaType } from "kazamap-shared/helpers/accept"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { AppConfig } from "kazamap-shared/types/setup"
import { ServedFonts } from "kazamap-shared/types/map"
import { AnyObject, LAYER_VISIBILITIES, LayerVisibility } from "kazamap-shared/types"
import { UserRole } from "kazamap-shared/types/auth"
import {
    LAYER_NAME_MAX_LENGTH, LAYER_ORIGINS, LAYER_SOURCE_KINDS, LAYER_STATS_MAX_CATEGORIES, LAYER_STATS_MAX_CLASSES, LAYER_STATS_METHODS,
    LAYER_STATS_MIN_CLASSES, LAYER_STYLE_MAX_LAYERS, Layer, LayerErrorReason, LayerOrigin, LayerSourceKind, LayerSourceRequest, LayerStatsMethod,
    LAYER_DESTINATION_USAGES, LayerDestination, LayerDestinationUsage, LayerStyle, LayerTableStatus,
    LAYER_AUTO_SEED_MAX_ZOOM, LayerAutoSeed, LayerAutoSeedMaxZoom,
    LAYER_AUTO_PMTILES_MAX_ZOOM, LayerAutoPmtiles, LayerAutoPmtilesSetting, LayerDatasource, LayerRasterShape, ParseLayerRasterShape,
    LAYER_SIMPLIFY_VALUES, LayerSimplify, LayerOverview, LayerMapsResult,
} from "kazamap-shared/types/layers"
import { RowsFilter, RowsKeyKind, TABLE_LAYER_KEY_PROPERTY, TABLE_OVERVIEW_SETTINGS, TableGeomColumn, TableOverviewSetting } from "kazamap-shared/types/tables"
import { KazaLayer, NormalizeLayer, RepresentativeColor, ValidateLayers } from "kazamap-shared/style"
import { IsLayerDrawable } from "kazamap-shared/style/export"
import _ from "ansuko"
import { TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import pg from "pg"
import { DeletedOrNotFound, VISIBLE_TABLES_SQL, WithUserTable } from "./tables"
import { OwnerLayerRole } from "@src/manager/layer_owner_role"
import { RoleUnchosen } from "@src/manager/role_conn"
import { EffectiveRole, LoadUserRole } from "@src/gateway/auth"
import { NormalizeTags } from "@src/manager/table_meta"
import { LayerAccessSql, LayerHideSqlSql, MapAccessSql, OwnerNames, ReadShares, SetShares } from "@src/manager/shares"
import { PublicLinkAllowed, PublicLinkRole, PublicRoleRequired, ReadPublicLink, SetPublicLink } from "@src/manager/public_link"
import { ImageResponse, ParseCoverImage, ReadImage, StoreImage } from "@src/manager/images"
import { CheckReadableByRole, ShareCheckItem } from "@src/manager/share_check"
import { PublicLinkLayerColumns, ShareBlockReason, ShareCheck, TargetAccess } from "kazamap-shared/types/shares"
import type { PublicLayer } from "kazamap-shared/types/public_link"
import type { QueryTiles } from "kazamap-shared/types/queries"
import { ResolveMapSettings } from "./system"
import { FillText, NameTextsFor, UserLocale } from "@src/manager/mail_texts"

// Saved layers.
//   GET    /layers                   own layers (newest first, no limit: the open map drops layers missing from the list as gone, so the list is never cut)
//   GET    /layers?all=1             admin only: everyone's layers (the "All" list)
//   GET    /layers/:uid              one layer
//   POST   /layers                   create (table / query)
//   PUT    /layers/:uid              partial update (optimistic lock on base_created_at). PATCHes the tile-server when the data changes
//   DELETE /layers/:uid              soft delete + DELETE on the tile-server
//   POST   /layers/:uid/duplicate    duplicate (registered with the tile-server under a new uid)
//   GET    /layers/:uid/columns      data columns (for choosing the styling column and the columns carried in tiles)
//   GET    /layers/:uid/datasource   columns carried in tiles, and for a query layer the SQL given to the tile-server and the proj4 of ?srid= (for the CartoCSS style export)
//   GET    /layers/:uid/extent       initial extent (used by "Open" in the list)
//   POST   /layers/:uid/stats        statistics for styling (manager/layer_stats.ts)
//   POST   /layers/:uid/seed         pre-render tiles (permission: export.access; calls POST /layers/:id/seed of the tile-server)
//   GET    /layers/:uid/jobs/:job    state of a tile-server job (async seed, ...)
//   GET    /layers/:uid/seeds        the layer's seed ledger (layer_seeds) + job state
//   GET    /layers/:uid/destinations output destinations the user may use (?usage=seed | pmtiles)
//   POST   /layers/:uid/export/pmtiles PMTiles export (same permission as seed; always async to the tile-server)
//   GET    /layers/:uid/exports      the layer's PMTiles export ledger + job state
//   GET    /layers/:uid/jobs/:job/file download a PMTiles file from a download destination (the requester or admin; Range is relayed as is)
//
// A layer = data (table or query) + kazamap-format style + the tile-server's layer_id (= map_layers.uid, specified explicitly).
// A style-only change does not call the tile-server (map_configs.style of the tile-server is reserved for png).
// Who may see and edit: the creator (created_user_uid of _live = who wrote the first version) and admin. The list shows only the user's own.
//
// SECURITY (tile-server integration):
// - A write is "INSERT a version into map_layers -> tile-server (POST / PATCH / DELETE) -> COMMIT". If the tile-server fails, ROLLBACK so that
//   map_layers and the tile-server do not drift apart (only a failed COMMIT can drift; accepted trade-off).
// - layer_id is never taken from the client. Only the uid of map_layers (already checked to belong to the owner or an admin) is passed to the tile-server.
// - Layer data is always checked and read with the owner's effective role (asOwner). The pg_role passed to the tile-server is the owner's too.
//   Even if an admin replaces the data of someone else's layer, columns the owner cannot read do not appear in tiles (tiles are served without authentication).
//   If the owner has no pg_role, the tile-server keeps the recorded role (omitting it in PATCH means "unchanged"; this errs on the side of not widening to the connection role).
// - Tiles are served without authentication. layer_id (uid) is random and cannot be guessed, but the list and single fetch are limited to the owner and admin.

const POSITION = "LAYERS"
/** Roles that may also see and edit other people's layers (same as editing metadata in tables.ts). */
const LAYER_ADMIN_ROLES: UserRole[] = ["admin"]
/** Keys a user with shared edit access cannot touch with PUT (the data, and settings that run with the owner's privileges). */
const SHARED_EDIT_FORBIDDEN_KEYS = ["source", "auto_seed_max_zoom", "auto_seed_raster", "auto_pmtiles", "simplify", "overview", "resave_role", "rebuild", "tile_columns"] as const

const layerError = (reason: LayerErrorReason, statusCode: number, detail?: unknown, position = POSITION): ResponseData =>
    ({ ...ResponseApiError({ position, reason, ...(detail ? { detail } : {}) }), statusCode })

const isAdmin = (event: RequestEvent) => LAYER_ADMIN_ROLES.includes(event.userInfo?.user?.role ?? "guest")
const tileEndpoint = () => (GetConfig<AppConfig>("app") || {}).tile_server_endpoint || "/tiles"

// ------------------------------------------------------------------ reads

/** What goes into properties (source says where the layer was built from). */
interface LayerProperties {
    source?: LayerOrigin
    /** Filter of a table layer. */
    filter?: RowsFilter[] | null
    /** How the key of a table layer is decided (to return key_property). */
    key_kind?: RowsKeyKind | null
    /** Table name at build time (a rename does not show in structure_hash, so this is used to decide whether to rebuild). */
    table?: { schema: string, name: string }
    /** Auto-seed zoom (query layers only; null = not set = the tile-server default). */
    auto_seed_max_zoom?: LayerAutoSeedMaxZoom
    /** Image formats of auto seed (query layers only; null = MVT only). */
    auto_seed_raster?: LayerRasterShape | null
    /** Automatic PMTiles re-export (query layers only; null = not set = off). */
    auto_pmtiles?: LayerAutoPmtilesSetting | null
    /** Simplification method (table and query layers; null = not set = default). */
    simplify?: LayerSimplify | null
    /** Zoom simplification ("on" / "off"; null = not set = automatic). */
    overview?: TableOverviewSetting | null
    /** Columns carried in tiles (null = not set = all columns; otherwise sorted, de-duplicated and fitted to the data's columns). */
    tile_columns?: string[] | null
}

interface LayerRow {
    uid: string
    name: string | null
    source_kind: LayerSourceKind
    created_user_uid: string | null
    table_uid: string | null
    table_structure_hash: string | null
    query: string | null
    /** search_path of a query layer (null for ones created before it was saved, and for table layers). */
    search_path: string[] | null
    /** Recorded role (null for older versions = the owner's default role). */
    pg_role: string | null
    geom_column: { geom_column?: string, geom_type?: string | null, geom_srid?: number | null } | null
    style: LayerStyle | null
    color: string | null
    properties: LayerProperties | null
    tags: string[] | null
    /** SHA-256 of the cover image (null when none). */
    cover_sha256: string | null
    created_at: Date
    updated_at: Date
    t_schema: string | null
    t_name: string | null
    t_hash: string | null
    t_visible: boolean
    t_name_matches: boolean
    t_deleted: boolean | null
    /** Permission as seen by the caller (owner covers the owner and admin). */
    access: TargetAccess
    /** Whether sharing was chosen to hide the SQL (false for the owner and admin). */
    hide_sql: boolean
}

// Saved layers and the state of their source tables. $1 = effective role, $2 = the caller, $3 = uid (null for the list), $4 = whether admin,
// $5 = 'owner' (owner and admin only), 'any' (also people it is shared with: GET /layers/:uid, duplicate, edit; includes sharing through a map),
// 'list' (the list: own layers and directly shared ones only; layers visible only through a map are not listed).
// A table's name is returned only when it is visible to the effective role (VISIBLE_TABLES_SQL). If not visible and the last version is a disappearance, it is deleted.
const LAYERS_SQL = `
SELECT l.uid, l.name, l.source_kind, l.created_user_uid, l.table_uid, l.table_structure_hash, l.query, l.search_path, l.pg_role, l.geom_column,
       l.style, l.color, l.properties, l.tags, l.cover_sha256, l.created_at, l.updated_at,
       v.table_schema AS t_schema, v.table_name AS t_name, v.structure_hash AS t_hash,
       v.uid IS NOT NULL AS t_visible,
       COALESCE(cn.nspname = v.table_schema AND c.relname = v.table_name, false) AS t_name_matches,
       d.deleted AS t_deleted, a.access, a.hide_sql
FROM $T{map_layers_live} l
CROSS JOIN LATERAL (SELECT ${LayerAccessSql("l", "$2::text", "$4::boolean", "$5::text <> 'list'")} AS access,
                           ${LayerHideSqlSql("l", "$2::text", "$4::boolean", "$5::text <> 'list'")} AS hide_sql) a
LEFT JOIN (${VISIBLE_TABLES_SQL}) v ON v.uid = l.table_uid
LEFT JOIN pg_catalog.pg_class c ON c.oid = v.table_oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
LEFT JOIN LATERAL (
    SELECT t.deleted_at IS NOT NULL AS deleted FROM $T{tables_info} t
    WHERE t.uid = l.table_uid ORDER BY t.created_at DESC, t.id DESC LIMIT 1
) d ON l.table_uid IS NOT NULL
WHERE a.access IS NOT NULL AND ($5::text <> 'owner' OR a.access = 'owner')
  AND ($3::text IS NULL OR l.uid = $3)
ORDER BY l.updated_at DESC, l.uid
`

const tableStatus = (r: LayerRow): LayerTableStatus | null => {
    if (!r.table_uid) { return null }
    if (!r.t_visible) { return r.t_deleted ? "deleted" : "not_visible" }
    if (!r.t_name_matches) { return "untracked" }
    // Only table layers need rebuilding (the SQL of a query layer was written by the user).
    if (r.source_kind === "table") {
        const saved = r.properties?.table
        if (r.t_hash !== r.table_structure_hash || saved?.schema !== r.t_schema || saved?.name !== r.t_name) { return "changed" }
    }
    return "ok"
}

/**
 * Reads the saved style as the current canonical form (keys are camelCase; the older kebab-case keys are accepted too).
 * The DB was rewritten by a migration, but rows entered by hand or written by an older api are also normalized in responses, comparisons and duplicates.
 * Something that cannot be normalized (a broken row) is returned as is (the webui validation shows the problem).
 */
const storedStyle = (style: LayerStyle | null | undefined): LayerStyle | null => {
    const layers = style?.style?.layers
    if (!style || style.type !== "kazamap" || !Array.isArray(layers)) { return style ?? null }
    try {
        return { ...style, style: { ...style.style, layers: layers.map((l: unknown, i: number) => NormalizeLayer(l, i)) as KazaLayer[] } }
    } catch {
        return style
    }
}

/** Auto-seed settings and state (query layers only). State comes from the tile-server's row (server: null when it cannot be queried). */
const toAutoSeed = (r: LayerRow, tile: TileLayerRow | undefined): LayerAutoSeed | null =>
    r.source_kind === "query"
        ? {
            max_zoom: r.properties?.auto_seed_max_zoom ?? null,
            raster: r.properties?.auto_seed_raster ?? null,
            server: tile
                ? {
                    effective_max_zoom: tile.auto_seed_effective_max_zoom ?? null, strategy: tile.effective_strategy ?? null, last: tile.auto_seed ?? null,
                    raster_last: tile.auto_raster_seed ?? null,
                }
                : null,
        }
        : null

/** Automatic PMTiles re-export settings and state (query layers only). State comes from the tile-server's row (server: null when it cannot be queried). */
const toAutoPmtiles = (r: LayerRow, tile: TileLayerRow | undefined): LayerAutoPmtiles | null =>
    r.source_kind === "query"
        ? {
            setting: r.properties?.auto_pmtiles ?? null,
            server: tile
                ? {
                    strategy: tile.effective_strategy ?? null, last: tile.auto_pmtiles_last ?? null, latest: tile.auto_pmtiles_latest ?? null,
                    raster_last: tile.auto_raster_pmtiles_last ?? null, raster_latest: tile.auto_raster_pmtiles_latest ?? null,
                }
                : null,
        }
        : null

/** Zoom simplification settings and the level that exists on the tile-server (the level rows are read together by toLayers). */
const toOverview = (r: LayerRow, tiles: Map<string, TileLayerRow>): LayerOverview => ({
    setting: OverviewSettingOf(r.properties as Record<string, unknown> | null),
    levels: OverviewLevelsOf(SavedOverviewLayerIds(r.uid.trim()), tiles, tileEndpoint()),
})

const toLayer = (r: LayerRow, tile: TileLayerRow | undefined, tiles: Map<string, TileLayerRow> = new Map(), ownerName: string | null = null): Layer => {
    const uid = r.uid.trim()
    const geomColumn = r.geom_column?.geom_column ?? "geom"
    const keyKind = r.source_kind === "table" ? r.properties?.key_kind ?? null : null
    return {
        uid,
        name: r.name ?? uid,
        source: r.source_kind === "table"
            ? { kind: "table", table_uid: r.table_uid!.trim(), geom_column: geomColumn, filter: r.properties?.filter ?? null }
            : { kind: "query", sql: r.hide_sql ? null : r.query ?? "", geom_column: geomColumn, table_uid: r.table_uid?.trim() ?? null, search_path: r.search_path ?? null },
        origin: r.properties?.source ?? null,
        style: storedStyle(r.style),
        color: r.color ?? null,
        layer_id: uid,
        // When the tile-server cannot be queried, ?v= is not added (tiles are served with max-age=60, so a stale ?v= is not pinned as immutable).
        tile_url: TileUrl({ tile_url_template: tile?.tile_url_template ?? `/tiles/${uid}/{z}/{x}/{y}.pbf`, cache_buster: tile?.cache_buster }, tileEndpoint()),
        source_layer: uid,
        label_columns: tile?.label_columns ?? null,
        tile_columns: r.properties?.tile_columns ?? null,
        key_property: keyKind && keyKind !== "offset" ? TABLE_LAYER_KEY_PROPERTY : null,
        key_kind: keyKind,
        geom_column: geomColumn,
        geom_type: r.geom_column?.geom_type ?? null,
        srid: r.geom_column?.geom_srid ?? tile?.srid ?? null,
        table: r.table_uid
            ? { uid: r.table_uid.trim(), table_schema: r.t_schema, table_name: r.t_name, status: tableStatus(r) }
            : null,
        tags: r.tags ?? [],
        auto_seed: toAutoSeed(r, tile),
        auto_pmtiles: toAutoPmtiles(r, tile),
        // effective comes from the tile-server's row (null when it cannot be queried).
        simplify: { setting: r.properties?.simplify ?? null, effective: tile ? tile.simplify_effective ?? "default" : null },
        overview: toOverview(r, tiles),
        rebuild_failed_at: tile?.last_build_failed_at ?? null,
        // With a split tile-server connection user, the pg_role of a layer created by a user without a role is the api's connection user, which a strict-mode
        // tile-server sees as role_not_configured. A layer with no recorded role (pg_role is NULL) gets the same mark.
        // (A role_not_configured on a layer with a recorded role is an administrator's configuration problem, so it is not marked.)
        // pg_role is NULL both for layers of users without a role and for layers created before roles were recorded. Those get the same mark too
        // when the tile-server side has no connection info for the pg_role; saving again with the current role fixes both.
        role_reselect_required: tile?.role_required === true || (tile?.role_not_configured === true && !r.pg_role && GetSqlMode() === "strict"),
        cover: r.cover_sha256 ?? null,
        visibility: tile?.visibility ?? null,
        access: r.access,
        owner_name: ownerName,
        created_user_uid: r.created_user_uid?.trim() ?? null,
        created_at: new Date(r.created_at).toISOString(),
        updated_at: new Date(r.updated_at).toISOString(),
    }
}

const userUidOf = (event: RequestEvent) => event.userInfo?.user?.uid ?? ""

/**
 * One layer visible to the owner or an admin (null if none). Reading, replacing or deleting the data and changing sharing use this
 * (not opened to people it is shared with; loadShared is opened to them too).
 */
const loadRow = async (event: RequestEvent, uid: string): Promise<LayerRow | null> =>
    First<LayerRow>(LAYERS_SQL, [event.userInfo?.user?.pgRole ?? null, userUidOf(event), uid, isAdmin(event), "owner"])

/** One layer visible to the owner, admin and people it is shared with (view / edit). GET /layers/:uid, duplicate, editing name, style and tags. */
const loadShared = async (event: RequestEvent, uid: string): Promise<LayerRow | null> =>
    First<LayerRow>(LAYERS_SQL, [event.userInfo?.user?.pgRole ?? null, userUidOf(event), uid, isAdmin(event), "any"])

// Version looked up by an array of uids (decides permission for layers placed on a map; $3 = array of uids).
const LAYERS_BY_UIDS_SQL = LAYERS_SQL.replace("AND ($3::text IS NULL OR l.uid = $3)", "AND l.uid = ANY($3::text[])")
if (LAYERS_BY_UIDS_SQL === LAYERS_SQL) { throw new Error("LAYERS_BY_UIDS_SQL: LAYERS_SQL changed") }

/**
 * SECURITY (authorization): whether a shared layer (the viewer is neither owner nor admin) may be handed to the viewer with their current role
 * (strict mode only; the decision is in manager/share_check.ts). Owner and admin are not checked (admin is not restricted; the owner reads with their own role).
 * A table layer first checks that the table is visible to the viewer's role (t_visible in LAYERS_SQL), then runs EXPLAIN of `SELECT *` (tiles carry all columns) on the viewer's connection;
 * a query layer runs EXPLAIN of the saved SQL as is. A layer whose table is gone has no reason to be withheld (the tiles just do not appear).
 */
const blockedReasons = (event: RequestEvent, rows: LayerRow[]) =>
    blockedReasonsFor({ pgRole: event.userInfo?.user?.pgRole, uid: event.userInfo?.user?.uid }, rows)

/** Whom to check (the viewer: the requester, or the default role of the recipient when sharing). */
interface Viewer { pgRole: string | null | undefined, uid: string | undefined }

const blockedReasonsFor = async (viewer: Viewer, rows: LayerRow[]): Promise<Map<string, ShareBlockReason | null>> => {
    const out = new Map<string, ShareBlockReason | null>()
    if (GetSqlMode() !== "strict") {
        rows.forEach(r => out.set(r.uid.trim(), null))
        return out
    }
    const items: ShareCheckItem[] = []
    for (const r of rows) {
        const uid = r.uid.trim()
        if (r.access === "owner") { out.set(uid, null); continue }
        const key = `${uid}:${new Date(r.updated_at).getTime()}`
        if (r.source_kind === "table") {
            if (!r.t_visible) { out.set(uid, r.t_deleted ? null : "no_privilege"); continue }
            items.push({ key, sql: `SELECT * FROM ${pg.escapeIdentifier(r.t_schema!)}.${pg.escapeIdentifier(r.t_name!)}`, searchPath: null })
            continue
        }
        try {
            const stmt = await SplitUserSql(r.query ?? "")
            if (stmt.kind !== "read" || stmt.stmtType !== "SelectStmt") { out.set(uid, "check_failed"); continue }
            items.push({ key, sql: stmt.text, searchPath: r.search_path ?? null })
        } catch {
            out.set(uid, "check_failed")
        }
    }
    const checked = await CheckReadableByRole(viewer.pgRole, viewer.uid, items)
    for (const r of rows) {
        const uid = r.uid.trim()
        if (out.has(uid)) { continue }
        // With no result (should not happen) it is withheld. null means "may be handed over", so ?? cannot be used.
        const key = `${uid}:${new Date(r.updated_at).getTime()}`
        out.set(uid, checked.has(key) ? checked.get(key) ?? null : "check_failed")
    }
    return out
}

/**
 * Notice shown when sharing: among recipients chosen as users, the number of people for whom some layer cannot be handed over with their current default role.
 * Strict mode uses the blockedReasonsFor check. Simple mode does not check (pg_role is not a boundary), but counts table layers whose source table is not
 * visible to the recipient's role (t_visible in LAYERS_SQL; the recipient sees "cannot be shown on the map").
 * Each recipient is judged as having it shared with their own default role (admin is not restricted, so not checked).
 * The caller must already have confirmed owner or admin, and call this after saving the sharing (an unshared layer is invisible to the recipient and not counted). Disabled users are not counted.
 */
export const ShareBlockedUserCount = async (layerUids: string[], userUids: string[]): Promise<ShareCheck> => {
    const count: ShareCheck = { blocked_users: 0, role_required_users: 0, no_role_users: 0, blocked_uids: [], role_required_uids: [], no_role_uids: [] }
    if (!layerUids.length || !userUids.length) { return count }
    const strict = GetSqlMode() === "strict"
    for (const uid of userUids) {
        const user = await LoadUserRole(uid)
        if (!user || user.disabled) { continue }
        const pgRole = EffectiveRole(user, null)
        // Even in simple mode, a regular user who has not chosen a role they may use can see table layers as "cannot be shown on the map", depending on the role they choose.
        // Which role they will choose is unknown, so if someone else's table layer exists they count as a recipient who has not chosen a role.
        const unchosen = !strict && RoleUnchosen(user.role, pgRole, user.pg_roles)
        const rows = await Rows<LayerRow>(LAYERS_BY_UIDS_SQL, [pgRole, uid, layerUids, LAYER_ADMIN_ROLES.includes(user.role), "any"]) ?? []
        const anyBlocked = strict
            ? [...(await blockedReasonsFor({ pgRole, uid }, rows)).values()].some(r => !!r)
            : rows.some(r => r.access !== "owner" && r.source_kind === "table" && (unchosen || !r.t_visible) && !r.t_deleted)
        if (!anyBlocked) { continue }
        // People with no default role can see it once they choose a role, so they are counted separately (strict mode with no role, simple mode with none chosen.
        // In simple mode with an empty set, a user without a role sees it through the connection role). In strict mode, a person with no usable role cannot choose one themselves, so they are separated.
        if (strict && !pgRole && !user.pg_roles?.length) { count.no_role_users++; count.no_role_uids.push(uid) }
        else if ((strict && !pgRole) || unchosen) { count.role_required_users++; count.role_required_uids.push(uid) }
        else { count.blocked_users++; count.blocked_uids.push(uid) }
    }
    return count
}

/** Basis of the response of GET /layers|maps/:uid/share/check: the number of current (user) recipients to whom something cannot be handed over. */
export const ShareCheckOf = (layerUids: string[], users: { user_uid: string }[]): Promise<ShareCheck> =>
    ShareBlockedUserCount(layerUids, users.map(u => u.user_uid))

/** For each layer placed on a map: the permission, name and reasons it cannot be handed over, as seen by the viewer (invisible layers are left out). */
export interface LayerState {
    access: TargetAccess
    name: string
    blocked: ShareBlockReason | null
}

export const LayerStates = async (event: RequestEvent, uids: string[]): Promise<Map<string, LayerState>> => {
    const out = new Map<string, LayerState>()
    if (!uids.length) { return out }
    const rows = await Rows<LayerRow>(LAYERS_BY_UIDS_SQL, [event.userInfo?.user?.pgRole ?? null, userUidOf(event), uids, isAdmin(event), "any"]) ?? []
    const blocked = await blockedReasons(event, rows)
    for (const r of rows) {
        const uid = r.uid.trim()
        out.set(uid, { access: r.access, name: r.name ?? uid, blocked: blocked.has(uid) ? blocked.get(uid) ?? null : "check_failed" })
    }
    return out
}

/**
 * SECURITY (authorization): the layers of a map that may be handed to the viewer, for the map's style.json (called by service/maps.ts).
 * Same condition as GET /layers/:uid: owner, admin or shared (also through the map), and in strict mode readable with the current role.
 */
export const StyleLayersOf = async (event: RequestEvent, uids: string[]): Promise<StyleJsonLayer[]> => {
    if (!uids.length) { return [] }
    const rows = await Rows<LayerRow>(LAYERS_BY_UIDS_SQL, [event.userInfo?.user?.pgRole ?? null, userUidOf(event), uids, isAdmin(event), "any"]) ?? []
    const blocked = await blockedReasons(event, rows)
    const ok = rows.filter(r => blocked.has(r.uid.trim()) && !blocked.get(r.uid.trim()))
    return (await toLayers(ok)).map(layer => ({ layer, drawable: IsLayerDrawable(layer) }))
}

/** Target only the owner and admin may open. Someone who can see it but is not the owner gets 403 not_owner; if not visible, 404. */
const loadOwnedOr = async (event: RequestEvent, uid: string): Promise<LayerRow | ResponseData> => {
    const row = await loadRow(event, uid)
    if (row) { return row }
    return await loadShared(event, uid) ? layerError("not_owner", 403) : ResponseStatusCode(404)
}

/**
 * Row -> response. cache_buster is asked from the tile-server (tiles is used when given). Rows of the zoom simplification levels (`<uid>-ov<n>`) are read together
 * (whether a level exists is decided by whether the tile-server has it).
 */
const toLayers = async (rows: LayerRow[], tiles?: Map<string, TileLayerRow>): Promise<Layer[]> => {
    const uids = rows.map(r => r.uid.trim())
    const overviewIds = uids.flatMap(SavedOverviewLayerIds)
    const known = tiles
        ? new Map([...tiles, ...await GetTileLayers(overviewIds)])
        : await GetTileLayers([...uids, ...overviewIds])
    const names = await OwnerNames(rows.map(r => r.created_user_uid))
    return rows.map(r => toLayer(r, known.get(r.uid.trim()), known, names.get(r.created_user_uid?.trim() ?? "") ?? null))
}

/**
 * SECURITY (authorization, entry without sign-in): layers handed out through a public link (called by service/public.ts).
 * The caller passes the uids of the public link's targets (layers placed on a map, published layers). There is no viewer here, so it is not treated as the owner's;
 * strict mode applies the same check as for shared recipients using the public role (publicRole) (same view handling as shared layers: access = view, into blockedReasonsFor).
 * Layers that cannot be handed over (gone, failing the check) are left out of the Map. Only what is needed to draw is returned (PublicLayer; no SQL, source table, owner, tags or permission).
 */
export const PublicLayersOf = async (uids: string[], publicRole: string | null): Promise<Map<string, PublicLayer>> => {
    const out = new Map<string, PublicLayer>()
    if (!uids.length) { return out }
    // Looked up regardless of owner and permission (admin = true). How tables are seen in strict mode uses the public role (VISIBLE_TABLES_SQL).
    const strict = GetSqlMode() === "strict"
    const loaded = await Rows<LayerRow>(LAYERS_BY_UIDS_SQL, [strict ? publicRole : null, "", uids, true, "any"]) ?? []
    const rows = loaded.map(r => ({ ...r, access: "view" as const, hide_sql: true }))
    const blocked = await blockedReasonsFor({ pgRole: publicRole, uid: undefined }, rows)
    const ok = rows.filter(r => blocked.has(r.uid.trim()) && !blocked.get(r.uid.trim()))
    if (!ok.length) { return out }
    for (const l of await toLayers(ok)) {
        out.set(l.uid, {
            uid: l.uid, name: l.name, style: l.style, color: l.color, layer_id: l.layer_id, tile_url: l.tile_url, source_layer: l.source_layer,
            label_columns: l.label_columns, key_property: l.key_property, key_kind: l.key_kind, geom_column: l.geom_column, geom_type: l.geom_type,
            srid: l.srid, overview: l.overview, updated_at: l.updated_at,
        })
    }
    return out
}

/**
 * SECURITY (authorization): makes the layers shown through a public link public in strict-mode serving (viewers without sign-in get no permission, so tiles are served as public).
 * Only layers that pass the public link check (PublicLayersOf = the public role in strict mode).
 * A map's public link covers every placed layer (whoever owns it; same as what the link shows, see service/public.ts). Callers: the owner or admin who creates or recreates a public link,
 * and the person who saves a map that has a live public link (publishMapLayers in maps.ts).
 * Stopping the link does not return layers to private by default (UnpublishPublicLinkLayers does it only when chosen). Once public, a layer can be read without permission by anyone who knows layer_id (same level as before).
 * Layers that are already public are not sent again. A tile-server failure is only logged (the link was made; recreating or saving sends it again).
 * Returns the uids made public.
 */
export const PublishPublicLinkLayers = async (uids: string[]): Promise<string[]> => {
    if (!uids.length) { return [] }
    const passed = [...(await PublicLayersOf(_.uniq(uids), PublicLinkRole())).keys()]
    const tiles = await GetTileLayers(passed)
    const done: string[] = []
    for (const uid of passed.filter(u => tiles.get(u)?.visibility !== "public")) {
        try {
            if (await SetSavedLayerVisibility(uid, "public")) { done.push(uid) }
        } catch (e) {
            console.warn("[LAYERS]", "failed to make a public-link layer public", uid, (e as Error)?.message)
        }
    }
    return done
}

/**
 * SECURITY (authorization): columns carried in tiles of the layers shown through a public link (tile_columns of PublicLinkState, in the order of uids).
 * Only layers that pass the public link check (PublicLayersOf), like PublishPublicLinkLayers. A layer with tile_columns decided uses that value (already fitted to the data's columns on save);
 * a layer with all columns looks up the current data columns with the owner's privileges (withLayerData = asOwner; LIMIT 0, no rows read). If that fails, columns: null.
 * Called for the owner and admin of the public link (GET / PUT of .../share/public). Returns only column names (no values).
 */
export const PublicLinkTileColumns = async (event: RequestEvent, uids: string[]): Promise<PublicLinkLayerColumns[]> => {
    const ordered = _.uniq(uids)
    if (!ordered.length) { return [] }
    const passed = new Set((await PublicLayersOf(ordered, PublicLinkRole())).keys())
    const rows = new Map((await Rows<LayerRow>(LAYERS_BY_UIDS_SQL, [null, "", ordered.filter(u => passed.has(u)), true, "any"]) ?? []).map(r => [r.uid.trim(), r]))
    const out: PublicLinkLayerColumns[] = []
    for (const uid of ordered) {
        const row = rows.get(uid)
        if (!row) { continue }
        const setting = row.properties?.tile_columns ?? null
        let columns = setting
        if (!setting) {
            columns = null
            await withLayerData(event, row, POSITION, async (client, data) => {
                columns = (await DescribeLayerColumns(client, data)).map(c => c.name)
                return ResponseJson([])
            }).catch(e => console.warn("[LAYERS]", "could not describe the columns of a public-link layer", uid, (e as Error)?.message))
        }
        out.push({ layer_uid: uid, name: row.name ?? uid, all: !setting, columns })
    }
    return out
}

/** Layers shown by live public links (excluding the public link given by except). $1 = kind to exclude, $2 = uid to exclude, $3 = array of uids to check. */
const LIVE_PUBLIC_LAYERS_SQL = `
SELECT DISTINCT x.uid FROM (
    SELECT s.target_uid AS uid FROM $T{shares_live} s
    WHERE s.scope = 'public' AND s.token IS NOT NULL AND s.target_kind = 'layer' AND NOT (s.target_kind = $1 AND s.target_uid = $2)
    UNION ALL
    SELECT e->>'layer_uid' AS uid FROM $T{shares_live} s
    JOIN $T{maps_live} m ON m.uid = s.target_uid AND json_typeof(m.layers) = 'array'
    CROSS JOIN LATERAL pg_catalog.json_array_elements(m.layers) e
    WHERE s.scope = 'public' AND s.token IS NOT NULL AND s.target_kind = 'map' AND NOT (s.target_kind = $1 AND s.target_uid = $2)
) x
WHERE x.uid = ANY($3::text[])
`

/**
 * SECURITY (authorization): when stopping a public link with "make private" chosen (make_private), returns the layers shown by that link to private.
 * Layers shown by other live public links are not returned (so the tiles of those links do not become 403). Nothing is sent for layers that are not public
 * (a layer made public through the API is returned if this link shows it: explicit and link-derived publication are not tracked separately). The caller has already confirmed owner or admin.
 * Returns the uids returned to private (tile-server failures are only logged).
 */
export const UnpublishPublicLinkLayers = async (uids: string[], except: { kind: "map" | "layer", uid: string }): Promise<string[]> => {
    if (!uids.length) { return [] }
    const keep = new Set(((await Rows<{ uid: string }>(LIVE_PUBLIC_LAYERS_SQL, [except.kind, except.uid, _.uniq(uids)])) ?? []).map(r => r.uid.trim()))
    const targets = _.uniq(uids).filter(u => !keep.has(u))
    const tiles = await GetTileLayers(targets)
    const done: string[] = []
    for (const uid of targets.filter(u => tiles.get(u)?.visibility === "public")) {
        try {
            if (await SetSavedLayerVisibility(uid, "private")) { done.push(uid) }
        } catch (e) {
            console.warn("[LAYERS]", "failed to make a public-link layer private", uid, (e as Error)?.message)
        }
    }
    return done
}

/** Whether a public link can be opened (allowed, and in strict mode a public role exists). */
export const PublicLinkOpen = (): boolean => PublicLinkAllowed() && !PublicRoleRequired()

// ------------------------------------------------------------------ input validation

const parseName = (v: unknown): string | null => {
    const name = typeof v === "string" ? v.trim() : ""
    return name && name.length <= LAYER_NAME_MAX_LENGTH ? name : null
}

/**
 * Validates a style and normalizes it to the kazamap format (ValidateLayers -> NormalizeLayer). MapLibre format and mixed sublayers are accepted.
 * A font (text-font) must be one that is currently served, else 400 (if a font is later removed from app.yaml, a style with labels in it cannot be saved until fixed).
 * null means no style (the webui draws with the default style). Returns StyleIssue[] on problems.
 * The same validation applies to a map item's map-specific style (maps.ts).
 */
export const ParseLayerStyle = (v: unknown): { style: LayerStyle | null } | { issues: unknown[] } | { invalid: true } => {
    if (v === null) { return { style: null } }
    const s = v as AnyObject | undefined
    const layers = s?.style?.layers
    if (!_.isPlainObject(s) || s!.type !== "kazamap" || !_.isPlainObject(s!.style) || s!.style.version !== 1 || !Array.isArray(layers)
        || layers.length > LAYER_STYLE_MAX_LAYERS) {
        return { invalid: true }
    }
    // text-font only from the served fonts (map.fonts in app.yaml).
    const issues = ValidateLayers(layers, { fonts: ServedFonts(ResolveMapSettings(GetConfig<AppConfig>("app") || null)) })
    if (issues.length > 0) { return { issues } }
    return { style: { type: "kazamap", style: { version: 1, layers: layers.map((l: unknown, i: number) => NormalizeLayer(l, i)) as KazaLayer[] } } }
}

/** Style response (ResponseData on 400). */
const styleOr400 = (v: unknown): { style: LayerStyle | null } | ResponseData => {
    const parsed = ParseLayerStyle(v)
    if ("issues" in parsed) { return layerError("invalid_style", 400, parsed.issues) }
    if ("invalid" in parsed) { return layerError("invalid_style", 400) }
    return parsed
}

/** auto_seed_max_zoom of the body. undefined when omitted, "invalid" for a wrong shape (400 invalid_auto_seed). */
const parseAutoSeedMaxZoom = (v: unknown): LayerAutoSeedMaxZoom | undefined | "invalid" => {
    if (_.isUndefined(v)) { return undefined }
    if (v === null || v === false) { return v }
    return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= LAYER_AUTO_SEED_MAX_ZOOM ? v as number : "invalid"
}

/** auto_seed_raster of the body. undefined when omitted, "invalid" for a wrong shape (400 invalid_auto_seed). */
const parseAutoSeedRaster = (v: unknown): LayerRasterShape | null | undefined | "invalid" => ParseLayerRasterShape(v)

/** simplify of the body. undefined when omitted, "invalid" unless "coverage" or null (400 invalid_simplify). */
const parseSimplify = (v: unknown): LayerSimplify | null | undefined | "invalid" => {
    if (_.isUndefined(v)) { return undefined }
    if (v === null) { return null }
    return LAYER_SIMPLIFY_VALUES.includes(v as LayerSimplify) ? v as LayerSimplify : "invalid"
}

/** overview (zoom simplification) of the body. undefined when omitted, "invalid" unless "on", "off" or null (400 invalid_overview). */
const parseOverview = (v: unknown): TableOverviewSetting | null | undefined | "invalid" => {
    if (_.isUndefined(v)) { return undefined }
    if (v === null) { return null }
    return TABLE_OVERVIEW_SETTINGS.includes(v as TableOverviewSetting) ? v as TableOverviewSetting : "invalid"
}

/** auto_pmtiles of the body. undefined when omitted, "invalid" for a wrong shape (400 invalid_auto_pmtiles). Whether the destination is usable is checked by checkAutoPmtilesAccess. */
const parseAutoPmtiles = (v: unknown): LayerAutoPmtilesSetting | null | undefined | "invalid" => {
    if (_.isUndefined(v)) { return undefined }
    if (v === null) { return null }
    const o = v as AnyObject
    if (!_.isPlainObject(o) || Object.keys(o).some(k => !["max_zoom", "destination", "raster"].includes(k))) { return "invalid" }
    if (!Number.isInteger(o.max_zoom) || o.max_zoom < 0 || o.max_zoom > LAYER_AUTO_PMTILES_MAX_ZOOM) { return "invalid" }
    if (!_.isNil(o.destination) && (!_.isString(o.destination) || o.destination === "")) { return "invalid" }
    // Also exports raster PMTiles (when absent only MVT: saved with the same value as before).
    const raster = ParseLayerRasterShape(o.raster)
    if (raster === "invalid") { return "invalid" }
    return { max_zoom: o.max_zoom, destination: o.destination ?? null, ...(raster ? { raster } : {}) }
}

/** source of the body. null for a wrong shape (400 invalid_source). */
/** Upper limit of tile_columns (same as map_configs.columns of the tile-server = the PG limit of columns per table) and name length (PG identifier). */
const TILE_COLUMNS_MAX = 1600
const TILE_COLUMN_NAME_MAX = 63

/** Columns carried in tiles: an array of strings or null. Sorted and de-duplicated (an empty array means no attributes). undefined when omitted. */
const parseTileColumns = (v: unknown): string[] | null | undefined | "invalid" => {
    if (_.isUndefined(v)) { return undefined }
    if (v === null) { return null }
    if (!Array.isArray(v) || v.length > TILE_COLUMNS_MAX) { return "invalid" }
    if (!v.every(c => typeof c === "string" && c.length >= 1 && c.length <= TILE_COLUMN_NAME_MAX)) { return "invalid" }
    return _.sortBy(_.uniq(v as string[]))
}

/**
 * SECURITY (identifiers): fits tile_columns to the data's columns (PreparedSource.propertyNames). null (all columns) is kept.
 * With strict (tile_columns was sent in this request), a name missing from the result is invalid. Otherwise (rebuilding with the recorded value, duplicating) it is silently dropped
 * (the carried columns only shrink).
 */
const fitTileColumns = (setting: string[] | null, propertyNames: readonly string[], strict: boolean): string[] | null | "invalid" => {
    if (!setting) { return null }
    if (strict && setting.some(c => !propertyNames.includes(c))) { return "invalid" }
    return setting.filter(c => propertyNames.includes(c))
}

/**
 * Columns sent to the tile-server. The key of a table layer (TABLE_LAYER_KEY_PROPERTY) is always carried even when columns are narrowed
 * (needed to match the grid with features and for clicking a feature; not shown in Layer.tile_columns). Not added for tables without a key (offset) and for query layers.
 */
const tileColumnsPayload = (setting: string[] | null, sourceKind: LayerSourceKind, keyKind: RowsKeyKind | null | undefined): string[] | null =>
    setting ? [...setting, ...(sourceKind === "table" && keyKind && keyKind !== "offset" ? [TABLE_LAYER_KEY_PROPERTY] : [])] : null

const parseSource = (v: unknown): LayerSourceRequest | null => {
    const s = v as AnyObject | undefined
    if (!_.isPlainObject(s) || !LAYER_SOURCE_KINDS.includes(s!.kind)) { return null }
    if (s!.kind === "table") {
        if (typeof s!.table_uid !== "string" || typeof s!.geom_column !== "string") { return null }
        if (!_.isNil(s!.filter) && !Array.isArray(s!.filter)) { return null }
        return { kind: "table", table_uid: s!.table_uid, geom_column: s!.geom_column, filter: _.isEmpty(s!.filter) ? null : s!.filter }
    }
    if (typeof s!.sql !== "string" || !Number.isInteger(s!.geom_column)) { return null }
    if (!_.isNil(s!.table_uid) && typeof s!.table_uid !== "string") { return null }
    const searchPath = NormalizeSearchPath(s!.search_path)
    if (searchPath === undefined) { return null }
    return { kind: "query", sql: s!.sql, geom_column: s!.geom_column, table_uid: s!.table_uid ?? null, search_path: searchPath }
}

// ------------------------------------------------------------------ preparing the data (checked with the effective role)

type PreparedSource =
    | {
        kind: "table"
        tableUid: string
        sql: string
        values: unknown[]
        geom: TableGeomColumn
        keyKind: RowsKeyKind
        structureHash: string | null
        tableName: { schema: string, name: string }
        filter: RowsFilter[] | null
        /** SQL of the zoom simplification level (null when it cannot be checked). */
        overview: TableOverviewSql[] | null
        /** Columns carried in tile properties (excluding the geometry column and the key; used to match tile_columns). */
        propertyNames: string[]
    }
    | {
        kind: "query", userSql: string, sql: string, geomName: string, tableUid: string | null, structureHash: string | null
        /** search_path to save (when not specified, the default resolved in the checking transaction). */
        searchPath: string[]
        /** Position of a result column -> name of the tile attribute (QueryTiles.properties). */
        properties: (string | null)[]
        /** SQL of the zoom simplification level (null when it cannot be checked). */
        overview: TableOverviewSql[] | null
        /** Columns carried in tile properties (excluding the geometry column; used to match tile_columns). */
        propertyNames: string[]
    }

/**
 * source used internally (for a duplicate, the geometry column of a query is specified by the saved name).
 * The saved search_path may be null (a layer created before it was saved; then it runs with the connection default and the resolved value is saved again).
 */
type SourceInput = LayerSourceRequest | { kind: "query", sql: string, geom_name: string, table_uid: string | null, search_path: string[] | null }

/** Appends _2, _3 ... to duplicate column names to make them unique (MVT properties and the tile-server's column list must be unique). */
const uniqueNames = (names: string[]) => {
    const used = new Set<string>()
    return names.map(n => {
        let name = n || "column"
        for (let k = 2; used.has(name); k++) { name = `${n}_${k}` }
        used.add(name)
        return name
    })
}

/**
 * The event used to build and read a layer's data (the owner's effective role). Only role / pgRole of userInfo.user are replaced
 * (uid stays the writer because it is used as the guard mark).
 * SECURITY (authorization): the role is **the role recorded on the layer**. null when it is not among the roles the owner may use any more (removed).
 * A layer of an older version with no record uses the owner's default role (as before). null when the owner does not exist (deleted) or the role is gone from PG (DROPped).
 * The owner viewing it decides the same way (otherwise, with no record, it would read with the owner's current role, and only an owner who switched roles
 * could differ from the tiles; DROPped roles were not looked at).
 * edit: when the owner replaces the source, it is rebuilt with the owner's current role and recorded again.
 */
const asOwner = async (event: RequestEvent, row: LayerRow, opts: { edit?: boolean } = {}): Promise<RequestEvent | null> => {
    const user = event.userInfo?.user
    const owner = row.created_user_uid?.trim()
    if (!user || !owner) { return null }
    if (owner === user.uid) {
        // When the owner replaces the source, the current event is used as is (rebuilt with the current role and recorded again).
        if (opts.edit) { return event }
        // When the owner views: the recorded role, or for an older version with no record the default role (the same decision as OwnerLayerRole used when others view.
        // The set and the default are the session values the router re-read). If it equals the current role, the current event is used as is (a role missing from PG already got 403 from the router).
        // With no record: EffectiveRole (a regular user with a single-role set and no default gets that role).
        // With two or more roles and no default: undefined (if it differs from the current role, RoleMissingFor below gives 403 role_required).
        const pgRoles = user.pgRoles ?? []
        const target = row.pg_role ?? EffectiveRole({ role: user.role, pg_role: user.defaultPgRole ?? null, pg_roles: pgRoles }, null) ?? undefined
        if (target === user.pgRole) { return event }
        // If the recorded role was removed or is missing from PG (DROPped), it is not read (owner_unavailable).
        if (row.pg_role && !pgRoles.includes(row.pg_role)) { return null }
        if (target && (await LoadUserRole(owner))?.missing_roles.includes(target)) { return null }
        // Even if the current role is changed, the layer runs with the recorded role.
        return Object.assign(Object.create(event) as RequestEvent, { userInfo: { ...event.userInfo, user: { ...user, pgRole: target } } })
    }
    const decided = await OwnerLayerRole(owner, row.pg_role ?? null)
    if (!decided) { return null }
    // To keep the Request methods, the event is made the prototype and only userInfo is overridden.
    return Object.assign(Object.create(event) as RequestEvent, {
        // The set is the owner's too (with the viewer's set, RoleMissingFor would mistake the owner's missing role for "not chosen").
        userInfo: { ...event.userInfo, user: { ...user, role: decided.owner.role, pgRole: decided.pgRole ?? undefined, pgRoles: decided.owner.pg_roles } },
    })
}

// Table recorded on the layer (only if visible to the effective role). $1 = effective role, $2 = uid.
const LAYER_TABLE_SQL = `SELECT v.uid, v.structure_hash FROM (${VISIBLE_TABLES_SQL}) v WHERE v.uid = $2`

/**
 * Builds the SQL of a table layer and checks it by running it with LIMIT 0 as the effective role (same path as POST /tables/:uid/layer).
 * The difference is that all columns are carried (allColumns of BuildTableLayerSql). See BuildTableLayerSql and WithUserTable for SECURITY.
 * Errors match POST /tables/:uid/layer (404 / 410 table_deleted / 409 rescan_required / 400 invalid_geom_column / 422 unknown_srid / 403).
 */
const prepareTable = async (event: RequestEvent, src: Extract<LayerSourceRequest, { kind: "table" }>, position: string): Promise<PreparedSource | ResponseData> => {
    let prepared: PreparedSource | undefined
    const res = await WithUserTable(src.table_uid, event, position, async (client, meta) => {
        const built = BuildTableLayerSql(meta, src.geom_column, src.filter, { allColumns: true })
        await Query({ text: `SELECT * FROM (${built.sql}) s LIMIT 0`, values: built.values, expandSchema: false }, client)
        prepared = {
            kind: "table",
            tableUid: meta.uid.trim(),
            sql: built.sql,
            values: built.values,
            geom: built.geom,
            keyKind: built.plan.keyKind,
            structureHash: meta.structure_hash ?? null,
            tableName: { schema: meta.table_schema, name: meta.table_name },
            filter: src.filter ?? null,
            // A saved table layer can build a level even with a filter (the filter does not change, so the cache does not keep growing).
            overview: await CheckOverviewSql(client, BuildTableOverviewSql(meta, built), meta.uid.trim()),
            propertyNames: built.propertyNames,
        }
        return ResponseJson([])
    }, { onMissing: DeletedOrNotFound(src.table_uid, event, position) })
    return prepared ?? res
}

/**
 * Builds the SQL of a query layer (the form given to the tile-server). The geometry column is chosen by position (body) or by the saved name (duplicate, stats; looked up by the name at rebuild time).
 * null when it cannot be chosen. See prepareQuery below for SECURITY (stats wraps the same SQL as a subquery to aggregate).
 */
/** OID of jsonb (ST_AsMVT opens a jsonb column into attributes of its keys, so it does not go in under the column name). */
const JSONB_OID = 3802

const buildQueryLayerSql = async (client: pgClient, stmt: UserStatement, postgis: string | null, pick: { index: number } | { name: string }) => {
    const described = await DescribeUserQuery(client, stmt, postgis)
    const keep = described.columns.flatMap((_c, i) => described.geo[i] ? [] : [i])
    const candidates = described.columns.flatMap((_c, i) => described.geo[i] ? [i] : [])
    const nameOf = (geomIndex: number) => {
        const cols = [...keep, geomIndex].sort((a, b) => a - b)
        return uniqueNames(cols.map(i => described.columns[i].name))[cols.indexOf(geomIndex)]
    }
    const geomIndex = "name" in pick ? candidates.find(i => nameOf(i) === pick.name) : pick.index
    if (!Number.isInteger(geomIndex) || !described.geo[geomIndex!] || !postgis) { return null }
    const cols = [...keep, geomIndex!].sort((a, b) => a - b)
    const names = uniqueNames(cols.map(i => described.columns[i].name))
    const select = cols.map((i, k) => {
        const ref = described.geo[i] === "geography" ? `${ColumnRef(i)}::${pg.escapeIdentifier(postgis)}.geometry` : ColumnRef(i)
        return `${ref} AS ${pg.escapeIdentifier(names[k])}`
    })
    // Position of a result column -> name of the tile attribute (null for the geometry column and jsonb, which ST_AsMVT opens into its keys; POST /queries/tiles).
    const properties = described.columns.map((c, i) => {
        const k = cols.indexOf(i)
        return k < 0 || i === geomIndex || c.type_oid === JSONB_OID ? null : names[k]
    })
    return {
        sql: `SELECT ${select.join(", ")} FROM (\n${stmt.text}\n) AS q${AliasList(described.columns.length)}`,
        properties,
        /** The part before the user's SQL in the SQL wrapped for the LIMIT 0 check (to map an error position back to the user's SQL). */
        head: `SELECT * FROM (SELECT ${select.join(", ")} FROM (\n`,
        geomName: names[cols.indexOf(geomIndex!)],
        /** Names of the columns other than the geometry column (after renaming; carried in tile properties). */
        propertyNames: names.filter((_n, k) => cols[k] !== geomIndex),
    }
}

/**
 * Builds and checks the SQL of a query layer.
 *
 * SECURITY (SQL, role switching):
 * - The SQL given to the tile-server is `SELECT q.c1 AS "name", ..., q.cG AS "geom" FROM (\n<user SQL>\n) AS q(c1, ..., cN)`.
 *   Other geometry / geography columns are dropped (an MVT feature has one geometry). Names are renamed to avoid duplicates.
 * - The tile-server does not rewrite the SQL (it does not expand $T{ and the like; $n is bound to the registered values, empty here). SQL that uses real
 *   parameters ($1 etc.) gets a PG error (400 query_error) in the LIMIT 0 check below.
 * - Before registering, it is run with LIMIT 0 under the effective role of the layer's owner (event; same as the query execution path WithQueryTransaction) to check privileges.
 * - The tile-server runs SET LOCAL ROLE pg_role on its own connection role and runs the user's SQL as a subquery on every tile (functions run as pg_role too).
 *   In simple mode the user's SQL can return to the tile-server's connection role with set_config('role', 'none', true).
 *   In strict mode the tile-server also runs on the pg_role login connection: the api sends `role_login: true`, and if the tile-server cannot use a login connection it is 403 role_not_configured.
 * - search_path: when specified, it is checked and saved in that order. Otherwise current_schemas(false) of the checking transaction (after switching to the owner's effective role)
 *   is saved ("$user" is expanded). The same order is passed to the tile-server, so even if the default of the api's and the tile-server's connection roles differ, the same names resolve as when checked.
 */
const prepareQuery = async (
    event: RequestEvent, src: Extract<SourceInput, { kind: "query" }>, position: string, actor: RequestEvent = event, { overview = true }: { overview?: boolean } = {},
): Promise<PreparedSource | ResponseData> => {
    // Both the person writing the SQL (actor) and the owner of the role that runs it (event) must be allowed to use SQL.
    if (!CanUseSql(actor) || !CanUseSql(event)) { return QueryErrorResponse(position, "forbidden", 403) }
    let stmt: UserStatement
    try {
        stmt = await SplitUserSql(src.sql)
    } catch (e) {
        if (e instanceof QueryRunError) { return QueryErrorResponse(position, e.reason, e.statusCode, e.pgMessage, e.detail) }
        throw e
    }
    const pgRole = event.userInfo?.user?.pgRole ?? null
    let prepared: PreparedSource | undefined
    const res = await WithQueryTransaction(event, position, async (client, postgis) => {
        const built = await buildQueryLayerSql(client, stmt, postgis, "geom_name" in src ? { name: src.geom_name } : { index: src.geom_column })
        if (!built) { return QueryErrorResponse(position, "invalid_geom_column", 400) }
        try {
            await Query({ text: `SELECT * FROM (${built.sql}) AS s LIMIT 0`, expandSchema: false }, client)
        } catch (e) {
            throw ToQueryError(e, stmt, built.head.length)
        }
        const searchPath = src.search_path
            ?? (await First<{ path: string[] }>("SELECT pg_catalog.current_schemas(false)::text[] AS path", [], client))?.path ?? []
        prepared = {
            kind: "query", userSql: stmt.text, sql: built.sql, geomName: built.geomName, tableUid: null, structureHash: null, searchPath,
            properties: built.properties,
            propertyNames: built.propertyNames,
            // A query layer wraps the SQL and collects it on a grid. The ad hoc query layer (POST /queries/tiles) does not.
            overview: overview ? await CheckOverviewSql(client, BuildQueryOverviewSql(postgis, built.sql, built.geomName), "query") : null,
        }
        return ResponseJson([])
    }, "query", src.search_path ?? null)
    if (!prepared) { return res }
    // The table to record is only one visible to the effective role (not recorded if invisible, as before).
    if (src.table_uid) {
        const table = await First<{ uid: string, structure_hash: string | null }>(LAYER_TABLE_SQL, [pgRole, src.table_uid])
        if (table && prepared.kind === "query") {
            prepared.tableUid = table.uid.trim()
            prepared.structureHash = table.structure_hash
        }
    }
    return prepared
}

/** event is the owner of the role that reads the data (asOwner); actor is the writer. */
const prepareSource = (event: RequestEvent, src: SourceInput, position: string, actor: RequestEvent = event) =>
    src.kind === "table" ? prepareTable(event, src, position) : prepareQuery(event, src, position, actor)

const isPrepared = (v: PreparedSource | ResponseData): v is PreparedSource => "kind" in v

/**
 * Body sent to the tile-server (shared by POST / PATCH). A table layer is direct (edits show at once); a query layer is auto, as before.
 * search_path is always sent (omitting it in PATCH keeps the recorded order, so it would remain after changing from a query to a table).
 * A table layer uses only pg_catalog (TABLE_LAYER_SEARCH_PATH). auto_seed_max_zoom, auto_seed_raster and auto_pmtiles are always sent for the same reason (null for table layers).
 * simplify is always sent too (table and query layers; null is the default).
 */
const tilePayload = (
    p: PreparedSource, tileRole: string, pgRole: string | null, autoSeedMaxZoom: LayerAutoSeedMaxZoom = null, autoPmtiles: LayerAutoPmtilesSetting | null = null,
    simplify: LayerSimplify | null = null, autoSeedRaster: LayerRasterShape | null = null, tileColumns: string[] | null = null,
): Record<string, unknown> => ({
    sql: p.sql,
    search_path: p.kind === "query" ? p.searchPath : TABLE_LAYER_SEARCH_PATH,
    values: p.kind === "table" ? p.values : [],
    geom_column: p.kind === "table" ? p.geom.name : p.geomName,
    cache_mode: p.kind === "table" ? "direct" : "auto",
    auto_seed_max_zoom: p.kind === "query" ? autoSeedMaxZoom : null,
    auto_seed_raster: p.kind === "query" ? autoSeedRaster : null,
    auto_pmtiles: p.kind === "query" ? autoPmtiles : null,
    simplify,
    // Columns carried in tiles (fitted by fitTileColumns). Always sent (omitting it in a rebuilding PATCH keeps the recorded value).
    columns: tileColumnsPayload(tileColumns, p.kind, p.kind === "table" ? p.keyKind : null),
    tags: ["kazamap:map_layer", ...(p.tableUid ? [`kazamap:table:${p.tableUid}`] : [])],
    // A user without pg_role gets the name of the api's connection role (TileLayerRole).
    pg_role: tileRole,
    // In strict mode the tile-server is also asked to use a login connection.
    ...TileRoleLogin(pgRole),
})

/**
 * Brings the levels of a saved layer in line with the tile-server. Settings and the estimated row count (the tile-server's layer row) decide whether to build; if so it registers with the
 * prepared SQL (for a rebuild, it rebuilds as a data replacement); if not it deletes. Failures are only logged.
 * Levels change, so the raster style is also sent again once the levels are done (immediately when they were deleted).
 */
const syncOverview = async (
    uid: string, p: PreparedSource, setting: TableOverviewSetting | null, estimate: number | null | undefined, pgRole: string | null, rebuild: boolean,
): Promise<void> => {
    const wanted = WantsOverview(setting, estimate)
    // If nothing is to be built and nothing was ever built (just before building), do nothing. Deleting happens only on data replacement or setting change (so a 404 DELETE is not sent at build time).
    if (!wanted && !rebuild) { return }
    await SyncSavedLayerOverview(uid, wanted ? p.overview : null, {
        pgRole, tileRole: await TileLayerRole(pgRole), searchPath: p.kind === "query" ? p.searchPath : TABLE_LAYER_SEARCH_PATH,
        tableUid: p.tableUid, rebuild,
    })
    WatchRasterOverview(uid)
}

/** Interval to retry when the tile-server cannot be reached while building levels at startup, and the number of tries before reporting (same as tile_role_resend.ts). */
const OVERVIEW_BACKFILL_INTERVAL_MS = 30_000
const OVERVIEW_BACKFILL_WARN_AFTER = 10
let overviewBackfillRun = 0

/**
 * Once at startup: for saved layers whose zoom simplification needs a level ("on", or automatic with an estimated row count over 50,000) but have none, builds the level
 * (layers created before the feature, and layers whose level registration failed). A level the tile-server could not build (neither active nor in progress) is rebuilt
 * (the screen says it could not be built and that the next startup rebuilds it). The SQL is built from the saved source with the role recorded on the layer
 * (the role is decided the same way as asOwner and tile_role_resend, with OwnerLayerRole; not built when the owner is gone or the role was removed).
 * One at a time in order; failures are only logged. When the tile-server cannot be reached, it waits and checks again. If called again after a DB switch, the earlier run stops.
 * SECURITY (authorization): the owner's event carries only userInfo.user (uid, role, pgRole), which is all prepareSource uses (it is not an HTTP request).
 */
export const BackfillSavedLayerOverviews = async (): Promise<void> => {
    if (!_.trim(process.env.TILE_SERVER_INTERNAL_URL) || !TileServerApiKey() || !ValidConfig()) { return }
    const mine = ++overviewBackfillRun
    const rows = await _.swallow(() => Rows<LayerRow>(
        `SELECT uid, name, source_kind, created_user_uid, table_uid, table_structure_hash, query, search_path, pg_role, geom_column, style, color, properties, tags,
                created_at, updated_at
         FROM $T{map_layers_live} WHERE COALESCE(properties->>'overview', '') <> 'off' ORDER BY created_at, uid`)) ?? []
    if (_.isEmpty(rows)) { return }
    for (let i = 1; ; i++) {
        if (mine !== overviewBackfillRun) { return }
        const uids = rows.map(r => r.uid.trim())
        const { rows: tiles, reached } = await LookupTileLayers([...uids, ...uids.flatMap(SavedOverviewLayerIds)], { quiet: i > OVERVIEW_BACKFILL_WARN_AFTER })
        if (mine !== overviewBackfillRun) { return }
        let made = 0
        for (const r of rows) {
            const uid = r.uid.trim()
            const tile = tiles.get(uid)
            const setting = OverviewSettingOf(r.properties as Record<string, unknown> | null)
            // Only layers with no level or whose level could not be built (neither active nor in progress). A level that could not be built is rebuilt (rebuild).
            const levelRows = SavedOverviewLayerIds(uid).map(id => tiles.get(id))
            const failed = levelRows.some(t => t && t.status !== "active" && !t.building)
            if (!tile || !WantsOverview(setting, tile.row_count_estimate) || (levelRows.every(t => t) && !failed)) { continue }
            try {
                const owner = r.created_user_uid?.trim()
                const decided = owner ? await OwnerLayerRole(owner, r.pg_role ?? null) : undefined
                if (!decided) { continue }
                const event = { userInfo: { user: { uid: owner, role: decided.owner.role, pgRole: decided.pgRole ?? undefined } } } as unknown as RequestEvent
                const p = await prepareSource(event, storedSource(r), POSITION)
                if (!isPrepared(p)) { continue }
                await syncOverview(uid, p, setting, tile.row_count_estimate, decided.pgRole, failed)
                made++
            } catch (e) {
                console.warn("[LAYERS]", "failed to build the overview of a saved layer at startup", uid, (e as Error)?.message)
            }
        }
        if (made) { console.info("[LAYERS]", `built the zoomed-out overview of ${made} saved layer(s)`) }
        if (reached) { return }
        if (i === OVERVIEW_BACKFILL_WARN_AFTER) { console.warn("[LAYERS]", "could not reach the tile-server to build the overviews of saved layers; still retrying") }
        await new Promise(resolve => setTimeout(resolve, OVERVIEW_BACKFILL_INTERVAL_MS).unref())
    }
}

/** Result of ResaveLayersWithoutRole. failed holds the ones left unsaved (they can be fixed one by one with "save again with the current role"). */
export interface ResaveLayersResult {
    resaved: number
    failed: { uid: string, name: string | null, reason: string }[]
}

/**
 * SECURITY (authorization): when switching from simple to strict mode, saves again in bulk, with pgRole, the layers that have no recorded role.
 * Same rebuild as resave_role of PUT /layers/:uid (from the saved source, prepareSource with an event that gives the owner a pgRole -> add a version ->
 * PATCH the tile-server (bump_cache_buster) -> zoom simplification levels), one layer at a time.
 * - Never exceeds the owner's privileges: the event is the owner (confirmed by OwnerLayerRole to have a pgRole). If the owner is gone or has no pgRole, nothing is recorded and it goes into failed.
 * - The writer (updated_user of the version, the audit actor, the guard mark) is the admin doing the switch (actorUid).
 * - The permission for automatic export (auto_pmtiles) is not checked (PUT checks the writer's permission; the writer here is an admin, who may export).
 * - One failure does not stop the rest (it is logged and put into failed). The switch calls this while blocking with 503, so it does not overlap other people's saves (the guard and version check are kept).
 */
export const ResaveLayersWithoutRole = async (pgRole: string, actorUid: string | null): Promise<ResaveLayersResult> => {
    const out: ResaveLayersResult = { resaved: 0, failed: [] }
    const rows = await Rows<LayerRow>(
        `SELECT uid, name, source_kind, created_user_uid, table_uid, table_structure_hash, query, search_path, pg_role, geom_column, style, color, properties, tags,
                cover_sha256, created_at, updated_at
         FROM $T{map_layers_live} WHERE pg_role IS NULL ORDER BY created_at, uid`) ?? []
    const actor = { userInfo: { user: { uid: actorUid ?? undefined, role: "admin", pgRole } } } as unknown as RequestEvent
    for (const r of rows) {
        const uid = r.uid.trim()
        const fail = (reason: string) => {
            console.warn("[LAYERS]", "could not resave a layer with the role", _.jsonStringify({ uid, reason }))
            out.failed.push({ uid, name: r.name ?? null, reason })
        }
        try {
            const owner = r.created_user_uid?.trim()
            const decided = owner ? await OwnerLayerRole(owner, pgRole) : undefined
            if (!owner || !decided) { fail("owner_without_role"); continue }
            const event = {
                userInfo: { user: { uid: owner, role: decided.owner.role, pgRole, pgRoles: decided.owner.pg_roles } },
            } as unknown as RequestEvent
            const p = await prepareSource(event, storedSource(r), POSITION)
            // A 404 with no reason means "this role cannot see the table" (a vanished table is 410 table_deleted; DeletedOrNotFound of WithUserTable).
            // It is returned as table_not_visible.
            if (!isPrepared(p)) {
                const reason = (p.body as AnyObject | undefined)?.reason
                fail(String(reason ?? (p.statusCode === 404 ? "table_not_visible" : p.statusCode ?? "prepare_failed")))
                continue
            }
            // Recorded columns to carry are silently dropped when they are no longer among the data's columns (same as rebuilding in PUT).
            const tileColumns = fitTileColumns(r.properties?.tile_columns ?? null, p.propertyNames, false) as string[] | null
            const kept: LayerValues = {
                name: r.name ?? uid, sourceKind: r.source_kind, tableUid: r.table_uid?.trim() ?? null, structureHash: r.table_structure_hash,
                query: r.query, searchPath: r.search_path ?? null, geomColumn: r.geom_column, style: storedStyle(r.style),
                properties: { ...r.properties, tile_columns: tileColumns }, tags: r.tags ?? null, pgRole: null, coverSha256: r.cover_sha256 ?? null,
            }
            const next = rebuiltValues(kept, p, pgRole)
            const client = await Client(true)
            let tile: TileLayerRow | undefined
            try {
                if (!await GuardTransaction(client, "layer", actorUid ?? owner, uid)) { fail("busy"); continue }
                const live = await First<{ updated_at: Date }>(CURRENT_VERSION_SQL, [uid], client)
                if (!live || new Date(live.updated_at).getTime() !== new Date(r.updated_at).getTime()) { fail("conflict"); continue }
                await insertVersion(client, uid, actorUid, next)
                tile = await PatchTileLayer(uid, await rebuiltTilePayload(uid, p, next))
                await Query({ text: "COMMIT" }, client)
                AuditLog(POSITION, "update", AuditActorOf(actor), { layer_uid: uid, rebuilt: true, layer_pg_role: pgRole, strict_switch: true })
            } finally {
                await RollbackAndRelease(client)
            }
            out.resaved++
            // Zoom simplification levels come after COMMIT (as in PUT, a failure leaves the re-save done; only logged).
            await syncOverview(uid, p, OverviewSettingOf(r.properties as Record<string, unknown> | null), tile?.row_count_estimate, pgRole, true)
                .catch(e => console.warn("[LAYERS]", "could not sync the overview of a resaved layer", uid, (e as Error)?.message))
        } catch (e) {
            if (e instanceof TableLayerError) { fail(e.reason); continue }
            console.error("[LAYERS]", "resaving a layer with the role failed", uid, (e as Error)?.message)
            fail("system_error")
        }
    }
    return out
}

/** Columns written to map_layers (data, style, name). */
interface LayerValues {
    name: string
    sourceKind: LayerSourceKind
    tableUid: string | null
    structureHash: string | null
    query: string | null
    searchPath: string[] | null
    geomColumn: LayerRow["geom_column"]
    style: LayerStyle | null
    properties: LayerProperties
    tags: string[] | null
    /** Role to record (the role when it was created or its source replaced). */
    pgRole: string | null
    /** SHA-256 of the cover image (copied from the previous version when adding a version; null for new and duplicated layers). */
    coverSha256: string | null
}

/**
 * Raster style of the layer (manager/raster_style.ts). Passed to the tile-server on every save. Levels that were just built are included.
 * null when it cannot be built; the save does not stop (the tile-server then answers the layer's `.png` with no_style).
 */
const rasterStyleOf = async (
    uid: string, v: Pick<LayerValues, "name" | "style" | "geomColumn" | "tableUid" | "properties">,
): Promise<{ style: Record<string, unknown> | null, label_columns: string[] | null }> => {
    const { style, labelColumns } = await RasterStyleFor({
        uid, name: v.name, layers: v.style?.style.layers ?? null, geomType: v.geomColumn?.geom_type ?? null,
        color: v.style ? RepresentativeColor(v.style.style.layers) : null,
        attribution: await TableAttributionFor(v.tableUid?.trim() ?? null).catch(() => null),
        // Label point columns for polygons are limited to the columns carried in tiles.
        tileColumns: v.properties.tile_columns ?? null,
    })
    // Label point columns for polygons go along (when they change the tile-server raises cache_buster).
    return { style, label_columns: labelColumns }
}

const dataValues = (p: PreparedSource): Pick<LayerValues, "sourceKind" | "tableUid" | "structureHash" | "query" | "searchPath" | "geomColumn"> & { properties: LayerProperties } =>
    p.kind === "table"
        ? {
            sourceKind: "table", tableUid: p.tableUid, structureHash: p.structureHash, query: null, searchPath: null,
            geomColumn: { geom_column: p.geom.name, geom_type: p.geom.geom_type, geom_srid: p.geom.srid },
            properties: { filter: p.filter, key_kind: p.keyKind, table: p.tableName },
        }
        : {
            sourceKind: "query", tableUid: p.tableUid, structureHash: p.structureHash, query: p.userSql, searchPath: p.searchPath,
            geomColumn: { geom_column: p.geomName, geom_type: null, geom_srid: null },
            properties: {},
        }

/**
 * Builds the values of a version from the rebuilt source (prepared). Shared by the rebuild in PUT /layers/:uid and the bulk re-save when switching to strict mode.
 * Settings (auto seed, automatic export, simplification, zoom simplification, carried columns) and the source mark (properties.source) stay as kept. pgRole is the role to record.
 */
const rebuiltValues = (kept: LayerValues, prepared: PreparedSource, pgRole: string | null): LayerValues => {
    const d = dataValues(prepared)
    const k = kept.properties
    return {
        ...kept, ...d, pgRole,
        properties: {
            source: k.source, ...d.properties, auto_seed_max_zoom: k.auto_seed_max_zoom, auto_seed_raster: k.auto_seed_raster,
            auto_pmtiles: k.auto_pmtiles, simplify: k.simplify, overview: k.overview, tile_columns: k.tile_columns,
        },
    }
}

/** Body for PATCHing the tile-server with the version of rebuiltValues (PatchTileLayer adds bump_cache_buster). */
const rebuiltTilePayload = async (uid: string, prepared: PreparedSource, next: LayerValues): Promise<Record<string, unknown>> => {
    const k = next.properties
    return {
        ...tilePayload(prepared, await TileLayerRole(next.pgRole), next.pgRole, k.auto_seed_max_zoom ?? null, k.auto_pmtiles ?? null, k.simplify ?? null,
            k.auto_seed_raster ?? null, k.tile_columns ?? null),
        ...await rasterStyleOf(uid, next),
    }
}

const INSERT_SQL = `
INSERT INTO $T{map_layers} (uid, created_user_uid, name, source_kind, table_uid, table_structure_hash, query, geom_column, style, color,
                            properties, tags, search_path, pg_role, cover_sha256)
VALUES (COALESCE($1, $T{gen_uid}()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
RETURNING uid
`

/** Adds a version. userUid is who wrote this version (the owner is who wrote the first version, created_user_uid of _live). */
const insertVersion = (client: pg.PoolClient, uid: string | null, userUid: string | null, v: LayerValues) =>
    First<{ uid: string }>(INSERT_SQL, [
        uid, userUid, v.name, v.sourceKind, v.tableUid, v.structureHash, v.query,
        JSON.stringify(v.geomColumn), v.style ? JSON.stringify(v.style) : null, v.style ? RepresentativeColor(v.style.style.layers) : null,
        JSON.stringify(_.omitBy(v.properties, _.isNil)), v.tags, v.searchPath, v.pgRole, v.coverSha256,
    ], client)

// ------------------------------------------------------------------ writes

interface CreateInput {
    name: string
    source: SourceInput
    style: LayerStyle | null
    origin: LayerOrigin
    /** A duplicate copies the tags of the original. */
    tags?: string[] | null
    /** Auto-seed zoom (query layers only; a duplicate copies the original value). */
    autoSeedMaxZoom?: LayerAutoSeedMaxZoom
    /** Image formats of auto seed (query layers only; a duplicate copies the original value). */
    autoSeedRaster?: LayerRasterShape | null
    /** Automatic PMTiles re-export (query layers only; the caller checks permission; a duplicate does not copy it). */
    autoPmtiles?: LayerAutoPmtilesSetting | null
    /** Simplification method (a duplicate copies the original value). */
    simplify?: LayerSimplify | null
    /** Zoom simplification (a duplicate copies the original value). */
    overview?: TableOverviewSetting | null
    /** Columns carried in tiles (a duplicate copies the original value). */
    tileColumns?: string[] | null
    /** tileColumns was received in the request (a name not in the data's result is 400 invalid_tile_columns). When false (duplicate), such names are silently dropped. */
    strictTileColumns?: boolean
}

/**
 * Creates a layer (shared by POST /layers, POST /queries/layer and duplicate). Adds one row to map_layers and registers it with the tile-server with layer_id = that uid.
 * Returns one Layer row on success, an error response on failure.
 */
export const CreateMapLayer = async (event: RequestEvent, input: CreateInput, position = POSITION): Promise<ResponseData> => {
    const prepared = await prepareSource(event, input.source, position)
    if (!isPrepared(prepared)) { return prepared }
    const pgRole = event.userInfo?.user?.pgRole ?? null
    const data = dataValues(prepared)
    const autoSeedMaxZoom = prepared.kind === "query" ? input.autoSeedMaxZoom ?? null : null
    const autoSeedRaster = prepared.kind === "query" ? input.autoSeedRaster ?? null : null
    const autoPmtiles = prepared.kind === "query" ? input.autoPmtiles ?? null : null
    const simplify = input.simplify ?? null
    const overview = input.overview ?? null
    const tileColumns = fitTileColumns(input.tileColumns ?? null, prepared.propertyNames, input.strictTileColumns === true)
    if (tileColumns === "invalid") { return layerError("invalid_tile_columns", 400, undefined, position) }
    const client = await Client(true)
    let uid: string
    let tile: TileLayerRow
    try {
        const values: LayerValues = {
            ...data,
            name: input.name,
            style: input.style,
            properties: {
                source: input.origin, ...data.properties, auto_seed_max_zoom: autoSeedMaxZoom, auto_seed_raster: autoSeedRaster, auto_pmtiles: autoPmtiles, simplify, overview,
                tile_columns: tileColumns,
            },
            tags: input.tags ?? null,
            pgRole,
            coverSha256: null,
        }
        const inserted = await insertVersion(client, null, event.userInfo?.user?.uid ?? null, values)
        uid = inserted!.uid.trim()
        tile = await PostTileLayer({
            layer_id: uid, ...tilePayload(prepared, await TileLayerRole(pgRole), pgRole, autoSeedMaxZoom, autoPmtiles, simplify, autoSeedRaster, tileColumns),
            ...await rasterStyleOf(uid, values),
        }, { reuseExisting: false })
        await Query({ text: "COMMIT" }, client)
        AuditLog(POSITION, "create", AuditActorOf(event), { layer_uid: uid, source_kind: prepared.kind, layer_pg_role: pgRole })
    } catch (e) {
        if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode, undefined, position) }
        throw e
    } finally {
        // Nothing to do if already COMMITted (it only warns).
        await RollbackAndRelease(client)
    }
    // Zoom simplification levels (after COMMIT; a failure leaves the layer created).
    await syncOverview(uid, prepared, overview, tile.row_count_estimate, pgRole, false)
    const row = await loadRow(event, uid)
    return ResponseJson((await toLayers(row ? [row] : [], new Map([[uid, tile]])))[0])
}

/**
 * Body of POST /queries/tiles: an ad hoc query layer that is not saved and draws the whole result on a map.
 * Checking the SQL is the same as for a saved query layer (prepareQuery): LIMIT 0 with the effective role, and search_path is the specified one or the default of the checking transaction.
 * No zoom simplification levels. It is registered with the tile-server as direct, kazamap:auto (RegisterQueryTileLayer) and is not put into map_layers.
 * SECURITY (authorization): the tile URL has no authentication (same as the table map display). layer_id is a content hash with an unguessable mark; anyone who knows it
 * can read, as tiles, the result readable by the effective role. The URL is given only to the screen of the person who ran the SQL.
 */
export const CreateQueryTiles = async (
    event: RequestEvent, input: { sql: unknown, geom_column: unknown, search_path: string[] | null }, position: string,
): Promise<ResponseData> => {
    if (typeof input.sql !== "string" || !Number.isInteger(input.geom_column)) { return QueryErrorResponse(position, "invalid_body", 400) }
    const prepared = await prepareQuery(event, {
        kind: "query", sql: input.sql, geom_column: input.geom_column as number, table_uid: null, search_path: input.search_path,
    }, position, event, { overview: false })
    if (!isPrepared(prepared)) { return prepared }
    if (prepared.kind !== "query") { return QueryErrorResponse(position, "invalid_body", 400) }
    try {
        const row = await RegisterQueryTileLayer(prepared, event.userInfo?.user?.pgRole ?? null)
        return ResponseJson({
            layer_id: row.layer_id, tile_url: TileUrl(row, tileEndpoint()), source_layer: row.layer_id, geom_column: prepared.geomName, properties: prepared.properties,
        } satisfies QueryTiles)
    } catch (e) {
        if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode, undefined, position) }
        throw e
    }
}

/** Saved data source -> input for rebuilding. */
const storedSource = (r: LayerRow): SourceInput =>
    r.source_kind === "table"
        ? { kind: "table", table_uid: r.table_uid!.trim(), geom_column: r.geom_column?.geom_column ?? "", filter: r.properties?.filter ?? null }
        : { kind: "query", sql: r.query ?? "", geom_name: r.geom_column?.geom_column ?? "", table_uid: r.table_uid?.trim() ?? null, search_path: r.search_path ?? null }

/** Compares base_created_at and the live version in ms (JSON times have ms precision; same as IsSameBase in manager/table_meta.ts). */
const isSameVersion = (updatedAt: Date, base: string) => Math.trunc(new Date(updatedAt).getTime()) === Math.trunc(new Date(base).getTime())

// Optimistic lock check (re-read after taking the lock). $1 = uid.
const CURRENT_VERSION_SQL = `SELECT updated_at FROM $T{map_layers_live} WHERE uid = $1`

/**
 * One transaction that reads a layer's data (SQL rebuilt from the saved source) with the owner's effective role (asOwner; the same columns as tiles) (stats, column list).
 * READ ONLY, GuardTransaction("stats") (statement_timeout 5 seconds), always ROLLBACK.
 * - Table layer: WithUserTable (same path and errors as POST /tables/:uid/layer). With allColumns of BuildTableLayerSql, big tables get TABLESAMPLE (StatsSampleOf).
 * - Query layer: WithQueryTransaction (same path as the query tab; 403 forbidden when either the reader or the owner cannot use it with sql_access). SQL is buildQueryLayerSql.
 * See the top of manager/layer_stats.ts for SECURITY.
 */
const withLayerData = async (viewer: RequestEvent, row: LayerRow, position: string, fn: (client: pgClient, data: LayerDataSql) => Promise<ResponseData>): Promise<ResponseData> => {
    const event = await asOwner(viewer, row)
    if (!event) { return layerError("owner_unavailable", 409, undefined, position) }
    const src = storedSource(row)
    if (src.kind === "table") {
        return WithUserTable(src.table_uid, event, position, async (client, meta) => {
            const sample = StatsSampleOf(meta)
            const built = BuildTableLayerSql(meta, src.geom_column, src.filter, { allColumns: true, sample })
            return fn(client, {
                sql: built.sql, values: built.values, geom: built.geom.name, exclude: [TABLE_LAYER_KEY_PROPERTY], sampled: !!sample && sample.percent < 100,
                postgis: meta.postgis_schema,
            })
        }, { operation: "stats", onMissing: DeletedOrNotFound(src.table_uid, event, position) })
    }
    if (!("geom_name" in src)) { return layerError("invalid_source", 400, undefined, position) }
    if (!CanUseSql(viewer)) { return QueryErrorResponse(position, "forbidden", 403) }
    let stmt: UserStatement
    try {
        stmt = await SplitUserSql(src.sql)
    } catch (e) {
        if (e instanceof QueryRunError) { return QueryErrorResponse(position, e.reason, e.statusCode, e.pgMessage, e.detail) }
        throw e
    }
    return WithQueryTransaction(event, position, async (client, postgis) => {
        const built = await buildQueryLayerSql(client, stmt, postgis, { name: src.geom_name })
        if (!built) { return QueryErrorResponse(position, "invalid_geom_column", 400) }
        try {
            return await fn(client, { sql: built.sql, values: [], geom: built.geomName, exclude: [], sampled: false, postgis })
        } catch (e) {
            // The error position is not mapped back into the user's SQL (it is wrapped in the statistics SQL, so no position is attached).
            throw ToQueryError(e, stmt, Number.MAX_SAFE_INTEGER)
        }
    }, "stats", src.search_path)
}

const STATS_POSITION = "LAYERS_STATS"
export const SEED_POSITION = "LAYERS_SEED"

/**
 * Returns a failure of a tile-server seed or job. 4xx (body checks, 422 such as seed_too_large and seed_exceeds_cache, role_not_configured) pass the
 * reason, message and detail as is; 5xx and failures after streaming started are 502 (reason only; the message may contain an internal error, so it is not returned).
 */
const tileSeedError = (status: number, body: { reason?: string, message?: unknown, detail?: unknown } | null): ResponseData => {
    const clientError = status >= 400 && status < 500
    if (!clientError) { console.error("[LAYERS]", "tile-server seed failed", status, body?.reason, body?.message) }
    return {
        ...ResponseApiError({
            position: SEED_POSITION,
            reason: body?.reason ?? "tile_server_error",
            ...(clientError ? _.pickBy({ message: body?.message, detail: body?.detail }, v => !_.isNil(v)) : {}),
        }),
        statusCode: clientError ? status : 502,
    }
}

type SeedEnd = { event: "done" | "error", data: AnyObject }

/**
 * Checks the destination in the body. 400 destination_not_found when the tile-server's GET /destinations does not list it for this use,
 * 403 destination_forbidden when the destination's access does not match. null when fine.
 * The caller checks export.access (CanExport) first (both must match).
 */
const checkDestination = async (
    event: RequestEvent, name: string, usage: LayerDestinationUsage, position = SEED_POSITION, excludeTypes: string[] = [],
): Promise<ResponseData | null> => {
    let found: { access: string } | undefined
    try {
        found = (await GetTileDestinations()).find(d => d.name === name && d.usages.includes(usage) && !excludeTypes.includes(d.type))
    } catch (e) {
        if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode, undefined, position) }
        throw e
    }
    if (!found) { return layerError("destination_not_found", 400, undefined, position) }
    if (!await CanUseDestination(event.userInfo?.user, found.access)) { return layerError("destination_forbidden", 403, undefined, position) }
    return null
}

/**
 * Permission to attach or change automatic PMTiles re-export. Same as a manual export: export.access (CanExport) and the destination's access.
 * The destination must be usable for PMTiles and not download (download is for the requester to fetch; nobody fetches in an automatic run). Stopping (null) is not checked.
 * SECURITY (authorization): checked when attaching or changing, and when replacing the data while it stays attached (source and resave_role of PUT). Otherwise a person without the
 * permission could swap the SQL and write different content to latest.pmtiles of a destination they cannot use. Even if the export permission is removed later,
 * it keeps exporting on every rebuild (the tile-server does not know users).
 */
const checkAutoPmtilesAccess = async (event: RequestEvent, setting: LayerAutoPmtilesSetting): Promise<ResponseData | null> => {
    if (!await CanExport(event.userInfo?.user)) { return layerError("export_forbidden", 403) }
    return setting.destination ? checkDestination(event, setting.destination, "pmtiles", POSITION, ["download"]) : null
}

/** Headers of the tile-server's PMTiles download response that are relayed as is. */
const DOWNLOAD_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "content-disposition", "last-modified", "etag"]

/**
 * Reads how the tile-server's seed streams (seedStream in the tile-server's service/layers.ts). When the start (the SSE start event, the first line of text/plain) gives
 * job_uid, onStart is called once (to record it in the ledger); onChunk is called per chunk (relay; returning false stops).
 * For SSE it returns the data of the done / error event. Without onChunk it returns at the final event (JSON sync). text/plain does not read the end, so null.
 */
/** Shape of the sync seed response (chosen by Accept; JSON by default). */
const SEED_MEDIA_TYPES = ["application/json", "text/event-stream", "text/plain"] as const

const readSeedStream = async (
    body: ReadableStream<Uint8Array>, kind: "sse" | "text",
    { onStart, onChunk }: { onStart: (jobUid: string) => Promise<void>, onChunk?: (chunk: Uint8Array) => boolean },
): Promise<SeedEnd | null> => {
    const decoder = new TextDecoder()
    let buf = ""
    let started = false
    let end: SeedEnd | null = null
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        if (onChunk && !onChunk(chunk)) { break }
        if (kind === "text") {
            if (started) { continue }
            buf += decoder.decode(chunk, { stream: true })
            const nl = buf.indexOf("\n")
            if (nl < 0) { continue }
            started = true
            const jobUid = JobUidFromTextStart(buf.slice(0, nl))
            if (jobUid) { await onStart(jobUid) }
            buf = ""
            continue
        }
        buf += decoder.decode(chunk, { stream: true })
        let at: number
        while ((at = buf.indexOf("\n\n")) >= 0) {
            const { event, data } = ParseSseBlock(buf.slice(0, at))
            buf = buf.slice(at + 2)
            if (event === "start" && !started) {
                started = true
                if (data?.job_uid) { await onStart(String(data.job_uid)) }
            }
            if ((event === "done" || event === "error") && !end) { end = { event, data: data ?? {} } }
        }
        if (end && !onChunk) { return end }
    }
    return end ?? (kind === "sse" ? { event: "error", data: { reason: "tile_server_error" } } : null)
}

/**
 * Asks the tile-server to start a seed and relays the response (shared by layer and map seeds). Permission checks are the caller's.
 * - Calling sync with Accept: text/plain or text/event-stream streams the tile-server's progress as is (cURL `curl -N`).
 *   A JSON sync calls the tile-server with SSE and waits for the end (headers arrive early, so it is not cut by fetch's header wait).
 * - start receives Accept and a signal for disconnects and calls the tile-server. record is called once when the job exists (job_uid is known), to put it in the ledger.
 */
export const RelayTileSeed = async (
    params: HandleResponseRequestParams, payload: AnyObject,
    start: (accept: string, signal: AbortSignal) => Promise<Response>, record: (jobUid: string) => Promise<void>,
): Promise<void> => {
    const res = params.response
    const reply = (data: ResponseData) => ExpressResponse(res, data)
    const sync = (payload.mode ?? "sync") === "sync"
    // Accept is chosen with q and order (with includes, axios's default `application/json, text/plain, */*` was taken as text/plain).
    const preferred = PreferredMediaType(params.headers?.accept as string | undefined, SEED_MEDIA_TYPES, "application/json")
    const relay = !sync || preferred === "application/json" ? null : preferred
    const abort = new AbortController()
    res.on("close", () => abort.abort())
    let upstream: Response
    try {
        upstream = await start(relay ?? (sync ? "text/event-stream" : "application/json"), abort.signal)
        if (!upstream.ok) { return reply(tileSeedError(upstream.status, await ReadTileServerError(upstream))) }
    } catch (e) {
        if (e instanceof TableLayerError) { return reply(layerError(e.reason, e.statusCode, undefined, SEED_POSITION)) }
        throw e
    }
    // Failures before starting, and async, are JSON ({ layer_id, job_uid, status, job_status_url }).
    if ((upstream.headers.get("content-type") ?? "").includes("application/json")) {
        const body = await upstream.json().catch(() => null) as { rows?: AnyObject[] } | null
        const started = body?.rows?.[0] ?? {}
        if (_.isString(started.job_uid)) { await record(started.job_uid) }
        return reply(ResponseJson(started))
    }
    if (!upstream.body) { return reply(layerError("tile_server_error", 502, undefined, SEED_POSITION)) }
    if (!relay) {
        // Even if the requester disconnects or the tile-server drops midway, nothing is thrown up to the framework.
        try {
            const end = await readSeedStream(upstream.body, "sse", { onStart: record })
            return reply(end?.event === "done" ? ResponseJson(end.data) : tileSeedError(502, end?.data ?? null))
        } catch (e) {
            if (abort.signal.aborted) { return void res.destroy() }
            console.warn("[LAYERS]", "seed stream from tile-server ended", (e as Error)?.message)
            return reply(tileSeedError(502, null))
        }
    }
    res.status(200)
    res.setHeader("Content-Type", upstream.headers.get("content-type") ?? relay)
    // no-transform: so compression does not buffer (for a client that accepts gzip, written chunks would not arrive until the end and the front's 60-second limit could cut it).
    res.setHeader("Cache-Control", "no-cache, no-transform")
    res.setHeader("X-Accel-Buffering", "no")
    res.flushHeaders()
    try {
        await readSeedStream(upstream.body, relay === "text/plain" ? "text" : "sse", {
            onStart: record,
            onChunk: chunk => {
                if (res.writableEnded || res.destroyed) { return false }
                res.write(chunk)
                return true
            },
        })
    } catch (e) {
        // The requester disconnected (abort) or the tile-server dropped. After streaming has started no status can be returned, so it just closes (the seed continues on the tile-server).
        if (!abort.signal.aborted) { console.warn("[LAYERS]", "seed stream from tile-server ended", (e as Error)?.message) }
    }
    res.end()
}

/**
 * Relays a PMTiles file of a download destination from the tile-server (shared by layers and maps). Who is allowed is decided by the caller first.
 * fetchFile receives Range and a signal for disconnects and calls the tile-server.
 */
export const RelayPmtilesDownload = async (
    params: HandleResponseRequestParams, fetchFile: (range: string | undefined, signal: AbortSignal) => Promise<Response>,
): Promise<void> => {
    const res = params.response
    const reply = (data: ResponseData) => ExpressResponse(res, data)
    const abort = new AbortController()
    res.on("close", () => abort.abort())
    let upstream: Response
    try {
        const range = params.headers?.range
        upstream = await fetchFile(_.isString(range) ? range : undefined, abort.signal)
    } catch (e) {
        if (e instanceof TableLayerError) { return reply(layerError(e.reason, e.statusCode, undefined, SEED_POSITION)) }
        throw e
    }
    // When there is none (not a download, not finished) or the Range is out of bounds, only the status is returned.
    if ([404, 416].includes(upstream.status)) { return reply(ResponseStatusCode(upstream.status)) }
    if (![200, 206].includes(upstream.status) || !upstream.body) { return reply(tileSeedError(upstream.status, await ReadTileServerError(upstream))) }
    res.status(upstream.status)
    for (const name of DOWNLOAD_HEADERS) {
        const value = upstream.headers.get(name)
        if (value) { res.setHeader(name, value) }
    }
    // For the requester and admin only. Must not be stored in shared caches (a CDN in front, etc.).
    res.setHeader("Cache-Control", "private, no-store")
    // pipeline ends by destroying both sides when the requester disconnects or the upstream drops (otherwise a disconnect while waiting for drain never ended the wait,
    // and an upstream drop finished normally with a body shorter than Content-Length).
    try {
        await pipeline(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream), res)
    } catch (e) {
        if (!abort.signal.aborted) { console.warn("[LAYERS]", "pmtiles download from tile-server ended", (e as Error)?.message) }
        res.destroy()
    }
}

/** Destinations this user may use (name and kind only; GET /layers/:uid/destinations, /maps/:uid/destinations). Empty for people who cannot seed or export (CanExport). */
export const UsableDestinations = async (event: RequestEvent, usage: LayerDestinationUsage): Promise<ResponseData> => {
    const user = event.userInfo?.user
    if (!await CanExport(user)) { return ResponseJson([]) }
    try {
        const usable: LayerDestination[] = []
        for (const d of await GetTileDestinations()) {
            if (d.usages.includes(usage) && await CanUseDestination(user, d.access)) { usable.push({ name: d.name, type: d.type }) }
        }
        return ResponseJson(usable)
    } catch (e) {
        if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode, undefined, SEED_POSITION) }
        throw e
    }
}

/** Also used by seeds and exports of maps (service/maps.ts). */
export const LayerApiError = layerError
export const TileSeedError = tileSeedError
export const CheckSeedDestination = checkDestination

// Number of maps that place this layer (whoever's map; only the count is returned). $1 = layer uid.
const USED_IN_MAPS_SQL = `
SELECT count(*) AS n FROM $T{maps_live}
WHERE json_typeof(layers) = 'array' AND EXISTS (SELECT 1 FROM pg_catalog.json_array_elements(layers) AS e WHERE e->>'layer_uid' = $1)
`

// Maps that place this layer (GET /layers/:uid/maps). $1 = layer uid, $2 = the caller.
// Names are returned for the caller's own maps and maps shared with them (admin too). For other people's maps, uid and name are not taken out of the DB (only a mark and the count).
// A map-specific style means the item's style differs from the layer's style (the same value counts as no override; compared as jsonb so key order is ignored).
const LAYER_MAPS_SQL = `
SELECT CASE WHEN a.access IS NOT NULL THEN m.uid END AS uid,
       CASE WHEN a.access IS NOT NULL THEN m.name END AS name,
       a.access IS NOT NULL AS mine,
       COALESCE(pg_catalog.json_typeof(e.style) = 'object', false) AND e.style::jsonb IS DISTINCT FROM l.style::jsonb AS own_style
FROM $T{maps_live} m
CROSS JOIN LATERAL (SELECT ${MapAccessSql("m", "$2::text", "false")} AS access) a
CROSS JOIN LATERAL (
    SELECT x->'style' AS style
    FROM pg_catalog.json_array_elements(CASE WHEN pg_catalog.json_typeof(m.layers) = 'array' THEN m.layers END) AS x
    WHERE x->>'layer_uid' = $1
    LIMIT 1
) e
LEFT JOIN $T{map_layers_live} l ON l.uid = $1
ORDER BY m.updated_at DESC, m.uid
`

const LayersService = () => {

    /** GET /layers (list) and GET /layers/:uid (one; owner or admin; 404 when not visible). A PMTiles download streams the response, so get_index holds the response. */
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
        if (action === "columns" && !rest.length) { return columns(uid, event) }
        if (action === "datasource" && !rest.length) { return datasource(uid, params.queryString?.srid, event) }
        if (action === "extent" && !rest.length) { return extent(uid, event) }
        if (action === "jobs" && rest.length === 1) { return job(uid, rest[0], event) }
        if (action === "seeds" && !rest.length) { return seeds(uid, event) }
        if (action === "exports" && !rest.length) { return exports(uid, event) }
        if (action === "destinations" && !rest.length) { return destinations(uid, params.queryString?.usage, event) }
        if (action === "maps" && !rest.length) { return layerMaps(uid, event) }
        if (action === "share" && !rest.length) { return getShare(uid, event) }
        if (action === "share" && rest.length === 1 && rest[0] === "check") { return checkShare(uid, event) }
        if (action === "share" && rest.length === 1 && rest[0] === "public") { return getPublicLink(uid, event) }
        if (action === "cover" && !rest.length) { return getCover(uid, event) }
        if (IsStyleJsonFile(action) && !rest.length) { return getStyleJson(uid, action, event) }
        if (action !== undefined) { return ResponseStatusCode(404) }
        if (uid) {
            const row = await loadShared(event, uid)
            if (!row) { return ResponseStatusCode(404) }
            const blocked = (await blockedReasons(event, [row])).get(uid.trim())
            if (blocked) { return layerError("blocked_for_role", 403, blocked) }
            const used = await First<{ n: number }>(USED_IN_MAPS_SQL, [row.uid.trim()])
            return ResponseJson({ ...(await toLayers([row]))[0], used_in_maps: Number(used?.n ?? 0) } satisfies Layer)
        }
        const userUid = event.userInfo?.user?.uid
        if (!userUid) { return ResponseJson([]) }
        // Own layers and layers shared with the caller (admin too; an admin who knows a uid can open someone else's, via loadRow). ?owner=me|<user uid> narrows by owner.
        // ?all=1 is admin only: all layers including other people's (the "All" list; every permission is owner; admin is fully open). Ignored for non-admins.
        const owner = params.queryString?.owner
        const ownerFilter = typeof owner === "string" && owner.trim() ? (owner === "me" ? userUid : owner.trim()) : null
        const all = params.queryString?.all === "1" && isAdmin(event)
        const listed = (await Rows<LayerRow>(LAYERS_SQL, [event.userInfo?.user?.pgRole ?? null, userUid, null, all, all ? "owner" : "list"]) ?? [])
            .filter(r => !ownerFilter || r.created_user_uid?.trim() === ownerFilter)
        // In strict mode, shared layers the current role cannot read are not listed (their uid and tile URL are not handed out).
        const blocked = await blockedReasons(event, listed)
        return ResponseJson(await toLayers(listed.filter(r => !blocked.get(r.uid.trim()))))
    }

    /**
     * GET /layers/:uid/style.json, style.json5: the layer as a style document (manager/style_json.ts), without a basemap.
     * SECURITY (authorization): same readers and same strict mode check as GET /layers/:uid. A layer shared with its SQL hidden is not
     * exported, as on screen. Without sign-in only GET /public/:token/style.json: when changing, never open this one because the layer has a
     * public link. The uid is in tile URLs, so a link that was stopped or regenerated would stay readable by uid.
     */
    const getStyleJson = async (uid: string, file: StyleJsonFile, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadShared(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        const blocked = (await blockedReasons(event, [row])).get(uid.trim())
        if (blocked) { return layerError("blocked_for_role", 403, blocked) }
        if (row.hide_sql && row.source_kind === "query") { return layerError("sql_hidden", 403) }
        const [layer] = await toLayers([row])
        return StyleJsonResponse(file, { kind: "layer", layer: { layer, drawable: IsLayerDrawable(layer) } })
    }

    /** GET /layers/:uid/share: the current sharing (ShareState). Owner and admin only. */
    const getShare = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadOwnedOr(event, uid)
        if (!("uid" in row)) { return row }
        return ResponseJson(await ReadShares("layer", row.uid.trim()))
    }

    /** GET /layers/:uid/share/check: the number of recipients it cannot be handed to (ShareCheck; strict mode only). Owner and admin only. */
    const checkShare = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadOwnedOr(event, uid)
        if (!("uid" in row)) { return row }
        const state = await ReadShares("layer", row.uid.trim())
        return ResponseJson(await ShareCheckOf([row.uid.trim()], state.users))
    }

    /** PUT /layers/:uid/share: body ShareUpdateRequest, response ShareState. Owner and admin only. */
    const putShare = async (uid: string, data: unknown, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadOwnedOr(event, uid)
        if (!("uid" in row)) { return row }
        const result = await SetShares("layer", row.uid.trim(), row.created_user_uid, event.userInfo?.user?.uid, data)
        if ("error" in result) {
            return { ...ResponseApiError({ position: "LAYER_SHARE", reason: result.error, ...(result.detail ? { detail: result.detail } : {}) }), statusCode: result.statusCode }
        }
        AuditLog(POSITION, "share", AuditActorOf(event), { layer_uid: row.uid.trim(), ...result.changes })
        return ResponseJson(result.state)
    }

    /**
     * GET /layers/:uid/cover: the cover image (WebP). For anyone who can see the layer (owner, admin, people it is shared with). 404 when there is no cover.
     * In strict mode it is not handed to a shared layer the current role cannot read (same check as GET /layers/:uid, since the image is a picture of the data).
     * A URL with ?v=<sha256> never changes in content, so it may be cached long (private).
     */
    const getCover = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadShared(event, uid)
        if (!row || (await blockedReasons(event, [row])).get(uid.trim())) { return ResponseStatusCode(404) }
        const image = await ReadImage(row.cover_sha256)
        return image ? ImageResponse(image, "private, max-age=31536000, immutable") : ResponseStatusCode(404)
    }

    /**
     * PUT /layers/:uid/cover: body CoverUpdateRequest (base64 WebP), response Layer. Only people who can save (owner, admin, edit sharing).
     * DELETE /layers/:uid/cover: removes the cover (same people). Adds a version that changes only the cover (data and style stay as in the previous version; nothing is sent to the tile-server.
     * The optimistic lock is not checked: the last one taken is the cover). The same image adds no version.
     */
    const putCover = async (uid: string, data: unknown, event: RequestEvent, remove = false): Promise<ResponseData> => {
        const current = await loadShared(event, uid)
        if (!current) { return ResponseStatusCode(404) }
        if (current.access === "view") { return layerError("not_editable", 403) }
        const blocked = (await blockedReasons(event, [current])).get(uid.trim())
        if (blocked) { return layerError("blocked_for_role", 403, blocked) }
        const image = remove ? null : ParseCoverImage((data as AnyObject | null)?.image)
        if (image && "error" in image) { return layerError(image.error, 400) }
        const client = await Client(true)
        try {
            if (!await GuardTransaction(client, "layer", event.userInfo?.user?.uid, current.uid.trim())) { return layerError("busy", 409) }
            const live = await First<{ cover_sha256: string | null }>(`SELECT cover_sha256 FROM $T{map_layers_live} WHERE uid = $1`, [current.uid], client)
            if (!live) { return ResponseStatusCode(404) }
            const sha256 = image ? await StoreImage(image, event.userInfo?.user?.uid, client) : null
            if (sha256 !== (live.cover_sha256 ?? null)) {
                await Query({ text: COVER_SQL, values: [current.uid.trim(), event.userInfo?.user?.uid ?? null, sha256] }, client)
                AuditLog(POSITION, remove ? "cover_remove" : "cover", AuditActorOf(event), { layer_uid: current.uid.trim() })
            }
            await Query({ text: "COMMIT" }, client)
        } finally {
            // Nothing to do if already COMMITted (it only warns).
            await RollbackAndRelease(client)
        }
        const row = await loadShared(event, uid)
        return row ? ResponseJson((await toLayers([row]))[0]) : ResponseStatusCode(404)
    }

    /** GET /layers/:uid/share/public: the current public link (PublicLinkState). Owner and admin only. */
    const getPublicLink = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadOwnedOr(event, uid)
        if (!("uid" in row)) { return row }
        return ResponseJson({ ...await ReadPublicLink("layer", row.uid.trim()), tile_columns: await PublicLinkTileColumns(event, [row.uid.trim()]) })
    }

    /** PUT /layers/:uid/share/public: body PublicLinkUpdateRequest (create, recreate, stop), response PublicLinkState. Owner and admin only. */
    const putPublicLink = async (uid: string, data: unknown, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadOwnedOr(event, uid)
        if (!("uid" in row)) { return row }
        // Only when creating or recreating, the extent is taken with the owner's privileges and kept in the version (so the opening side can fit the view without running SQL in an anonymous request). null when it cannot be taken (no fitting).
        const op = (data as { op?: unknown } | null)?.op
        const extentRes = op === "enable" || op === "regenerate" ? await extent(uid, event).catch(() => null) : null
        const boxes = extentRes?.statusCode === 200 ? ((extentRes.body as { rows?: Array<{ extent?: LonLatBoxes | null }> })?.rows?.[0]?.extent ?? null) : null
        const result = await SetPublicLink("layer", row.uid.trim(), event.userInfo?.user?.uid, data, boxes)
        if ("error" in result) {
            return { ...ResponseApiError({ position: "LAYER_SHARE", reason: result.error }), statusCode: result.statusCode }
        }
        // Public / private of the public link's layers: creating or recreating (also enable of the same link) makes them public; stopping returns them to private only when chosen.
        const visibility = op === "disable"
            ? (data as { make_private?: unknown } | null)?.make_private === true
                ? { private: await UnpublishPublicLinkLayers([row.uid.trim()], { kind: "layer", uid: row.uid.trim() }) } : {}
            : { public: await PublishPublicLinkLayers([row.uid.trim()]) }
        if (result.change !== "none" || Object.values(visibility).some(v => v.length)) {
            AuditLog(POSITION, "public_link", AuditActorOf(event), { layer_uid: row.uid.trim(), change: result.change, ...visibility })
        }
        return ResponseJson({ ...result.state, tile_columns: await PublicLinkTileColumns(event, [row.uid.trim()]) })
    }

    /**
     * SECURITY (authorization): PUT /layers/:uid/visibility: body { visibility: "public" | "private" }, response Layer. Changes whether strict-mode serving is public or private
     * (the tile-server's map_configs and levels; no version is added = the api does not keep it). Owner and admin only (same as changing sharing; edit sharing gets 403 not_owner).
     * It is recorded in simple mode too (the gate is only in strict mode). Once public, anyone who knows layer_id can read it without permission.
     */
    const putVisibility = async (uid: string, data: unknown, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadOwnedOr(event, uid)
        if (!("uid" in row)) { return row }
        const visibility = (data as { visibility?: unknown } | null)?.visibility
        if (!LAYER_VISIBILITIES.includes(visibility as LayerVisibility)) { return layerError("invalid_visibility", 400) }
        try {
            if (!await SetSavedLayerVisibility(row.uid.trim(), visibility as LayerVisibility)) { return layerError("tile_server_error", 502) }
        } catch (e) {
            if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode) }
            throw e
        }
        AuditLog(POSITION, "visibility", AuditActorOf(event), { layer_uid: row.uid.trim(), visibility })
        return ResponseJson((await toLayers([row]))[0])
    }

    /**
     * GET /layers/:uid/maps: maps that place this layer (LayerMapsResult). Owner or admin.
     * Others get 403 not_owner (the person is signed in, so the existence of the layer is not hidden). A nonexistent layer is 404.
     */
    const layerMaps = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) {
            const exists = await First<{ uid: string }>(`SELECT uid FROM $T{map_layers_live} WHERE uid = $1`, [uid])
            return exists ? layerError("not_owner", 403) : ResponseStatusCode(404)
        }
        // For an admin, only the names of their own maps and maps shared with them (an admin does not get other people's map names just for being admin).
        const rows = await Rows<{ uid: string | null, name: string | null, mine: boolean, own_style: boolean }>(
            LAYER_MAPS_SQL, [row.uid.trim(), userUidOf(event)]) ?? []
        const [mine, others] = _.partition(rows, r => r.mine)
        return ResponseJson({
            maps: mine.map(r => ({ uid: r.uid!.trim(), name: r.name ?? r.uid!.trim(), own_style: r.own_style })),
            others: { count: others.length, own_style: others.filter(r => r.own_style).length },
        } satisfies LayerMapsResult)
    }

    /**
     * POST /layers: body LayerCreateRequest, response Layer.
     * POST /layers/:uid/duplicate: body LayerDuplicateRequest, response Layer (a new uid; reusing a style is done with this).
     */
    const post_index: HandleResponseServiceDef = [
        async (params: HandleResponseRequestParams, event: RequestEvent) => {
            const [uid, action, ...rest] = params.path ?? []
            if (uid && action === "seed" && !rest.length) { return seed(uid, params, event) }
            if (uid && action === "export" && rest.length === 1 && rest[0] === "pmtiles") {
                return ExpressResponse(params.response, await exportPmtiles(uid, params.data, event))
            }
            ExpressResponse(params.response, await postIndex(params, event))
        },
        { role: "user", enableSubPath: true, handleResponse: true },
    ]

    /** POST /layers, /layers/:uid/duplicate, /layers/:uid/stats (seed streams progress, so post_index holds the response). */
    const postIndex = async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
        const [uid, action, ...rest] = params.path ?? []
        const data = (params.data ?? {}) as AnyObject
        if (uid) {
            return rest.length ? ResponseStatusCode(404)
                : action === "duplicate" ? duplicate(uid, data, event)
                    : action === "stats" ? stats(uid, data, event)
                        : ResponseStatusCode(404)
        }
        const name = parseName(data.name)
        if (!name) { return layerError("invalid_name", 400) }
        const source = parseSource(data.source)
        if (!source) { return layerError("invalid_source", 400) }
        const style = styleOr400(data.style ?? null)
        if (!("style" in style)) { return style }
        if (!_.isNil(data.origin) && !LAYER_ORIGINS.includes(data.origin)) { return layerError("invalid_body", 400) }
        const origin: LayerOrigin = data.origin ?? (source.kind === "table" ? "table_map" : "query_tab")
        const autoSeedMaxZoom = parseAutoSeedMaxZoom(data.auto_seed_max_zoom)
        if (autoSeedMaxZoom === "invalid" || (source.kind === "table" && !_.isNil(autoSeedMaxZoom))) { return layerError("invalid_auto_seed", 400) }
        const autoSeedRaster = parseAutoSeedRaster(data.auto_seed_raster)
        if (autoSeedRaster === "invalid" || (source.kind === "table" && !_.isNil(autoSeedRaster))) { return layerError("invalid_auto_seed", 400) }
        const autoPmtiles = parseAutoPmtiles(data.auto_pmtiles)
        if (autoPmtiles === "invalid" || (source.kind === "table" && !_.isNil(autoPmtiles))) { return layerError("invalid_auto_pmtiles", 400) }
        if (autoPmtiles) {
            const denied = await checkAutoPmtilesAccess(event, autoPmtiles)
            if (denied) { return denied }
        }
        const simplify = parseSimplify(data.simplify)
        if (simplify === "invalid") { return layerError("invalid_simplify", 400) }
        const overview = parseOverview(data.overview)
        if (overview === "invalid") { return layerError("invalid_overview", 400) }
        const tileColumns = parseTileColumns(data.tile_columns)
        if (tileColumns === "invalid") { return layerError("invalid_tile_columns", 400) }
        return CreateMapLayer(event, {
            name, source, style: style.style, origin, autoSeedMaxZoom, autoSeedRaster, autoPmtiles, simplify, overview, tileColumns, strictTileColumns: true,
        })
    }

    /**
     * Duplicate: rebuilds the original's data source with the effective role of the person duplicating, as a new layer (the style is kept as is).
     * Automatic PMTiles re-export is not copied (it involves export permission and destinations, and must not silently start writing to another place of the same destination).
     */
    const duplicate = async (uid: string, data: AnyObject, event: RequestEvent): Promise<ResponseData> => {
        // People it is shared with (even view-only) can duplicate. The person duplicating becomes the owner, and the layer is recorded and read with their current role.
        const row = await loadShared(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        // A layer shared with SQL hidden cannot be duplicated, since duplicating would copy the SQL (a table layer has no SQL, so it can be duplicated).
        if (row.hide_sql && row.source_kind === "query") { return layerError("sql_hidden", 403) }
        const name = _.isNil(data.name) ? FillText(NameTextsFor(await UserLocale(userUidOf(event))).copy_name, { name: row.name ?? uid }).slice(0, LAYER_NAME_MAX_LENGTH) : parseName(data.name)
        if (!name) { return layerError("invalid_name", 400) }
        // If a style is passed, the layer is created with it ("Save as a new layer" in the map drawer).
        const style = _.isUndefined(data.style) ? { style: storedStyle(row.style) } : styleOr400(data.style)
        if (!("style" in style)) { return style }
        return CreateMapLayer(event, { name, source: storedSource(row), style: style.style, origin: "duplicate", tags: row.tags,
            autoSeedMaxZoom: row.properties?.auto_seed_max_zoom, autoSeedRaster: row.properties?.auto_seed_raster ?? null, simplify: row.properties?.simplify ?? null,
            overview: row.properties?.overview ?? null,
            // Carried columns are copied too (columns the duplicating person's role cannot read are silently dropped).
            tileColumns: row.properties?.tile_columns ?? null })
    }

    /**
     * GET /layers/:uid/columns: data columns (LayerColumn[]; excluding the geometry column and key columns; before narrowing by tile_columns = for choosing the columns to narrow to and the styling column). Owner or admin.
     */
    const columns = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        return withLayerData(event, row, STATS_POSITION, async (client, data) => ResponseJson(await DescribeLayerColumns(client, data)))
    }

    /**
     * GET /layers/:uid/datasource: columns and, for a query layer, the same built SQL that is given to the tile-server (LayerDatasource). Owner or admin.
     * The SQL wraps the saved SQL that the owner and admin can already see. null for table layers (the SQL of .mml is built in shared).
     * With srid, the proj4text of that SRID from spatial_ref_sys (srs of .mml; +init=epsg: cannot be read by Mapnik 3.1 with PROJ 6 or later).
     */
    const datasource = async (uid: string, sridParam: unknown, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        const srid = _.isNil(sridParam) ? null : Number(sridParam)
        if (srid !== null && !(Number.isInteger(srid) && srid > 0)) { return layerError("invalid_srid", 400) }
        return withLayerData(event, row, STATS_POSITION, async (client, data) => {
            const proj4 = srid !== null && data.postgis
                ? (await Query({
                    text: `SELECT proj4text FROM ${pg.escapeIdentifier(data.postgis)}.spatial_ref_sys WHERE srid = $1`, values: [srid], expandSchema: false,
                }, client) as { proj4text: string | null }[] | null)?.[0]?.proj4text?.trim() || null
                : null
            return ResponseJson({
                columns: await DescribeLayerColumns(client, data),
                sql: row.source_kind === "query" ? data.sql : null,
                proj4,
            } satisfies LayerDatasource)
        })
    }

    /**
     * GET /layers/:uid/extent: initial extent (LayerExtent). Owner or admin. Not included in the list or single fetch; looked up only when opening.
     * Read with the owner's effective role (same as tiles). Table: EstimateExtent (statistics -> ST_Extent; for the whole table, ignoring the filter).
     * Query: ST_Extent of the geometry of the layer's SQL (up to the statement_timeout of withLayerData). extent: null when it cannot be taken.
     */
    const extent = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        if (row.source_kind !== "table") {
            return withLayerData(event, row, POSITION, async (client, data) => ResponseJson({ extent: await LayerDataExtent(client, data) }))
        }
        const owner = await asOwner(event, row)
        if (!owner) { return layerError("owner_unavailable", 409) }
        const src = storedSource(row)
        if (src.kind !== "table") { return layerError("invalid_source", 400) }
        return WithUserTable(src.table_uid, owner, POSITION, async (client, meta) =>
            ResponseJson({ extent: await EstimateExtent(client, meta, ResolveGeomColumn(meta, src.geom_column)) }),
        { operation: "stats", onMissing: DeletedOrNotFound(src.table_uid, owner, POSITION) })
    }

    /**
     * POST /layers/:uid/stats: body LayerStatsRequest, response LayerStatsResult. Owner or admin.
     * The column must match exactly a name among the layer's columns (the same as columns; else 400 invalid_column).
     */
    const stats = async (uid: string, data: AnyObject, event: RequestEvent): Promise<ResponseData> => {
        const method = data.method as LayerStatsMethod
        if (!LAYER_STATS_METHODS.includes(method) || typeof data.column !== "string" || !Number.isInteger(data.classes)) {
            return layerError("invalid_body", 400, undefined, STATS_POSITION)
        }
        const max = method === "unique" ? LAYER_STATS_MAX_CATEGORIES : LAYER_STATS_MAX_CLASSES
        const min = method === "unique" ? 1 : LAYER_STATS_MIN_CLASSES
        if (data.classes < min || data.classes > max) { return layerError("invalid_body", 400, undefined, STATS_POSITION) }
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        return withLayerData(event, row, STATS_POSITION, async (client, layerData) => {
            const column = (await DescribeLayerColumns(client, layerData)).find(c => c.name === data.column)
            if (!column) { return layerError("invalid_column", 400, undefined, STATS_POSITION) }
            return ResponseJson(await FetchLayerStats(client, layerData, column, method, data.classes))
        })
    }

    /**
     * POST /layers/:uid/seed: body LayerSeedRequest. Calls the tile-server's POST /layers/:id/seed as is and relays the response.
     * - Who is allowed: export.access in app.yaml (CanExport). In addition, the person must be able to see the layer (owner or admin) and,
     *   for a table layer, the source table must be visible to the requester's effective role (tiles are served without authentication, but the bulk render endpoint is restricted separately).
     * - destination: must be registered on the tile-server and usable for seed (GET /destinations), and match the destination's access too
     *   (an unknown or non-seed name is 400 destination_not_found; not matching is 403 destination_forbidden). Other body checks (zoom, bbox,
     *   params, 422 for count and size) are the tile-server's.
     * - Calling sync with Accept: text/plain or text/event-stream streams the tile-server's progress as is (cURL `curl -N`).
     *   A JSON sync calls the tile-server with SSE and waits for the end (headers arrive early, so it is not cut by fetch's header wait).
     * SECURITY (authorization): layer_id is never taken from the client (only the uid of map_layers confirmed by loadRow is passed).
     * A query layer does not run the SQL again with the requester's effective role to check; as with tiles, it renders with the owner's pg_role recorded on the tile-server.
     */
    const seed = async (uid: string, params: HandleResponseRequestParams, event: RequestEvent): Promise<void> => {
        const res = params.response
        const reply = (data: ResponseData) => ExpressResponse(res, data)
        if (!await CanExport(event.userInfo?.user)) { return reply(layerError("export_forbidden", 403, undefined, SEED_POSITION)) }
        const data = params.data ?? {}
        const destination = (data as AnyObject).destination
        if (!_.isPlainObject(data) || (!_.isNil(destination) && !_.isString(destination))) {
            return reply(layerError("invalid_body", 400, undefined, SEED_POSITION))
        }
        const row = await loadRow(event, uid)
        if (!row) { return reply(ResponseStatusCode(404)) }
        if (row.source_kind === "table" && !row.t_visible) { return reply(layerError("table_not_visible", 403, undefined, SEED_POSITION)) }
        if (_.isString(destination)) {
            const denied = await checkDestination(event, destination, "seed")
            if (denied) { return reply(denied) }
        }

        const payload = _.pick(data as AnyObject, ["min_zoom", "max_zoom", "bbox", "params", "threads", "destination", "mode", "format", "ratio", "colors"])
        // When the job exists, it goes into the ledger (state comes from the tile-server's jobs).
        const user = event.userInfo?.user
        await RelayTileSeed(params, payload,
            (accept, signal) => SeedTileLayer(row.uid.trim(), payload, accept, signal),
            jobUid => RecordLayerSeed({ layerUid: row.uid.trim(), jobUid, userUid: user?.uid, request: payload, viaApiKey: !!user?.isApi }))
    }

    /** GET /layers/:uid/seeds: the layer's seeds (ledger + the tile-server's job rows; newest first, up to 20). Owner or admin (visible whoever requested them; export permission and table visibility are not checked since it only reads). */
    const seeds = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        return ResponseJson(await ListLayerSeeds({ layerUid: row.uid.trim() }))
    }

    /** GET /layers/:uid/exports: the layer's PMTiles exports (ledger + the tile-server's job rows; newest first, up to 20). Owner or admin (read-only, same as seeds). */
    const exports = async (uid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        return ResponseJson(await ListLayerSeeds({ layerUid: row.uid.trim() }, "pmtiles"))
    }

    /**
     * GET /layers/:uid/destinations?usage=seed|pmtiles: destinations this user may use for this layer (name and kind only). Choices for the screen.
     * Without usage it is seed. Empty for people who cannot seed or export (CanExport); 404 when the layer cannot be seen.
     */
    const destinations = async (uid: string, usageParam: unknown, event: RequestEvent): Promise<ResponseData> => {
        const usage = _.isNil(usageParam) ? "seed" : usageParam as LayerDestinationUsage
        if (!LAYER_DESTINATION_USAGES.includes(usage)) { return layerError("invalid_body", 400, undefined, SEED_POSITION) }
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        return UsableDestinations(event, usage)
    }

    /**
     * POST /layers/:uid/export/pmtiles: body LayerPmtilesRequest. The response is the start of the tile-server's async job
     * ({ layer_id, job_uid, status, job_status_url }). Permission is the same as seed (export.access -> owner or admin -> for a table layer, the source table must be visible to
     * the requester -> the destination's access). Always async to the tile-server (there is no way to stream progress, and sync is cut by the front's 60 seconds).
     * MVT only for cache layers (for direct the tile-server's 409 export_not_applicable is returned as is). With format (png, webp), ratio and colors it makes
     * raster PMTiles (direct is allowed). When the job exists it goes into the ledger with kind = pmtiles.
     * SECURITY (authorization): layer_id is never taken from the client (same as seed).
     */
    const exportPmtiles = async (uid: string, data: unknown, event: RequestEvent): Promise<ResponseData> => {
        const user = event.userInfo?.user
        if (!await CanExport(user)) { return layerError("export_forbidden", 403, undefined, SEED_POSITION) }
        const body = data ?? {}
        const destination = (body as AnyObject).destination
        if (!_.isPlainObject(body) || (!_.isNil(destination) && !_.isString(destination))) {
            return layerError("invalid_body", 400, undefined, SEED_POSITION)
        }
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        if (row.source_kind === "table" && !row.t_visible) { return layerError("table_not_visible", 403, undefined, SEED_POSITION) }
        if (_.isString(destination)) {
            const denied = await checkDestination(event, destination, "pmtiles")
            if (denied) { return denied }
        }
        const payload = _.pick(body as AnyObject, ["min_zoom", "max_zoom", "destination", "format", "ratio", "colors"])
        try {
            const { status, ok, body: started } = await ExportTileLayerPmtiles(row.uid.trim(), payload)
            if (!ok) { return tileSeedError(status, started) }
            const head = (started?.rows?.[0] ?? {}) as AnyObject
            if (_.isString(head.job_uid)) {
                await RecordLayerSeed({ layerUid: row.uid.trim(), jobUid: head.job_uid, userUid: user?.uid, request: payload, viaApiKey: !!user?.isApi, kind: "pmtiles" })
            }
            return ResponseJson(head)
        } catch (e) {
            if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode, undefined, SEED_POSITION) }
            throw e
        }
    }

    /**
     * GET /layers/:uid/jobs/:job_uid/file: downloads a PMTiles file of a download destination to the requester's hand.
     * Only the person who requested that job in the ledger, or an admin, can download it (even the layer's owner cannot download what someone else requested).
     * At download time export.access, table visibility and the destination's access are checked again (if the permission was removed after requesting, it cannot be downloaded). Range is relayed as is.
     * SECURITY (authorization): see above.
     */
    const download = async (uid: string, jobUid: string, params: HandleResponseRequestParams, event: RequestEvent): Promise<void> => {
        const res = params.response
        const reply = (data: ResponseData) => ExpressResponse(res, data)
        const user = event.userInfo?.user
        const row = await loadRow(event, uid)
        if (!row) { return reply(ResponseStatusCode(404)) }
        const entry = await FindLayerJob({ layerUid: row.uid.trim() }, jobUid)
        const mine = user?.role === "admin" || (!!user?.uid && entry?.created_user_uid?.trim() === user.uid)
        if (!entry || entry.kind !== "pmtiles" || !_.isString(entry.request.destination) || !mine) { return reply(ResponseStatusCode(404)) }
        if (!await CanExport(user)) { return reply(layerError("export_forbidden", 403, undefined, SEED_POSITION)) }
        if (row.source_kind === "table" && !row.t_visible) { return reply(layerError("table_not_visible", 403, undefined, SEED_POSITION)) }
        const denied = await checkDestination(event, entry.request.destination, "pmtiles")
        if (denied) { return reply(denied) }

        await RelayPmtilesDownload(params, (range, signal) => FetchTilePmtilesFile(row.uid.trim(), jobUid, range, signal))
    }

    /** GET /layers/:uid/jobs/:job_uid: a row of a tile-server job (seed, PMTiles, rebuild). Owner or admin. */
    const job = async (uid: string, jobUid: string, event: RequestEvent): Promise<ResponseData> => {
        const row = await loadRow(event, uid)
        if (!row) { return ResponseStatusCode(404) }
        try {
            const { status, ok, body } = await GetTileLayerJob(row.uid.trim(), jobUid)
            if (ok) { return ResponseJson(body?.rows?.[0] ?? null) }
            return status === 404 ? ResponseStatusCode(404) : tileSeedError(status, body)
        } catch (e) {
            if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode, undefined, SEED_POSITION) }
            throw e
        }
    }

    /**
     * PUT /layers/:uid: body LayerUpdateRequest (partial update), response Layer.
     * - 409 conflict when base_created_at differs from the live version; 409 busy when the same layer is being saved at the same time.
     * - With source, the data is replaced (the kind can change too). Even without it, a table layer whose source table's structure or name changed
     *   (table.status = changed) is rebuilt. Either way the tile-server is PATCHed (with bump_cache_buster); layer_id and URL do not change.
     * - If only style, name or tags change, the tile-server is not called. If nothing changes, no version is added.
     * - If auto_seed_max_zoom, auto_pmtiles (query layers only) or simplify changes and the data does not, only the settings are sent to the tile-server (no rebuild.
     *   When simplify changes the tile-server raises cache_buster). Attaching or changing auto_pmtiles needs the export permission (export.access and the destination's access).
     * - With rebuild: true (structure update; owner and admin only), it is rebuilt from the saved source even if the structure did not change.
     * - tile_columns (owner and admin only) also does not rebuild when only the setting changes (the tile-server raises cache_buster). The label point columns for polygons are sent again too.
     */
    const put_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, ...rest] = params.path ?? []
            if (!uid || rest.length > 2) { return ResponseStatusCode(404) }
            if (rest.length === 2) { return rest[0] === "share" && rest[1] === "public" ? putPublicLink(uid, params.data, event) : ResponseStatusCode(404) }
            if (rest.length === 1 && rest[0] === "cover") { return putCover(uid, params.data, event) }
            if (rest.length === 1 && rest[0] === "visibility") { return putVisibility(uid, params.data, event) }
            if (rest.length === 1) { return rest[0] === "share" ? putShare(uid, params.data, event) : ResponseStatusCode(404) }
            const data = (params.data ?? {}) as AnyObject
            if (typeof data.base_created_at !== "string" || Number.isNaN(new Date(data.base_created_at).getTime())) {
                return layerError("invalid_body", 400)
            }
            const current = await loadShared(event, uid)
            if (!current) { return ResponseStatusCode(404) }
            // View-only sharing cannot edit. Edit sharing is only name, style and tags (the data runs with the owner's role, so editors may not replace it).
            if (current.access === "view") { return layerError("not_editable", 403) }
            if (current.access === "edit" && SHARED_EDIT_FORBIDDEN_KEYS.some(k => !_.isUndefined(data[k]))) { return layerError("not_editable", 403) }
            // In strict mode, shared layers that the current role cannot read cannot be edited (same check as reading).
            const blocked = (await blockedReasons(event, [current])).get(uid.trim())
            if (blocked) { return layerError("blocked_for_role", 403, blocked) }
            const name = _.isUndefined(data.name) ? current.name ?? current.uid.trim() : parseName(data.name)
            if (!name) { return layerError("invalid_name", 400) }
            let style = storedStyle(current.style)
            if (!_.isUndefined(data.style)) {
                const parsed = styleOr400(data.style)
                if (!("style" in parsed)) { return parsed }
                style = parsed.style
            }
            let tags = current.tags ?? null
            if (!_.isUndefined(data.tags)) {
                const parsed = NormalizeTags(data.tags)
                if (parsed === undefined) { return layerError("invalid_tags", 400) }
                tags = parsed
            }
            let source: SourceInput | null = null
            if (!_.isUndefined(data.source)) {
                source = parseSource(data.source)
                if (!source) { return layerError("invalid_source", 400) }
            }
            // Auto seed is for query layers only (it is cleared when changed to a table).
            const parsedAutoSeed = parseAutoSeedMaxZoom(data.auto_seed_max_zoom)
            const nextKind = source?.kind ?? current.source_kind
            if (parsedAutoSeed === "invalid" || (nextKind === "table" && !_.isNil(parsedAutoSeed))) { return layerError("invalid_auto_seed", 400) }
            const currentAutoSeed = current.properties?.auto_seed_max_zoom ?? null
            const autoSeedMaxZoom = nextKind === "table" ? null : _.isUndefined(parsedAutoSeed) ? currentAutoSeed : parsedAutoSeed
            const parsedAutoSeedRaster = parseAutoSeedRaster(data.auto_seed_raster)
            if (parsedAutoSeedRaster === "invalid" || (nextKind === "table" && !_.isNil(parsedAutoSeedRaster))) { return layerError("invalid_auto_seed", 400) }
            const currentAutoSeedRaster = current.properties?.auto_seed_raster ?? null
            const autoSeedRaster = nextKind === "table" ? null : _.isUndefined(parsedAutoSeedRaster) ? currentAutoSeedRaster : parsedAutoSeedRaster
            const autoSeedRasterChanged = !_.isEqual(autoSeedRaster, currentAutoSeedRaster)
            // Automatic PMTiles re-export is the same (cleared when changed to a table). The export permission is checked only when attaching or changing.
            const parsedAutoPmtiles = parseAutoPmtiles(data.auto_pmtiles)
            if (parsedAutoPmtiles === "invalid" || (nextKind === "table" && !_.isNil(parsedAutoPmtiles))) { return layerError("invalid_auto_pmtiles", 400) }
            const currentAutoPmtiles = current.properties?.auto_pmtiles ?? null
            const autoPmtiles = nextKind === "table" ? null : _.isUndefined(parsedAutoPmtiles) ? currentAutoPmtiles : parsedAutoPmtiles
            const autoPmtilesChanged = !_.isEqual(autoPmtiles, currentAutoPmtiles)
            // Simplification method (table and query layers; kept when the kind changes).
            const parsedSimplify = parseSimplify(data.simplify)
            if (parsedSimplify === "invalid") { return layerError("invalid_simplify", 400) }
            const currentSimplify = current.properties?.simplify ?? null
            const simplify = _.isUndefined(parsedSimplify) ? currentSimplify : parsedSimplify
            const simplifyChanged = simplify !== currentSimplify
            // Zoom simplification (table and query layers; kept when the kind changes).
            const parsedOverview = parseOverview(data.overview)
            if (parsedOverview === "invalid") { return layerError("invalid_overview", 400) }
            const currentOverview = OverviewSettingOf(current.properties as Record<string, unknown> | null)
            const overview = _.isUndefined(parsedOverview) ? currentOverview : parsedOverview
            const overviewChanged = overview !== currentOverview
            // Columns carried in tiles (owner and admin only; edit sharing got 403 above). Matching with the data's result is below (prepared columns when rebuilding, the current data's columns when only the setting narrows them).
            const parsedTileColumns = parseTileColumns(data.tile_columns)
            if (parsedTileColumns === "invalid") { return layerError("invalid_tile_columns", 400) }
            const currentTileColumns = current.properties?.tile_columns ?? null
            const requestedTileColumns = _.isUndefined(parsedTileColumns) ? currentTileColumns : parsedTileColumns
            if (autoPmtilesChanged && autoPmtiles) {
                const denied = await checkAutoPmtilesAccess(event, autoPmtiles)
                if (denied) { return denied }
            } else if (autoPmtiles && (!_.isUndefined(data.source) || data.resave_role === true || data.rebuild === true)) {
                // Replacing the data while it stays attached (swapping the SQL, recording the role again) needs the same permission as attaching. Without it, the automatic export is stopped first
                // (auto_pmtiles: null in the same request is fine) and then saved. Structure update (rebuild) records the role again, so it is the same. A rebuild from the saved source (the table's structure changed) is not checked.
                if (await checkAutoPmtilesAccess(event, autoPmtiles)) { return layerError("auto_pmtiles_forbidden", 403) }
            }
            // Checked beforehand (preparing the data runs the user's table and SQL, so it does not run for a stale version). Checked again after taking the lock.
            if (!isSameVersion(current.updated_at, data.base_created_at)) { return layerError("conflict", 409) }
            // A rebuild from the saved source is for the owner and admin only (even if it looks "changed" from the view of edit sharing, it is not rebuilt).
            if (!source && current.access === "owner" && tableStatus(current) === "changed") { source = storedSource(current) }
            // Records the role again (the webui's "Save again with the current role": fixes self layers that cannot be served in strict mode = role_reselect_required):
            // rebuilds from the saved source with the owner's current role (edit of asOwner).
            if (!source && data.resave_role === true) { source = storedSource(current) }
            // Structure update (webui): even if the structure did not change, rebuilds from the saved source and rebuilds the tile cache
            // (to carry columns added later and drop the old cache). Owner and admin only (edit sharing gets 403 through SHARED_EDIT_FORBIDDEN_KEYS).
            if (!source && data.rebuild === true) { source = storedSource(current) }

            // The data is checked with the owner's effective role and the owner's pg_role is passed to the tile-server too (even when an admin edits, it does not exceed the owner's privileges).
            const owner = source ? await asOwner(event, current, { edit: true }) : null
            if (source && !owner) { return layerError("owner_unavailable", 409) }
            let prepared: PreparedSource | null = null
            if (source) {
                const p = await prepareSource(owner!, source, POSITION, event)
                if (!isPrepared(p)) { return p }
                prepared = p
            }
            // When rebuilding, fit to the prepared columns (400 for a sent name that is missing; recorded names that vanished are silently dropped). When only the setting narrows columns,
            // the current data's columns are looked up with the owner's privileges and matched (the tile-server also matches with probe; this one is to return 400 to the user).
            let tileColumns: string[] | null = requestedTileColumns
            if (prepared) {
                const fitted = fitTileColumns(requestedTileColumns, prepared.propertyNames, !_.isUndefined(parsedTileColumns))
                if (fitted === "invalid") { return layerError("invalid_tile_columns", 400) }
                tileColumns = fitted
            } else if (requestedTileColumns && !_.isEqual(requestedTileColumns, currentTileColumns)) {
                let names = null as string[] | null
                const res = await withLayerData(event, current, POSITION, async (client, data) => {
                    names = (await DescribeLayerColumns(client, data)).map(c => c.name)
                    return ResponseJson([])
                })
                if (!names) { return res }
                if (fitTileColumns(requestedTileColumns, names, true) === "invalid") { return layerError("invalid_tile_columns", 400) }
            }
            const nameChanged = name !== current.name
            const styleChanged = !_.isEqual(style, current.style ?? null)
            const tagsChanged = !_.isEqual(tags, current.tags ?? null)
            const autoSeedChanged = autoSeedMaxZoom !== currentAutoSeed
            const tileColumnsChanged = !_.isEqual(tileColumns, currentTileColumns)
            if (!prepared && !nameChanged && !styleChanged && !tagsChanged && !autoSeedChanged && !autoSeedRasterChanged && !autoPmtilesChanged && !simplifyChanged
                && !overviewChanged && !tileColumnsChanged) {
                return ResponseJson((await toLayers([current]))[0])
            }

            const pgRole = owner?.userInfo?.user?.pgRole ?? null
            const client = await Client(true)
            let tile: TileLayerRow | undefined
            try {
                if (!await GuardTransaction(client, "layer", event.userInfo?.user?.uid, current.uid.trim())) {
                    return layerError("busy", 409)
                }
                const live = await First<{ updated_at: Date }>(CURRENT_VERSION_SQL, [current.uid], client)
                if (!live) { return ResponseStatusCode(404) }
                if (!isSameVersion(live.updated_at, data.base_created_at)) { return layerError("conflict", 409) }
                const kept: LayerValues = {
                    name,
                    sourceKind: current.source_kind,
                    tableUid: current.table_uid?.trim() ?? null,
                    structureHash: current.table_structure_hash,
                    query: current.query,
                    searchPath: current.search_path ?? null,
                    geomColumn: current.geom_column,
                    style,
                    properties: {
                        ...current.properties, auto_seed_max_zoom: autoSeedMaxZoom, auto_seed_raster: autoSeedRaster, auto_pmtiles: autoPmtiles, simplify, overview,
                        tile_columns: tileColumns,
                    },
                    tags,
                    pgRole: current.pg_role ?? null,
                    coverSha256: current.cover_sha256 ?? null,
                }
                const next: LayerValues = prepared ? rebuiltValues(kept, prepared, pgRole) : kept
                await insertVersion(client, current.uid.trim(), event.userInfo?.user?.uid ?? null, next)
                if (prepared) {
                    tile = await PatchTileLayer(current.uid.trim(), await rebuiltTilePayload(current.uid.trim(), prepared, next))
                } else if (autoSeedChanged || autoSeedRasterChanged || autoPmtilesChanged || simplifyChanged || styleChanged || tileColumnsChanged) {
                    // Settings only: the tile-server does not rebuild (it queues auto seed and export of the current generation for what changed; for simplify it raises cache_buster.
                    // style is only the raster look).
                    tile = await PatchTileLayerSettings(current.uid.trim(), {
                        ...(autoSeedChanged ? { auto_seed_max_zoom: autoSeedMaxZoom } : {}),
                        ...(autoSeedRasterChanged ? { auto_seed_raster: autoSeedRaster } : {}),
                        ...(autoPmtilesChanged ? { auto_pmtiles: autoPmtiles } : {}),
                        ...(simplifyChanged ? { simplify } : {}),
                        // When columns change, the label point columns for polygons go along (the tile-server matches the pair after writing; label point columns are only among the carried columns).
                        ...(tileColumnsChanged ? { columns: tileColumnsPayload(tileColumns, current.source_kind, current.properties?.key_kind) } : {}),
                        ...(styleChanged || tileColumnsChanged ? await rasterStyleOf(current.uid.trim(), next) : {}),
                    })
                }
                await Query({ text: "COMMIT" }, client)
                // layer_pg_role is the role recorded on the layer (when an admin edits someone else's layer, the owner's role; pg_role is the current role of the person who edited).
                AuditLog(POSITION, "update", AuditActorOf(event), { layer_uid: current.uid.trim(), rebuilt: !!prepared, layer_pg_role: next.pgRole })
            } catch (e) {
                if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode) }
                throw e
            } finally {
                // Nothing to do if already COMMITted (it only warns).
                await RollbackAndRelease(client)
            }
            // Zoom simplification levels (after COMMIT; a failure leaves the save successful): if the data was replaced, rebuild or delete them. If only settings changed,
            // build from the saved source with the role recorded on the layer and register, or delete when not building.
            if (prepared) {
                await syncOverview(current.uid.trim(), prepared, overview, tile?.row_count_estimate, pgRole, true)
            } else if (overviewChanged) {
                const estimate = (await GetTileLayers([current.uid.trim()])).get(current.uid.trim())?.row_count_estimate
                if (!WantsOverview(overview, estimate)) {
                    await SyncSavedLayerOverview(current.uid.trim(), null, { pgRole: null, tileRole: "", searchPath: [], tableUid: null, rebuild: false })
                    WatchRasterOverview(current.uid.trim())
                } else {
                    const reader = await asOwner(event, current)
                    const p = reader ? await prepareSource(reader, storedSource(current), POSITION) : null
                    if (p && isPrepared(p)) {
                        await syncOverview(current.uid.trim(), p, overview, estimate, current.pg_role ?? null, false)
                    } else {
                        console.warn("[LAYERS]", "could not prepare the overview of a saved layer", current.uid.trim())
                    }
                }
            }
            const row = await loadShared(event, uid)
            return row ? ResponseJson((await toLayers([row], tile ? new Map([[tile.layer_id, tile]]) : undefined))[0]) : ResponseStatusCode(404)
        },
        { role: "user", enableSubPath: true },
    ]

    /**
     * DELETE /layers/:uid: soft delete (adds a deleted_at version) and DELETE on the tile-server. Response { uid, deleted_at }.
     * It is fine if the tile-server does not have it (404). If the tile-server fails, ROLLBACK (the layer stays).
     */
    const delete_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [uid, ...rest] = params.path ?? []
            if (uid && rest.length === 1 && rest[0] === "cover") { return putCover(uid, null, event, true) }
            if (!uid || rest.length) { return ResponseStatusCode(404) }
            // Only the owner and admin can delete (edit sharing cannot).
            const current = await loadOwnedOr(event, uid)
            if (!("uid" in current)) { return current }
            const client = await Client(true)
            try {
                if (!await GuardTransaction(client, "layer", event.userInfo?.user?.uid, current.uid.trim())) {
                    return layerError("busy", 409)
                }
                if (!await First(CURRENT_VERSION_SQL, [current.uid], client)) { return ResponseStatusCode(404) }
                const deleted = await First<{ deleted_at: Date }>(DELETE_SQL, [current.uid, event.userInfo?.user?.uid ?? null], client)
                await DeleteTileLayer(current.uid.trim())
                await Query({ text: "COMMIT" }, client)
                AuditLog(POSITION, "delete", AuditActorOf(event), { layer_uid: current.uid.trim() })
                // Zoom simplification levels are deleted too (they are outside GC; fine if missing, failures are only logged).
                await SyncSavedLayerOverview(current.uid.trim(), null, { pgRole: null, tileRole: "", searchPath: [], tableUid: null, rebuild: false })
                return ResponseJson({ uid: current.uid.trim(), deleted_at: new Date(deleted!.deleted_at).toISOString() })
            } catch (e) {
                if (e instanceof TableLayerError) { return layerError(e.reason, e.statusCode) }
                throw e
            } finally {
                // Nothing to do if already COMMITted (it only warns).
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

// Soft delete version (copies the latest version and sets deleted_at). $1 = uid, $2 = who deleted.
// Copying from live would fail because the INSERT trigger cannot REFRESH live within the same statement (55006), so it copies from the table's latest version
// (that it is in live = not deleted is confirmed by CURRENT_VERSION_SQL after taking the lock).
const DELETE_SQL = `
INSERT INTO $T{map_layers} (uid, created_user_uid, deleted_at, properties, tags, name, source_kind, color,
                            table_uid, table_structure_hash, query, search_path, values, geom_column, style, pg_role, cover_sha256)
SELECT uid, $2, clock_timestamp(), properties, tags, name, source_kind, color,
       table_uid, table_structure_hash, query, search_path, values, geom_column, style, pg_role, cover_sha256
FROM $T{map_layers} WHERE uid = $1
ORDER BY created_at DESC, id DESC
LIMIT 1
RETURNING deleted_at
`

// Version that changes only the cover (copies the latest version and changes only cover_sha256). $1 = uid, $2 = writer, $3 = cover (null removes it).
// Copied from the table's latest version (same reason as DELETE_SQL). Nothing is done to tiles or the tile-server.
const COVER_SQL = `
INSERT INTO $T{map_layers} (uid, created_user_uid, properties, tags, name, source_kind, color,
                            table_uid, table_structure_hash, query, search_path, values, geom_column, style, pg_role, cover_sha256)
SELECT uid, $2, properties, tags, name, source_kind, color,
       table_uid, table_structure_hash, query, search_path, values, geom_column, style, pg_role, $3
FROM $T{map_layers} WHERE uid = $1
ORDER BY created_at DESC, id DESC
LIMIT 1
`

/** The list used by GET /queries/layers (old path). Same as GET /layers. */
export const ListMapLayers = async (event: RequestEvent): Promise<Layer[]> => {
    const userUid = event.userInfo?.user?.uid
    if (!userUid) { return [] }
    // Own layers only (old path; shared ones are not listed).
    return toLayers(await Rows<LayerRow>(LAYERS_SQL, [event.userInfo?.user?.pgRole ?? null, userUid, null, false, "owner"]) ?? [])
}

export default LayersService
