import { RequestEvent, RequestParams } from "@src/app"
import { ResponseApiError, type ResponseData, ResponseJson } from "@src/manager/api_gateway"
import { ServiceDef, ServiceFunc } from "@src/router"
import { First, GetSqlMode, GetSystemSchemaName, Rows, ValidConfig, pgClient } from "kazamap-shared/helpers/db"
import { TileCacheSchema, TileSystemSchema } from "@src/manager/tile_schemas"
import { HidesUserTables } from "@src/manager/role_conn"
import pg from "pg"
import { GetPrivilegesResult } from "kazamap-shared/types/system"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import {
    BASEMAP_OVERLAY_KEYS, BASEMAP_TONES, BasemapColors, BasemapDefinition, BasemapDefinitionSchema, BasemapTone, BasemapUsable, BBoxView, DEFAULT_GLYPHS,
    HiddenBasemapIds, IsBasemapOverlay, FontDefinition, MAP_PURPOSES, MapConfig, MapPurpose, MapSettings, MapView, ParseMapView, ResolveBasemapColors, ResolvedBasemap, SplitBasemapColors,
} from "kazamap-shared/types/map"
import { BuiltinBasemaps, BuiltinFonts, PackFailures, PackInfos, Packs } from "kazamap-shared/plugin/registry"
import { ActiveRegions } from "@src/manager/regions"
import { Notify, NotifyInfo } from "@src/manager/notify"
import { CurrentMail, SendMail, SesUnverifiedIdentities } from "@src/manager/mail"
import { FillText, MailTextsFor, NotifyTextsFor, NotifyLocale } from "@src/manager/mail_texts"
import { ConfigSecretsResult, EnableConfigSecrets, EncryptConfigSecrets, RotateConfigKey } from "@src/manager/config_secrets"
import { LocalAdminAccounts } from "@src/manager/local_admin"
import { LatestStatusOrEmpty } from "@src/manager/status"
import { CleanQueue, FlushSessions, ListQueueJobs, QueueCounts, RedisInfo, RetryQueue, ServerAdminError } from "@src/manager/server_admin"
import { AuditActorOf, AuditLog } from "@src/manager/audit_log"
import { AppOrigin } from "@src/manager/public_url"
import {
    GeneratedBasemapDefinitions, GeneratedBasemapError, GeneratedBasemapFinished, GeneratedBasemapPackage, GeneratedBasemapProgresses, GeneratedBasemapStates, GeneratedBasemapStyle,
    ParseGeneratedBasemapImport, StartGeneratedBasemapBuild, StartGeneratedBasemapImport,
} from "@src/manager/generated_basemaps"
import { GeocodePlaceBuildState, GeocodePlaceLastFinished, GeocodePlaceError, GeocodePlaceStates, StartGeocodePlaceBuild } from "@src/manager/geocode_place_jobs"
import { GeocodePlaceFiles } from "@src/manager/geocode_places"
import { ApiMemoryBytes, RegionMasterDetailError, RegionMasterDetailFiles } from "@src/manager/region_master_details"
import { type GeneratedBasemapBuildRequest, type GetGeneratedBasemapsResult, type GetRegionMasterDetailFilesResult, WHOLE_FILE_RECOMMENDED_MEMORY_BYTES } from "kazamap-shared/types/generated_basemap"
import type { GeocodePlaceBuildRequest, GetGeocodePlacesResult } from "kazamap-shared/types/geocode_place"
import type { GetSystemJobsResult, PostSystemJobsBody, SystemJob } from "kazamap-shared/types/system_job"
import { ClearSystemJobs, SystemJobClears } from "@src/manager/system_job_clears"
import { TableLayerError, TileRasterEnabled } from "@src/manager/table_layer"
import type { GetLocalAdminResult } from "kazamap-shared/types/system"
import { FONT_PACK_LIMITS, type GetFontsResult } from "kazamap-shared/types/fonts"
import { FONT_ZIP_CONTENT_TYPES, FontInstallFailure, FontStoreAvailable, FontStoreTempPath, InstalledFonts, InstallFontPack, ListFonts, ReceiveFontZip, RemoveInstalledFont } from "@src/manager/fonts"
import { rm } from "node:fs/promises"
import _ from "ansuko"

const PERSIST_DIR = process.env.KAZAMAP_CONFIG_DIR ?? "/var/lib/kazamap"

// Schemas where PUBLIC (every role) can CREATE. The default for the public schema up to PG 14
const PUBLIC_CREATABLE_SCHEMAS_SQL = `
SELECT n.nspname
FROM pg_catalog.pg_namespace n
CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
WHERE a.grantee = 0 AND a.privilege_type = 'CREATE'
ORDER BY 1`

/**
 * SECURITY (search_path, CVE-2018-1058): startup warning when PUBLIC can CREATE in some schema.
 * kazamap's own connections use search_path pg_catalog, pg_temp only (shared/helpers/db.ts), but migrations (the connection's default
 * search_path) and user SQL (query tab, tile-server layers) also look up functions in such schemas. Anyone can place a function
 * with a better type match than a built-in one and get it run with another role's privileges. kazamap never REVOKEs on the
 * user's database (it does not intervene in it); it only recommends the REVOKE to the administrator.
 * Does nothing when the database is not configured yet (before setup).
 */
export const WarnPublicCreatableSchemas = async () => {
    if (!ValidConfig()) { return }
    try {
        const rows = await Rows<{ nspname: string }>(PUBLIC_CREATABLE_SCHEMAS_SQL) ?? []
        if (!rows.length) { return }
        const names = rows.map(r => r.nspname)
        console.warn("[SYSTEM]", `Any role can CREATE in schema(s): ${names.join(", ")}. Functions placed there can shadow built-in functions in migrations and in users' SQL (CVE-2018-1058). `
            + `Consider: ${names.map(n => `REVOKE CREATE ON SCHEMA ${pg.escapeIdentifier(n)} FROM PUBLIC;`).join(" ")}`)
    } catch (e) {
        console.warn("[SYSTEM]", "schema privilege check failed", (e as Error)?.message)
    }
}

// Reads the database privileges of the effective role ($2) from the PostgreSQL catalog in one query.
// $1 = system schemas to exclude / $2 = effective role name (null means current_user = kazamap_app).
// has_*_privilege is always true for a superuser, so it yields "can create everything" without a special branch.
const PRIVILEGES_SQL = `
WITH role AS (
    SELECT rolsuper, rolcreatedb
    FROM pg_catalog.pg_roles
    WHERE rolname = COALESCE($2::name, current_user)
), creatable AS (
    SELECT n.nspname
    FROM pg_catalog.pg_namespace n
    WHERE n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
      AND n.nspname <> 'information_schema'
      AND n.nspname <> ALL($1::text[])
      AND pg_catalog.has_schema_privilege(COALESCE($2::name, current_user), n.oid, 'CREATE')
)
SELECT
    COALESCE((SELECT rolsuper FROM role), false)                                     AS is_superuser,
    COALESCE((SELECT rolcreatedb FROM role), false)                                  AS can_create_database,
    pg_catalog.has_database_privilege(COALESCE($2::name, current_user), pg_catalog.current_database()::text, 'CREATE') AS can_create_schema,
    COALESCE((SELECT pg_catalog.array_agg(nspname::text ORDER BY nspname) FROM creatable), '{}') AS creatable_schemas,
    COALESCE($2::name, current_user)                                                  AS effective_role
`

/** kazamap's system schemas (never used for user tables or as import targets) */
export const SystemSchemas = (): string[] => _.compact([GetSystemSchemaName(), TileSystemSchema(), TileCacheSchema()])

/** Database privileges of the effective role (kazamap_app when null). Shared by GET /system/privileges and import target candidates */
export const FetchPrivileges = (pgRole: string | null, client?: pgClient) =>
    First<Omit<GetPrivilegesResult, "can_create_table">>(PRIVILEGES_SQL, [SystemSchemas(), pgRole], client)

/** Error response of the blank basemap endpoints. The message is added where the reason alone does not say what is wrong. Anything unexpected is rethrown. */
const generatedBasemapError = (e: unknown): ResponseData => {
    if (e instanceof GeneratedBasemapError) {
        return { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: e.reason, ...e.message !== e.reason ? { message: e.message } : {} }), statusCode: e.statusCode }
    }
    if (e instanceof TableLayerError) { return { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: e.reason }), statusCode: e.statusCode } }
    throw e
}

/** Unknown ids already warned about (called on every GET /system/map, so each is warned once) */
const warnedDefinitions = new Set<string>()

/**
 * List of built-in ids or definitions -> list of definitions (unknown ids are ignored with a warning). All built-ins when omitted.
 * A build without a region pack keeps working even if app.yaml still lists gsi_pale and the like.
 */
const resolveDefinitions = <T extends { id: string }>(items: (string | T)[] | undefined, builtins: T[], what: string): T[] =>
    (items ?? builtins.map(b => b.id)).flatMap((b): T[] => {
        if (typeof b !== "string") { return [b] }
        const builtin = builtins.find(d => d.id === b)
        if (!builtin && !warnedDefinitions.has(`${what}:${b}`)) {
            warnedDefinitions.add(`${what}:${b}`)
            console.warn("[SYSTEM]", `unknown ${what} id in app.yaml`, b)
        }
        return builtin ? [builtin] : []
    })

/** Warns only once (called on every GET /system/map) */
const warnOnce = (key: string, ...args: unknown[]) => {
    if (warnedDefinitions.has(key)) { return }
    warnedDefinitions.add(key)
    console.warn("[SYSTEM]", ...args)
}

/** Drops unknown values in uses with a warning (so an app.yaml from a version with more purposes does not lose whole definitions) */
const knownUses = (id: string, uses: unknown): unknown => {
    if (!Array.isArray(uses)) { return uses }
    const unknown = uses.filter(u => !(MAP_PURPOSES as readonly unknown[]).includes(u))
    if (unknown.length) { warnOnce(`basemap:uses:${id}`, "unknown purpose(s) in map.basemaps uses (ignored)", id, JSON.stringify(unknown)) }
    return uses.filter(u => !unknown.includes(u))
}

/** Validates tone. Invalid values are warned about and treated as omitted (light) */
const knownTone = (key: string, tone: unknown, ...args: unknown[]): BasemapTone | undefined => {
    if (tone === undefined || (BASEMAP_TONES as readonly unknown[]).includes(tone)) { return tone as BasemapTone | undefined }
    warnOnce(`tone:${key}`, `invalid tone (${BASEMAP_TONES.join(", ")}) in ${key} (ignored)`, ...args, JSON.stringify(tone))
    return undefined
}

/** Drops invalid items and unknown keys in colors with a warning (those items are filled by the next level) */
const knownColors = (key: string, raw: unknown, ...args: unknown[]): BasemapColors => {
    if (raw === undefined) { return {} }
    const { colors, errors } = SplitBasemapColors(raw)
    if (errors.length) { warnOnce(`colors:${key}`, `invalid colors in ${key} (ignored)`, ...args, errors.join("; ")) }
    return colors
}

/**
 * One item of map.basemaps -> definition.
 * - String: a built-in id (unknown ids are ignored with a warning)
 * - Object with a built-in id: an override of the built-in (BASEMAP_OVERLAY_KEYS only; other keys and invalid values are ignored
 *   with a warning. colors are merged into the built-in colors per item, so the definition level wins over the next level)
 * - Override shape (BASEMAP_OVERLAY_KEYS only) with an id that is not built in: same as an unknown id (a build without the
 *   region pack; the save check MapConfigErrors accepts it too)
 * - Any other object: a definition itself. Dropped with a warning if it does not match BasemapDefinitionSchema; unknown keys are
 *   dropped with a warning. Invalid tone or colors do not drop the definition; only that value (for colors, the item) is dropped.
 */
const resolveBasemap = (item: unknown, builtins: BasemapDefinition[]): BasemapDefinition | null => {
    if (typeof item === "string") { return resolveDefinitions<BasemapDefinition>([item], builtins, "basemap")[0] ?? null }
    if (!_.isPlainObject(item) || typeof (item as { id?: unknown }).id !== "string") {
        warnOnce(`basemap:invalid:${JSON.stringify(item)}`, "invalid map.basemaps item in app.yaml (ignored)", JSON.stringify(item))
        return null
    }
    const { id, ...rest } = item as { id: string } & Record<string, unknown>
    // Hidden ones (built-in or generated blank basemaps) are not listed
    if (rest.hidden === true) { return null }
    const shape = BasemapDefinitionSchema.shape
    const builtin = builtins.find(b => b.id === id)
    if (builtin) {
        const ignored = Object.keys(rest).filter(k => !(BASEMAP_OVERLAY_KEYS as readonly string[]).includes(k))
        if (ignored.length) {
            warnOnce(`basemap:overlay:${id}`, `map.basemaps can override only ${BASEMAP_OVERLAY_KEYS.slice(1).join(", ")} of a built-in basemap (ignored)`, id, ignored.join(", "))
        }
        const uses = shape.uses.safeParse(knownUses(id, rest.uses))
        const label = shape.label.safeParse(rest.label)
        if ((rest.uses !== undefined && !uses.success) || (rest.label !== undefined && !label.success)) {
            warnOnce(`basemap:overlay-value:${id}`, "invalid uses or label for a built-in basemap in map.basemaps (ignored)", id)
        }
        const tone = knownTone(`map.basemaps (${id})`, rest.tone, id)
        const colors = { ...builtin.colors, ...knownColors(`map.basemaps (${id})`, rest.colors, id) }
        return {
            ...builtin,
            ...rest.uses !== undefined && uses.success ? { uses: uses.data } : {},
            ...rest.label !== undefined && label.success ? { label: label.data } : {},
            ...tone ? { tone } : {},
            ...!_.isEmpty(colors) ? { colors } : {},
        }
    }
    if (IsBasemapOverlay(item)) { return resolveDefinitions<BasemapDefinition>([id], builtins, "basemap")[0] ?? null }
    const unknownKeys = Object.keys(rest).filter(k => !(k in shape))
    if (unknownKeys.length) { warnOnce(`basemap:keys:${id}`, "unknown key(s) in map.basemaps definition (ignored)", id, unknownKeys.join(", ")) }
    const { tone: rawTone, colors: rawColors, ...definition } = item as Record<string, unknown>
    const parsed = BasemapDefinitionSchema.safeParse({ ...definition, uses: knownUses(id, rest.uses) })
    if (!parsed.success) {
        warnOnce(`basemap:definition:${id}`, "invalid basemap definition in app.yaml (ignored)", id,
            parsed.error.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "))
        return null
    }
    const tone = knownTone(`map.basemaps (${id})`, rawTone, id)
    const colors = knownColors(`map.basemaps (${id})`, rawColors, id)
    return { ...parsed.data, ...tone ? { tone } : {}, ...!_.isEmpty(colors) ? { colors } : {} }
}

/**
 * Resolves tone and colors. colors are resolved per item: the definition's colors (with overrides) -> map.colors[tone] in app.yaml
 * -> DEFAULT_MAP_COLORS[tone]. Invalid tone or colors in region pack or core built-in definitions are also warned about and
 * fall through to the next level (packs are checked separately).
 */
const resolveTone = (b: BasemapDefinition, configured: MapConfig["colors"]): ResolvedBasemap => {
    const tone = knownTone(`basemap (${b.id})`, b.tone, b.id)
    const colors = knownColors(`basemap (${b.id})`, b.colors, b.id)
    return ResolveBasemapColors({ ..._.omit(b, ["tone", "colors"]), ...tone ? { tone } : {}, ...!_.isEmpty(colors) ? { colors } : {} },
        t => _.isPlainObject(configured) ? knownColors(`map.colors.${t}`, (configured as Record<string, unknown>)[t]) : {})
}

/** map.basemaps -> list of definitions (tone and colors resolved). All built-ins when omitted. Duplicate ids after the first are dropped with a warning */
const resolveBasemaps = (map: MapConfig | undefined, builtins: BasemapDefinition[]): ResolvedBasemap[] => {
    const configured = map?.colors
    if (configured !== undefined && !_.isPlainObject(configured)) { warnOnce("map.colors", "invalid map.colors in app.yaml (ignored)", JSON.stringify(configured)) }
    const unknownTones = _.isPlainObject(configured) ? Object.keys(configured!).filter(t => !(BASEMAP_TONES as readonly string[]).includes(t)) : []
    if (unknownTones.length) { warnOnce("map.colors:keys", "unknown tone(s) in map.colors (ignored)", unknownTones.join(", ")) }
    const resolved = (map?.basemaps ?? builtins.map(b => b.id)).map(item => resolveBasemap(item, builtins)).filter(b => !!b)
    return resolved.filter((b, i) => {
        const first = resolved.findIndex(o => o.id === b.id) === i
        if (!first) { warnOnce(`basemap:duplicate:${b.id}`, "duplicate basemap id in map.basemaps (ignored)", b.id) }
        return first
    }).map(b => resolveTone(b, configured))
}

/**
 * Defaults per purpose. Order of candidates: map.purpose_defaults -> default_basemap / default_dark_basemap -> what is usable for
 * the purpose (dark: the first with tone dark, else the first; light: same as the dark default, since shapes are easier to see
 * on a dark map, so it does not switch with the theme).
 * Unknown ids or ids not usable for the purpose in purpose_defaults are warned about and skipped. A default_basemap not usable
 * for the purpose is skipped silently (a purpose-limited basemap as the global default just leaves other purposes with their first).
 */
const resolvePurposeDefaults = (map: MapConfig | undefined, basemaps: BasemapDefinition[]): MapSettings["purpose_defaults"] => {
    const configured = map?.purpose_defaults
    if (configured !== undefined && !_.isPlainObject(configured)) {
        warnOnce("purpose_defaults", "invalid map.purpose_defaults in app.yaml (ignored)", JSON.stringify(configured))
    }
    const purposes = _.isPlainObject(configured) ? configured! : {}
    const unknown = Object.keys(purposes).filter(p => !(MAP_PURPOSES as readonly string[]).includes(p))
    if (unknown.length) { warnOnce("purpose_defaults:keys", "unknown purpose(s) in map.purpose_defaults (ignored)", unknown.join(", ")) }
    const pick = (purpose: MapPurpose) => {
        const usable = basemaps.filter(b => BasemapUsable(b, purpose))
        const ok = (id: unknown) => typeof id === "string" && usable.some(b => b.id === id)
        const specified = (theme: "light" | "dark") => {
            const id = (purposes[purpose] as Record<string, unknown> | undefined)?.[theme]
            if (id === undefined || ok(id)) { return id as string | undefined }
            warnOnce(`purpose_defaults:${purpose}:${theme}`, basemaps.some(b => b.id === id)
                ? `map.purpose_defaults.${purpose}.${theme} is not usable for ${purpose} (uses)` : `unknown basemap id in map.purpose_defaults.${purpose}.${theme}`, JSON.stringify(id))
            return undefined
        }
        const dark = specified("dark") ?? (ok(map?.default_dark_basemap) ? map!.default_dark_basemap! : undefined)
            ?? usable.find(b => b.tone === "dark")?.id ?? usable[0]?.id ?? null
        const light = specified("light") ?? (ok(map?.default_basemap) ? map!.default_basemap! : undefined) ?? dark
        return { light, dark }
    }
    return Object.fromEntries(MAP_PURPOSES.map(p => [p, pick(p)])) as MapSettings["purpose_defaults"]
}

/**
 * Initial map view: map.default_view in app.yaml (ignored with a warning if invalid) -> the pack's extent when exactly one region
 * is active -> null (whole world). With several regions the user picks the main one in My account (web UI localStorage),
 * so the core does not decide.
 */
const resolveDefaultView = (configured: unknown, regions: string[]): MapView | null => {
    if (configured !== undefined) {
        const view = ParseMapView(configured)
        if (view) { return view }
        if (!warnedDefinitions.has("default_view")) {
            warnedDefinitions.add("default_view")
            console.warn("[SYSTEM]", "invalid map.default_view in app.yaml (ignored)", JSON.stringify(configured))
        }
    }
    // The pack's recommended view (recommended.view) or extent (bbox)
    const manifest = (id: string) => Packs().find(p => p.manifest.id === id)?.manifest
    const bboxes = regions.flatMap(id => { const b = manifest(id)?.recommended?.view ?? manifest(id)?.bbox; return b ? [b] : [] })
    return bboxes.length === 1 ? BBoxView(bboxes[0]) : null
}

/**
 * Decides the basemap and font lists and defaults passed to the web UI from map in app.yaml.
 * Strings in basemaps and fonts are built-in ids (unknown ids are ignored with a warning); objects are definitions (basemaps are
 * validated, and an object with a built-in id is an override; see resolveBasemap). All built-ins when omitted.
 * Built-ins are the core's plus those of packs for active regions.
 * The default font depends on the locale (default_font in app.yaml, or the locale's font in locales; DefaultFontFor), so the web UI decides it.
 * generated are blank basemaps finished from masters (treated like built-ins, keeping their generated flag).
 * They are appended even if not in map.basemaps (setup writes the built-in ids as a list, so with the list alone a generated one
 * would never show). Items listed as { id, hidden: true } are not appended.
 */
export const ResolveMapSettings = (config: AppConfig | null | undefined, generated: Awaited<ReturnType<typeof GeneratedBasemapDefinitions>> = []): MapSettings => {
    const map = config?.map
    const regions = ActiveRegions(config)
    const marks = new Map(generated.map(g => [g.id, g.generated]))
    const generatedDefs = generated.map(g => _.omit(g, ["generated"]) as BasemapDefinition)
    const listed = resolveBasemaps(map, [...BuiltinBasemaps(regions), ...generatedDefs])
    const hidden = HiddenBasemapIds(Array.isArray(map?.basemaps) ? map.basemaps : undefined)
    const basemaps = [...listed, ...generatedDefs.filter(g => !listed.some(b => b.id === g.id) && !hidden.includes(g.id)).map(g => resolveTone(g, map?.colors))]
        .map(b => marks.has(b.id) ? { ...b, generated: marks.get(b.id) } : b)
    const has = (id: string | undefined) => !!id && basemaps.some(b => b.id === id)
    // When omitted, light also uses the dark map (no switching with the theme; same as resolvePurposeDefaults)
    const dark = has(map?.default_dark_basemap) ? map!.default_dark_basemap! : basemaps.find(b => b.tone === "dark")?.id ?? basemaps[0]?.id ?? null
    const light = has(map?.default_basemap) ? map!.default_basemap! : dark
    // Fonts installed at runtime (the catalog on the volume) are appended even if not in map.fonts (like generated basemaps)
    const listedFonts = resolveDefinitions<FontDefinition>(map?.fonts, BuiltinFonts(regions), "font")
    const fonts = [...listedFonts, ...InstalledFonts().filter(f => !listedFonts.some(l => l.id === f.id))]
    const font = fonts.some(f => f.id === map?.default_font) ? map!.default_font! : null
    return {
        tile_server_endpoint: config?.tile_server_endpoint || "/tiles",
        basemaps,
        default_basemap: light,
        default_dark_basemap: dark,
        purpose_defaults: resolvePurposeDefaults(map, basemaps),
        glyphs: map?.glyphs || DEFAULT_GLYPHS,
        fonts,
        default_font: font,
        default_view: resolveDefaultView(map?.default_view, regions),
    }
}

const fontError = (reason: string, message: string, statusCode = 400) => ({ ...ResponseApiError({ position: "FONTS", reason, message }), statusCode })

const SystemService = () => {


    const get_env: ServiceFunc = (params: RequestParams, event: RequestEvent) => {
        const envs = _.pickBy(process.env, (_v, k) => k.startsWith("CLIENT_"))
        return ResponseJson(envs)
    }

    /** GET /system/privileges - summary of the effective role's (pg_role ?? kazamap_app) database privileges */
    const get_privileges: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) => {
            // If pg_role does not exist in PG, has_*_privilege fails with "role does not exist" (when pg_role is missing, the router lets only admins through to /system)
            if (event.userInfo?.user?.pgRoleMissing) {
                return { ...ResponseApiError({ position: "PG_ROLE_GATEWAY", reason: "pg_role_missing" }), statusCode: 403 }
            }
            const user = event.userInfo?.user
            // A regular user without a current role is not shown the schemas the connection role can create in (they can create nothing)
            const row = HidesUserTables(user) ? null : await FetchPrivileges(user?.pgRole ?? null)

            const result: GetPrivilegesResult = {
                is_superuser: row?.is_superuser ?? false,
                can_create_database: row?.can_create_database ?? false,
                can_create_schema: row?.can_create_schema ?? false,
                creatable_schemas: row?.creatable_schemas ?? [],
                // SECURITY (role names): users without pg_role (except admins) are not shown the connection role's name (same as GET /tables/:uid)
                effective_role: user?.pgRole || ["system", "admin"].includes(user?.role ?? "") ? row?.effective_role ?? "" : "",
                // Whether the create-table button is enabled
                can_create_table: !!row && (row.is_superuser || (row.creatable_schemas?.length ?? 0) > 0),
            }
            return ResponseJson(result)
        },
        { role: "user" },
    ]

    /** GET /system/map - map settings (basemap and font lists and defaults, where to get tiles and glyphs) */
    const get_map: ServiceDef = [
        async () => ResponseJson(ResolveMapSettings(GetConfig<AppConfig>("app") || null, await GeneratedBasemapDefinitions())),
        { role: "user" },
    ]

    /**
     * GET /system/basemaps/:id/style.json?locale= - style of a blank basemap generated from masters. 404 until it is finished.
     * Readable without signing in (only open data, and the PMTiles need no auth either; used by public maps, rasters and external tools).
     * In strict mode with map.basemap_style_guest false in app.yaml, sign-in is required.
     */
    const get_basemaps: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [id, file, ...rest] = params.path ?? []
            const notFound = { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: "not_found" }), statusCode: 404 }
            if (!id || file !== "style.json" || rest.length) { return notFound }
            const guest = (event.userInfo?.user?.role ?? "guest") === "guest"
            if (guest && GetSqlMode() === "strict" && (GetConfig<AppConfig>("app") || null)?.map?.basemap_style_guest === false) {
                return { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: "login_required" }), statusCode: 401 }
            }
            const locale = typeof params.queryString?.locale === "string" ? params.queryString.locale : null
            const style = await GeneratedBasemapStyle(id, locale)
            // In the form MapLibre reads directly (not wrapped in rows)
            return style ? { statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(style) } : notFound
        },
        { allowGuest: true, enableSubPath: true },
    ]

    /**
     * GET /system/generated_basemaps - blank basemaps generated from masters: list, state and estimates before building. Admins only.
     * GET /system/generated_basemaps/detail_files - source boundary files to be provided for closed networks (name and source per scenario)
     * GET /system/generated_basemaps/:id/package - description of the served version, to hand it over to another kazamap together with its PMTiles
     */
    const get_generated_basemaps: ServiceDef = [
        async (params: RequestParams) => {
            const [sub, ...rest] = params.path ?? []
            if (!sub) { return ResponseJson({ basemaps: await GeneratedBasemapStates() } satisfies GetGeneratedBasemapsResult) }
            if (rest.length === 1 && rest[0] === "package") {
                try {
                    return ResponseJson(await GeneratedBasemapPackage(sub))
                } catch (e) {
                    return generatedBasemapError(e)
                }
            }
            if (sub !== "detail_files" || rest.length) { return { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: "not_found" }), statusCode: 404 } }
            try {
                return ResponseJson({
                    scenarios: await RegionMasterDetailFiles(),
                    memory: { bytes: await ApiMemoryBytes(), recommended_bytes: WHOLE_FILE_RECOMMENDED_MEMORY_BYTES },
                } satisfies GetRegionMasterDetailFilesResult)
            } catch (e) {
                if (e instanceof RegionMasterDetailError) { return { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: e.reason }), statusCode: 409 } }
                throw e
            }
        },
        { role: "admin", enableSubPath: true },
    ]

    /**
     * Contents of the jobs box in the header: jobs in progress, and finished ones (succeeded or failed) the admin has not cleared yet
     * (finished after the clear time, or after the user was created when never cleared). Only in-progress jobs without userUid.
     */
    const systemJobs = async (userUid: string | undefined): Promise<SystemJob[]> => {
        const [building, places, basemapsDone, placesDone, clears] = await Promise.all([
            GeneratedBasemapProgresses(),
            GeocodePlaceBuildState().catch(() => null),
            userUid ? GeneratedBasemapFinished() : Promise.resolve([] as Awaited<ReturnType<typeof GeneratedBasemapFinished>>),
            userUid ? GeocodePlaceLastFinished().catch(() => null) : null,
            userUid ? SystemJobClears(userUid) : null,
        ])
        const unseen = (key: string, finishedAt: string) => !!clears && Date.parse(finishedAt) > clears.since(key)
        return [
            ...building.map(p => ({ kind: "generated_basemap" as const, key: `generated_basemap:${p.id}`, ...p, finished_at: null })),
            ...places && places.status !== "error"
                ? [{ kind: "geocode_places" as const, key: "geocode_places", status: places.status, progress: places.progress, error: null, started_at: places.started_at, updated_at: places.updated_at, finished_at: null }]
                : [],
            ...basemapsDone.filter(f => unseen(`generated_basemap:${f.id}`, f.finished_at)).map(f => ({
                kind: "generated_basemap" as const, key: `generated_basemap:${f.id}`, id: f.id, label: f.label, status: f.status, stage: null, progress: null,
                error: f.error, started_at: null, updated_at: null, finished_at: f.finished_at,
            })),
            ...placesDone && unseen("geocode_places", placesDone.finished_at)
                ? [{ kind: "geocode_places" as const, key: "geocode_places", status: placesDone.status, progress: null, error: placesDone.error, started_at: null, updated_at: null, finished_at: placesDone.finished_at }]
                : [],
        ]
    }

    /** GET /system/jobs - the jobs box in the header: in-progress jobs and finished ones not cleared yet. Admins only */
    const get_jobs: ServiceDef = [
        async (_params: RequestParams, event: RequestEvent) => ResponseJson({ jobs: await systemJobs(event.userInfo?.user?.uid) } satisfies GetSystemJobsResult),
        { role: "admin" },
    ]

    /** POST /system/jobs - clears finished jobs (body { clear: key[] }; only finished jobs currently shown are recorded). Returns the same as GET. Admins only */
    const post_jobs: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const uid = event.userInfo?.user?.uid
            const clear = (params.data as Partial<PostSystemJobsBody> | undefined)?.clear
            if (!Array.isArray(clear) || !clear.every(k => typeof k === "string")) { return { ...ResponseApiError({ position: "SYSTEM_JOBS", reason: "invalid_clear" }), statusCode: 400 } }
            if (uid) {
                const finished = new Set((await systemJobs(uid)).filter(j => j.finished_at).map(j => j.key))
                await ClearSystemJobs(uid, [...new Set(clear)].filter(k => finished.has(k)))
            }
            return ResponseJson({ jobs: await systemJobs(uid) } satisfies GetSystemJobsResult)
        },
        { role: "admin" },
    ]

    /**
     * GET /system/geocode_places - town blocks and block numbers built for the search box: state and estimates per declared source,
     * and builds in progress. Admins only.
     * GET /system/geocode_places/files - files to be provided for closed networks (name and source per scenario)
     */
    const get_geocode_places: ServiceDef = [
        async (params: RequestParams) => {
            const [sub, ...rest] = params.path ?? []
            if (!sub) { return ResponseJson(await GeocodePlaceStates() satisfies GetGeocodePlacesResult) }
            if (sub !== "files" || rest.length) { return { ...ResponseApiError({ position: "GEOCODE_PLACES", reason: "not_found" }), statusCode: 404 } }
            try {
                return ResponseJson({ scenarios: await GeocodePlaceFiles() })
            } catch (e) {
                if (e instanceof RegionMasterDetailError) { return { ...ResponseApiError({ position: "GEOCODE_PLACES", reason: e.reason }), statusCode: 409 } }
                throw e
            }
        },
        { role: "admin", enableSubPath: true },
    ]

    /**
     * POST /system/geocode_places/build - build or rebuild (body GeocodePlaceBuildRequest; force also re-fetches built sources;
     * uploads are files placed via tus for closed networks). Queues a job and returns 202. 409 while building, 503 without Redis,
     * 404 without declarations. Admins only, not with API keys (heavy work must not be driven by a key).
     */
    const post_geocode_places: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [action, ...rest] = params.path ?? []
            if (action !== "build" || rest.length) { return { ...ResponseApiError({ position: "GEOCODE_PLACES", reason: "not_found" }), statusCode: 404 } }
            const body = (params.data ?? {}) as { [K in keyof GeocodePlaceBuildRequest]?: unknown }
            if (body.uploads !== undefined && !_.isPlainObject(body.uploads)) { return { ...ResponseApiError({ position: "GEOCODE_PLACES", reason: "invalid_uploads" }), statusCode: 400 } }
            try {
                await StartGeocodePlaceBuild({
                    force: body.force === true,
                    ...body.uploads ? { uploads: body.uploads as Record<string, string[]>, userUid: event.userInfo?.user?.uid ?? null } : {},
                })
            } catch (e) {
                if (e instanceof GeocodePlaceError) { return { ...ResponseApiError({ position: "GEOCODE_PLACES", reason: e.reason }), statusCode: e.statusCode } }
                throw e
            }
            return { ...ResponseJson({}), statusCode: 202 }
        },
        { role: "admin", denyApiKey: true, enableSubPath: true },
    ]

    /**
     * POST /system/generated_basemaps/:id/build - build or rebuild (body GeneratedBasemapBuildRequest; force also re-fetches source
     * boundaries; uploads are files placed via tus for closed networks). Queues a job and returns 202. 409 while building, 503
     * without tile-server or Redis. Admins only, not with API keys (heavy work must not be driven by a key).
     * POST /system/generated_basemaps/:id/import - puts a ready-made one in place instead (body GeneratedBasemapImportRequest). Same answers, plus 403 when
     * downloads are turned off (import.scenario_fetch) and 422 invalid_package (with a message) when the handed-over files cannot be used.
     */
    const post_generated_basemaps: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [id, action, ...rest] = params.path ?? []
            if (!id || !["build", "import"].includes(action) || rest.length) { return { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: "not_found" }), statusCode: 404 } }
            const userUid = event.userInfo?.user?.uid ?? null
            if (action === "import") {
                const request = ParseGeneratedBasemapImport(params.data)
                if (!request) { return { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: "invalid_request" }), statusCode: 400 } }
                try {
                    await StartGeneratedBasemapImport(id, request, userUid)
                } catch (e) {
                    return generatedBasemapError(e)
                }
                return { ...ResponseJson({ id }), statusCode: 202 }
            }
            const body = (params.data ?? {}) as { [K in keyof GeneratedBasemapBuildRequest]?: unknown }
            if (body.uploads !== undefined && !_.isPlainObject(body.uploads)) { return { ...ResponseApiError({ position: "GENERATED_BASEMAP", reason: "invalid_uploads" }), statusCode: 400 } }
            try {
                await StartGeneratedBasemapBuild(id, {
                    force: body.force === true,
                    ...body.uploads ? { uploads: body.uploads as Record<string, string[]>, userUid } : {},
                })
            } catch (e) {
                return generatedBasemapError(e)
            }
            return { ...ResponseJson({ id }), statusCode: 202 }
        },
        { role: "admin", denyApiKey: true, enableSubPath: true },
    ]

    /**
     * GET /system/raster - whether tile-server can render rasters (image tiles; i.e. RENDER_URL is set). If not, the web UI hides the
     * format choice, the image tile URL and the map's seed / PMTiles. enabled: false when tile-server cannot be reached
     */
    const get_raster: ServiceDef = [
        async () => ResponseJson({ enabled: await TileRasterEnabled() }),
        { role: "user" },
    ]

    /**
     * GET /system/defaults - system defaults (also read by screens before sign-in). locale is default_locale in app.yaml (null when unset),
     * the initial language when the user has not chosen one. public_url is the web UI URL (public_url -> the origin of the API_BASE_URL
     * environment variable, else null); copying a public link compares it with the current origin.
     * SECURITY (guest access): open to guests, so never put secrets here.
     */
    const get_defaults: ServiceDef = [
        async () => ResponseJson({ locale: (GetConfig<AppConfig>("app") || null)?.default_locale ?? null, public_url: AppOrigin() ?? null }),
        { allowGuest: true, disableCheckRole: true },
    ]

    /** GET /system/plugins - ids and versions of region packs in the build, active regions and disabled packs (the web UI warns when they differ from its own) */
    const get_plugins: ServiceDef = [
        async () => ResponseJson({
            packs: PackInfos(),
            failures: PackFailures(),
            regions: ActiveRegions(GetConfig<AppConfig>("app") || null),
        }),
        { role: "user" },
    ]

    /**
     * GET /system/notify - notification settings (only what is configured; credentials are not returned) /
     * POST /system/notify - sends a test notification (to every destination in notify in app.yaml, regardless of notify.events).
     * With body { target: "mail" }, tests the mail transport (mail in app.yaml) and sends only to the requesting admin's own address.
     * Both are admin only (administrators write destinations and credentials in app.yaml) and not with API keys (denyApiKey).
     */
    const get_notify: ServiceDef = [
        async () => ResponseJson({ ...NotifyInfo(), mail: !!CurrentMail() }),
        { role: "admin", denyApiKey: true },
    ]
    const post_notify: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const user = event.userInfo?.user
            if ((params.data as { target?: string } | undefined)?.target === "mail") {
                return ResponseJson([await sendTestMail(user?.email, user?.uid)])
            }
            const t = NotifyTextsFor(NotifyLocale())
            const results = await Notify({
                event: "import_schedule_failed",
                title: t.test_title,
                text: FillText(t.test_text, { uid: user?.uid ?? "-" }),
                data: { test: true },
                ownerEmails: [],
            }, true)
            return ResponseJson(results)
        },
        { role: "admin", denyApiKey: true },
    ]

    /** SECURITY (mail relay): test mail to oneself. The recipient is only the sender's email in users; the body cannot choose a recipient */
    const sendTestMail = async (to: string | undefined, uid: string | undefined) => {
        const mail = CurrentMail()
        if (!mail) { return { channel: "email" as const, ok: false, message: "mail_not_configured" } }
        if (!to) { return { channel: "email" as const, ok: false, message: "no_email" } }
        const t = MailTextsFor(mail.defaultLocale)
        try {
            await SendMail({ to: [to], subject: t.test_subject, text: FillText(t.test_body, { uid: uid ?? "-" }) })
            return { channel: "email" as const, ok: true }
        } catch (e) {
            // SendMail has already redacted credentials in message
            const message = (e as Error)?.message ?? String(e)
            // SES sandbox with an unverified recipient or sender (the screen shows what to do)
            const identities = SesUnverifiedIdentities(message)
            if (identities) { return { channel: "email" as const, ok: false, message: "ses_not_verified", identities } }
            return { channel: "email" as const, ok: false, message }
        }
    }

    /**
     * GET /system/config_secrets - state of config secrets (locations and key ids of plaintext, previous-key and unreadable ciphertexts;
     * values are never returned) /
     * POST /system/config_secrets/encrypt - "encrypt now" (rewrites plaintext and previous-key ciphertexts with the current key; 409 when
     * encryption is not configured) /
     * POST /system/config_secrets/enable - "Turn on encryption" in simple mode (writes encrypt_secrets: true to db.yaml and rewrites;
     * also tells tile-server) /
     * POST /system/config_secrets/rekey - "rotate the key" (with a key file: rewrites with a new key and deletes previous keys no longer used).
     * SECURITY (secrets, API keys): admin only and not with API keys, so a leaked admin key cannot create keys or rewrite config files.
     */
    const get_config_secrets: ServiceDef = [
        async () => ResponseJson(ConfigSecretsResult()),
        { role: "admin", denyApiKey: true },
    ]
    const post_config_secrets: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            if (params.path?.length !== 1 || !["encrypt", "enable", "rekey"].includes(params.path[0])) { return { ...ResponseApiError({ position: "CONFIG_SECRETS", reason: "not_found" }), statusCode: 404 } }
            const uid = event.userInfo?.user?.uid ?? null
            const outcome = params.path[0] === "enable" ? await EnableConfigSecrets(uid)
                : params.path[0] === "rekey" ? RotateConfigKey(uid)
                : EncryptConfigSecrets(uid)
            if (!outcome.ok) { return { ...ResponseApiError({ position: "CONFIG_SECRETS", reason: outcome.reason }), statusCode: 409 } }
            return ResponseJson(outcome.result)
        },
        { role: "admin", denyApiKey: true, enableSubPath: true },
    ]

    /**
     * GET /system/local_admin - state of the server admin account (local-admin) for the system settings section.
     * Only whether two-factor authentication is on, remaining recovery codes and when the password was last changed.
     * Admin only, not with API keys.
     */
    const get_local_admin: ServiceDef = [
        async () => ResponseJson({ accounts: await LocalAdminAccounts() } satisfies GetLocalAdminResult),
        { role: "admin", denyApiKey: true },
    ]

    /**
     * GET /system/status - latest health check result (the same contents as `/healthz?detail=1`, in rows). Admin only (sign-in or an
     * admin API key). Monitoring tools read `/healthz?detail=1` with the monitoring token (status.token in app.yaml) instead of an
     * API key. Read only.
     */
    const get_status: ServiceDef = [
        async () => ResponseJson(LatestStatusOrEmpty()),
        { role: "admin" },
    ]

    /**
     * Server admin queue and redis endpoints. Used with an admin API key (--api-url, --api-key) when the CLI's `kazamap queue` and
     * `kazamap redis` cannot reach Redis directly (the CLI runs outside the API). The logic is manager/server_admin.ts, the same the CLI
     * calls directly.
     * Admin only, and API keys are accepted (unlike denyApiKey on the other system endpoints). In strict mode, modifying POSTs need a
     * key allowed to write (ApiKeyWriteDenied in the router).
     * dry_run: true in the body only returns counts and changes nothing (the CLI shows them before asking yes). Changes are logged to
     * [SYSTEM_AUDIT] with who, which key and how many.
     *
     *   GET  /system/queues                    counts per queue (same as status; queues: null when Redis cannot be reached)
     *   GET  /system/queues/:name?state=&limit= queue contents (job id, kind, state, times, failure reason; data is not returned)
     *   POST /system/queues/:name/clean        body { kind: failed|completed|waiting|all|active, dry_run? } (running jobs only with active)
     *   POST /system/queues/:name/retry        body { job_id?, dry_run? } (re-runs failed jobs)
     *   GET  /system/redis                     reachability, version, memory used, key counts per prefix (values are not returned)
     *   POST /system/redis/flush_sessions      body { dry_run? } (deletes all sessions = signs everyone out; other keys are untouched)
     *
     * SECURITY (authentication): destructive POSTs return 403 (mcp_token_not_allowed) for MCP OAuth tokens (meant for AI clients).
     * Only admin API keys and sign-in. When changing: keep mcpDenied on every destructive endpoint here.
     */
    const serverAdminError = (e: unknown) => {
        if (e instanceof ServerAdminError) { return { ...ResponseApiError({ position: "SYSTEM_ADMIN", reason: e.reason, message: e.message }), statusCode: e.statusCode } }
        throw e
    }
    const notFound = () => ({ ...ResponseApiError({ position: "SYSTEM_ADMIN", reason: "not_found" }), statusCode: 404 })
    const mcpDenied = (event: RequestEvent) => event.userInfo?.user?.mcpGrantUid
        ? { ...ResponseApiError({ position: "SYSTEM_ADMIN", reason: "mcp_token_not_allowed" }), statusCode: 403 }
        : null
    const bodyOf = (params: RequestParams) => (_.isPlainObject(params.data) ? params.data : {}) as Record<string, unknown>

    const get_queues: ServiceDef = [
        async (params: RequestParams) => {
            const [name, ...rest] = params.path ?? []
            if (rest.length) { return notFound() }
            try {
                if (!name) { return ResponseJson({ queues: await QueueCounts() }) }
                const q = params.queryString ?? {}
                const limit = q.limit === undefined ? undefined : _.toNumber(q.limit) ?? NaN
                return ResponseJson(await ListQueueJobs(name, { state: typeof q.state === "string" ? q.state : undefined, limit }))
            } catch (e) {
                return serverAdminError(e)
            }
        },
        { role: "admin", enableSubPath: true },
    ]

    const post_queues: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const [name, action, ...rest] = params.path ?? []
            if (!name || !["clean", "retry"].includes(action) || rest.length) { return notFound() }
            const denied = mcpDenied(event)
            if (denied) { return denied }
            const body = bodyOf(params)
            const dryRun = body.dry_run === true
            try {
                if (action === "clean") {
                    const r = await CleanQueue(name, String(body.kind ?? ""), dryRun)
                    if (!dryRun) { AuditLog("SYSTEM", "queue_clean", AuditActorOf(event), { queue: name, clean: r.kind, matched: r.matched, removed: r.removed, failed: r.failed.length, cancel_sent: r.cancel_sent }) }
                    return ResponseJson(r)
                }
                const jobId = body.job_id === undefined || body.job_id === null ? null : String(body.job_id)
                const r = await RetryQueue(name, jobId, dryRun)
                if (!dryRun) { AuditLog("SYSTEM", "queue_retry", AuditActorOf(event), { queue: name, job_id: jobId, matched: r.matched, retried: r.retried, failed: r.failed.length }) }
                return ResponseJson(r)
            } catch (e) {
                return serverAdminError(e)
            }
        },
        { role: "admin", enableSubPath: true },
    ]

    const get_redis: ServiceDef = [
        async (params: RequestParams) => {
            if (params.path?.length) { return notFound() }
            try {
                return ResponseJson(await RedisInfo())
            } catch (e) {
                return serverAdminError(e)
            }
        },
        { role: "admin", enableSubPath: true },
    ]

    const post_redis: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            if (params.path?.length !== 1 || params.path[0] !== "flush_sessions") { return notFound() }
            const denied = mcpDenied(event)
            if (denied) { return denied }
            const dryRun = bodyOf(params).dry_run === true
            try {
                const r = await FlushSessions(dryRun)
                if (!dryRun) { AuditLog("SYSTEM", "redis_flush_sessions", AuditActorOf(event), { sessions: r.sessions, removed_keys: r.removed_keys }) }
                return ResponseJson(r)
            } catch (e) {
                return serverAdminError(e)
            }
        },
        { role: "admin", enableSubPath: true },
    ]

    /**
     * GET /system/fonts - list of fonts (in the image plus added ones; the Fonts section of system settings). Admin only, not with API keys
     */
    const get_fonts: ServiceDef = [
        async () => ResponseJson({ fonts: ListFonts(), added_available: FontStoreAvailable() } satisfies GetFontsResult),
        { role: "admin", denyApiKey: true },
    ]

    /**
     * POST /system/fonts?label= - validates and installs a font zip (the body; Content-Type application/zip or application/octet-stream;
     * manager/fonts.ts). Zips without a known definition are accepted after the structure check alone. Returns the catalog entry.
     * Failures are 400 (reason in FONT_INSTALL_ERRORS), 413 when too large, 409 without a store. Admin only, not with API keys.
     * SECURITY (archive extraction): the extraction checks are in InstallFontPack in manager/fonts.ts.
     */
    const post_fonts: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const type = String(event.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase()
            if (!FONT_ZIP_CONTENT_TYPES.includes(type)) {
                return fontError("invalid_zip", "send the zip as the request body (Content-Type: application/zip)", 415)
            }
            const length = Number(event.headers["content-length"])
            if (Number.isFinite(length) && length > FONT_PACK_LIMITS.zipBytes) { return fontError("too_large", `max ${FONT_PACK_LIMITS.zipBytes} bytes`, 413) }
            if (!FontStoreAvailable()) { return fontError("store_unavailable", "the font store (FONT_STORE_DIR) is not available", 409) }
            const label = typeof params.queryString?.label === "string" ? params.queryString.label.slice(0, 200) : null
            const upload = await FontStoreTempPath("upload")
            try {
                if (!await ReceiveFontZip(event, upload)) { return fontError("too_large", `max ${FONT_PACK_LIMITS.zipBytes} bytes`, 413) }
                const manifest = await InstallFontPack(upload, { label, uid: event.userInfo?.user?.uid ?? null })
                console.info("[FONTS]", "installed", manifest.id, manifest.fonts.join(", "), `by ${manifest.installed_by ?? "-"}`)
                return ResponseJson(manifest)
            } catch (e) {
                if (e instanceof FontInstallFailure) { return fontError(e.reason, e.message, e.reason === "store_unavailable" ? 409 : e.reason === "too_large" ? 413 : 400) }
                throw e
            } finally {
                await rm(upload, { force: true }).catch(() => undefined)
            }
        },
        { role: "admin", denyApiKey: true },
    ]

    /** DELETE /system/fonts/:id - removes an added font (404 for fonts in the image and unknown ids). Admin only, not with API keys */
    const delete_fonts: ServiceDef = [
        async (params: RequestParams) => {
            const id = params.path?.length === 1 ? params.path[0] : ""
            if (!await RemoveInstalledFont(id)) { return fontError("not_found", `no added font "${id}"`, 404) }
            console.info("[FONTS]", "removed", id)
            return ResponseJson({ id })
        },
        { role: "admin", denyApiKey: true, enableSubPath: true },
    ]

    return {
        get_map,
        get_basemaps,
        get_generated_basemaps,
        post_generated_basemaps,
        get_geocode_places,
        post_geocode_places,
        get_jobs,
        post_jobs,
        get_raster,
        get_defaults,
        get_plugins,
        get_env,
        get_privileges,
        get_notify,
        post_notify,
        get_config_secrets,
        post_config_secrets,
        get_local_admin,
        get_status,
        get_queues,
        post_queues,
        get_redis,
        post_redis,
        get_fonts,
        post_fonts,
        delete_fonts,
    }
}

export default SystemService
