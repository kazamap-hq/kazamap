import _ from "ansuko"
import pg from "pg"
import { Client, First, Query, RollbackAndRelease, Rows, pgClient } from "kazamap-shared/helpers/db"
import { type LonLatBoxes, ParseLonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { CodeJoinKind, CodeKeyRequired, NormalizeCodeJoinKey } from "kazamap-shared/ingest/code_join"
import { LocateReference } from "kazamap-shared/ingest/srid"
import { CodeKeys, MasterEntries, MasterOf, ScenarioOf, References } from "kazamap-shared/plugin/registry"
import type { ScenarioScopes } from "kazamap-shared/ingest/scenarios"
import { type CodeKeyMasterDef, type GeocoderDef, type MasterDef, MasterListLevels, type MasterNameJoin, type ScenarioDef } from "kazamap-shared/plugin/types"
import type { ScenarioScopeValue } from "kazamap-shared/types/scenarios"
import { ImportCodeJoinMaster, ImportLocatedMunicipality, ImportReferenceInfo } from "kazamap-shared/types/import"
import { GuardTransaction } from "@src/manager/db_guard"
import { PostgisSchema } from "@src/manager/pg_type"
import { EnsureRegionMasters, LoadedMasterVersion, LocateInMaster, MasterKeyStates, MasterToday, type MasterKeyState } from "@src/manager/region_masters"
import { RequireStrictRole, UserRoleClient, UsesRoleLogin } from "@src/manager/role_conn"
import { FetchReferenceRelation, MasterMatchedKeys, PrepareCodeJoinMaster, type PreparedMaster, ReferenceError, ReferenceFilterSql, ReferenceKindRequired, ResolveBoundary, ResolveReference } from "./code_join"
import { GeocodeSample, GeocodeSamples, PrepareGeocodeMasters } from "./geocode"
import { GetImportConfig } from "./store"

// Reference data used from the web UI: import target candidates (GET /imports/targets), join estimates (POST /imports/match),
// SRID scoring (POST /imports/locate: the municipality each transformed point falls in), address samples (POST /imports/geocode)
// and lists of scope values (GET /scenarios/:id/scopes/:scope).
//
// SECURITY (authorization, identifiers): only tables from import.reference in app.yaml matched against pg_catalog are read
// (ResolveReference in code_join.ts). READ ONLY transaction -> GuardTransaction("rows") -> SET LOCAL ROLE to the effective role
// -> SELECT -> ROLLBACK (PG decides privileges). All values (codes, coordinates) are bind parameters; identifiers use escapeIdentifier.
// When changing: keep reads of user-side reference data under the effective role, and keep values out of the SQL text.

const q = pg.escapeIdentifier

/** Maximum values / points accepted per request */
export const REFERENCE_MATCH_MAX = 5000
export const REFERENCE_LOCATE_MAX = 2000
/** Maximum addresses for POST /imports/geocode */
export const REFERENCE_GEOCODE_MAX = 1000

const TABLE_INFO_SQL = `
SELECT uid, properties::jsonb -> 'source' ->> 'version' AS version
FROM $T{tables_info_live}
WHERE table_schema = $1 AND table_name = $2
ORDER BY updated_at DESC LIMIT 1`

/** State of the reference data tables (GET /imports/targets) */
export const ReferenceInfos = async (pgRole: string | null): Promise<Record<string, ImportReferenceInfo>> => {
    const config = GetImportConfig().reference
    const entries = await Promise.all(References().map(r => r.id).map(async kind => {
        const { schema, table } = config[kind]
        const [rel, info] = await Promise.all([
            FetchReferenceRelation(kind, pgRole),
            First<{ uid: string, version: string | null }>(TABLE_INFO_SQL, [schema, table]),
        ])
        // Without the table, the region master usable instead (omitted when it could not be copied)
        const master = rel ? null : await boundaryMaster(kind).catch(() => null)
        return [kind, {
            schema, table, exists: !!rel, table_uid: info?.uid ?? null, version: info?.version ?? null, readable: rel?.readable ?? false,
            ...(master ? { master: master.def.master } : {}),
        }] as const
    }))
    return Object.fromEntries(entries) as Record<string, ImportReferenceInfo>
}

/**
 * Reads as the effective role (READ ONLY, always ROLLBACK). In strict mode with a pg_role, reads over that role's login connection
 * (switching to pg_role inside it), so code in a reference VIEW or RLS policy can only get back to the login role, not to kazamap's.
 * RoleNotConfiguredError when the connection settings are missing
 */
const readAsRole = async <T>(pgRole: string | null, userUid: string | null, fn: (client: pgClient) => Promise<T>): Promise<T> => {
        // In strict mode, nothing is read without a role (role_required of RoleNotConfiguredError)
    RequireStrictRole(pgRole)
    const roleLogin = UsesRoleLogin(pgRole)
    const client = roleLogin ? await UserRoleClient(pgRole) : await Client(true)
    try {
        await Query({ text: "SET TRANSACTION READ ONLY" }, client)
        await GuardTransaction(client, "rows", userUid ?? undefined)
        if (pgRole && !roleLogin) { await Rows("SELECT pg_catalog.set_config('role', $1, true)", [pgRole], client) }
        return await fn(client)
    } finally {
        await RollbackAndRelease(client)
    }
}

export interface ReferenceMatch {
    /** Number of values (excluding empty ones) */
    values: number
    /** Number of values that could not become a key */
    invalid: number
    /** Number of values with a boundary */
    matched: number
    /**
     * Keys without a boundary (top 20 by count). When the code key has a region master, the state in the master:
     * unknown = not in the master, abolished = abolished (valid_to is the date), no_shape = current but without a geometry (cannot replace a boundary)
     */
    unmatched_keys: ReferenceMatchKey[]
    /** Codes that joined but are abolished in the master (top 20 by count; old geometries were in the boundary data or the master) */
    abolished_keys?: ReferenceMatchKey[]
    /** Joined with the region master's simplified geometries because there is no boundary reference data */
    master?: ImportCodeJoinMaster
}

export interface ReferenceMatchKey {
    key: string
    count: number
    /**
     * State in the master. unknown: not in the master. abolished: abolished (valid_to). no_shape: valid today but without a geometry.
     * reference_missing: joined with boundary reference data, and the master has a geometry valid today (the reference data lacks the area's row)
     */
    status?: "unknown" | "abolished" | "no_shape" | "reference_missing"
    valid_to?: string
    /** Name in the master (locale -> name; that level only) */
    name?: Record<string, string>
}

/**
 * State of keys in the master. Only when the code key's value is itself the master key (reference.master's codeKey is the key itself).
 * null (no state) for keys going through another key, such as postal codes, and when the master is not copied. The caller checks the copy (start of MatchReferenceCodes)
 */
const readMasterKeyStates = async (kind: CodeJoinKind, keys: string[]): Promise<Map<string, MasterKeyState> | null> => {
    const key = CodeKeyRequired(kind)
    const m = key.reference.master
    if (!m || (m.codeKey ?? key.id) !== key.id || keys.length === 0) { return null }
    if (!await LoadedMasterVersion(m.master)) { return null }
    return MasterKeyStates(m, key.id, keys)
}

/** Whether the code key has a master usable instead of boundaries (not for prefix keys; same as PrepareCodeJoinMaster) */
const hasBoundaryMaster = (kind: CodeJoinKind): boolean => {
    const { reference } = CodeKeyRequired(kind)
    return !!reference.master && !reference.prefix
}

/** Keys of the master used instead of boundaries (no geometries). Borrows one API connection. The caller checks the copy (start of MatchReferenceCodes) */
const readMasterKeys = async (kind: CodeJoinKind): Promise<PreparedMaster | null> => {
    const client = await Client(true)
    try {
        return await PrepareCodeJoinMaster(kind, null, client, false)
    } finally {
        await RollbackAndRelease(client)
    }
}

/**
 * Join estimate (POST /imports/match: how many of the web UI's sample values join a boundary).
 * Builds no boundaries; only checks whether a row exists under the same conditions as the join (CodeJoinGeometrySql in code_join.ts)
 */
export const MatchReferenceCodes = async (kind: CodeJoinKind, values: string[], pgRole: string | null, userUid: string | null): Promise<ReferenceMatch> => {
    const filled = values.filter(v => _.isString(v) && v.trim() !== "")
    const keys = filled.map(v => NormalizeCodeJoinKey(kind, v))
    const distinct = _.uniq(keys.filter((k): k is string => k !== null))
    let master: ImportCodeJoinMaster | undefined
    // For keys with a region master, copy it first when missing or outdated (once per request)
    const withMaster = distinct.length > 0 && hasBoundaryMaster(kind)
    if (withMaster) { await EnsureRegionMasters() }
    // Without boundary reference data, join with the region master: keys with a geometry are read on the API connection before the estimate's connection is opened (no geometries)
    const prepared = withMaster ? await readMasterKeys(kind) : null
    const found = distinct.length === 0 ? new Set<string>() : await readAsRole(pgRole, userUid, async client => {
        const refs = await ResolveReference(kind, pgRole, client, prepared)
        if (refs.master) {
            master = refs.master.meta
            return MasterMatchedKeys(client, refs, distinct)
        }
        const m = refs.municipality
        const ref = `${q(m.schema)}.${q(m.table)}`
        const code = (a: string) => `${a}.${q(m.code)}::text`
        // Municipality codes: an exact row, a designated city code (a next row exists within the same PP1) or a prefecture (PP000). The last two
        // only for N03-shaped boundaries with municipality and ward name columns (same as CodeJoinGeometrySql). Hierarchical codes (prefix): rows starting with the key
        const municipalityHit = (k: string) => `(EXISTS (SELECT 1 FROM ${ref} AS r WHERE ${code("r")} = ${k})
            ${m.municipalityName ? `OR (${k} ~ '^[0-9]{2}1[0-9]{2}$' AND EXISTS (SELECT 1 FROM ${ref} AS r WHERE left(${code("r")}, 3) = left(${k}, 3) AND ${code("r")} > ${k}))` : ""}
            ${m.municipalityName ? `OR (${k} ~ '^[0-9]{2}000$' AND EXISTS (SELECT 1 FROM ${ref} AS r WHERE left(${code("r")}, 2) = left(${k}, 2)))` : ""}
            ${refs.prefix ? `OR EXISTS (SELECT 1 FROM ${ref} AS r WHERE length(${code("r")}) > length(${k}) AND left(${code("r")}, length(${k})) = ${k})` : ""})`
        const sql = !refs.postal
            ? `SELECT k.k FROM pg_catalog.unnest($1::text[]) AS k(k) WHERE ${municipalityHit("k.k")}`
            : `SELECT k.k FROM pg_catalog.unnest($1::text[]) AS k(k) WHERE EXISTS (
                SELECT 1 FROM ${q(refs.postal!.schema)}.${q(refs.postal!.table)} AS pc
                JOIN ${ref} AS r ON ${code("r")} = pc.${q(refs.postal!.municipalityCode)}::text
                WHERE pc.${q(refs.postal!.postalCode)}::text = k.k)`
        const rows = await Query<{ k: string }>({ text: sql, values: [distinct], expandSchema: false }, client) as { k: string }[] | null ?? []
        return new Set(rows.map(r => r.k))
    })
    const top = (ks: string[]) => Object.entries(_.countBy(ks)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20)
    const unmatched = top(keys.filter((k): k is string => k !== null && !found.has(k)))
    // Master states are looked up only for keys that are returned (the top unmatched ones and all matched keys)
    const matchedKeys = distinct.filter(k => found.has(k))
    const states = withMaster ? await readMasterKeyStates(kind, [...unmatched.map(([k]) => k), ...matchedKeys]) : null
    const withState = ([key, count]: [string, number]): ReferenceMatchKey => {
        if (!states) { return { key, count } }
        const s = states.get(key)
        if (!s) { return { key, count, status: "unknown" } }
        if (s.valid_to) { return { key, count, status: "abolished", valid_to: s.valid_to, name: s.name } }
        if (!s.shape) { return { key, count, status: "no_shape", name: s.name } }
        // Joined with reference data without a match, but the master has a geometry (the reference data lacks that area). Not set on matched keys
        return { key, count, ...(!master && !found.has(key) ? { status: "reference_missing" as const } : {}), name: s.name }
    }
    const abolished = states ? top(keys.filter((k): k is string => k !== null && found.has(k) && !!states.get(k)?.valid_to)) : []
    return {
        values: filled.length,
        invalid: keys.filter(k => k === null).length,
        matched: keys.filter(k => k !== null && found.has(k)).length,
        unmatched_keys: unmatched.map(withState),
        ...(abolished.length ? { abolished_keys: abolished.map(withState) } : {}),
        ...(master ? { master } : {}),
    }
}

export type LocatedMunicipality = ImportLocatedMunicipality

/**
 * Municipality containing each point (lon / lat, EPSG:4326) for SRID scoring (POST /imports/locate). null when none.
 * Points are transformed to the reference data's SRID for ST_Intersects (so the reference's gist index is used)
 */
export const LocateMunicipalities = async (points: [number, number][], pgRole: string | null, userUid: string | null): Promise<(LocatedMunicipality | null)[]> => {
    if (points.length === 0) { return [] }
    // The scoring area is the region pack's SRID locateReference (N03 of National Land Numerical Information (Kokudo Suchi Joho) for Japan)
    const boundary = LocateReference()
    if (!boundary) { throw new ReferenceError("reference_not_found", "locate") }
    // Without boundary reference data, use the region master's current geometries (read on the API connection)
    if (!await FetchReferenceRelation(boundary, pgRole)) {
        const master = await boundaryMaster(boundary)
        if (master) { return locateInMaster(master, points) }
    }
    return readAsRole(pgRole, userUid, async client => {
        const refs = await ResolveBoundary(boundary, null, pgRole, client)
        const postgis = await PostgisSchema(client)
        if (!postgis) { throw new ReferenceError("reference_invalid", "PostGIS is not installed") }
        const fn = (name: string) => `${q(postgis)}.${name}`
        const m = refs.municipality
        if (!Number.isInteger(m.srid) || m.srid < 0) { throw new ReferenceError("reference_invalid", "invalid srid") }
        const point = `${fn("st_setsrid")}(${fn("st_makepoint")}(p.x, p.y), 4326)`
        const target = m.srid > 0 ? `${fn("st_transform")}(${point}, ${m.srid})` : `${fn("st_setsrid")}(${fn("st_makepoint")}(p.x, p.y), 0)`
        const name = (col: string | null) => col ? `r.${q(col)}::text` : "NULL::text"
        type Row = { i: string, code: string | null, prefecture_name: string | null, municipality_name: string | null, ward_name: string | null }
        const rows = await Query<Row>({
            text: `
                SELECT p.i::text AS i, r.code, r.prefecture_name, r.municipality_name, r.ward_name
                FROM unnest($1::float8[], $2::float8[]) WITH ORDINALITY AS p(x, y, i)
                LEFT JOIN LATERAL (
                    SELECT r.${q(m.code)}::text AS code,
                           ${name(m.municipalityName ? m.prefectureName : null)} AS prefecture_name,
                           ${name(m.municipalityName)} AS municipality_name, ${name(m.wardName)} AS ward_name
                    FROM ${q(m.schema)}.${q(m.table)} AS r
                    WHERE ${fn("st_intersects")}(r.${q(m.geometry)}, ${target})
                    LIMIT 1
                ) AS r ON true
                ORDER BY p.i`,
            values: [points.map(p => p[0]), points.map(p => p[1])],
            expandSchema: false,
        }, client) as Row[] | null ?? []
        return rows.map(r => r.code ? { code: r.code, prefecture_name: r.prefecture_name, municipality_name: r.municipality_name, ward_name: r.ward_name } : null)
    })
}

/** Region master usable instead of boundary reference data (its code key and copied version). Not for prefix keys (same as ResolveBoundary) */
interface BoundaryMaster { def: CodeKeyMasterDef, codeKey: string, locale: string }

/**
 * Master usable instead of the boundary reference data: from a code key that has the boundary as reference.boundary and has a master
 * (whose value is itself the master key). null when the master is not copied. locale is the recommended locale of the master pack's
 * region (to compare addresses and names; the first locale of the names when none)
 */
const boundaryMaster = async (boundary: string): Promise<BoundaryMaster | null> => {
    const key = CodeKeys().find(k => k.reference.boundary === boundary && k.reference.master && !k.reference.prefix
        && (k.reference.master.codeKey ?? k.id) === k.id)
    const def = key?.reference.master
    if (!key || !def) { return null }
    await EnsureRegionMasters()
    if (!await LoadedMasterVersion(def.master)) { return null }
    return { def, codeKey: key.id, locale: masterLocale(def.master) ?? "" }
}

/** Looks up points' areas in the master (names are given prefecture / municipality / ward roles by the position of the master's levels) */
const locateInMaster = async ({ def, codeKey, locale }: BoundaryMaster, points: [number, number][]): Promise<(LocatedMunicipality | null)[]> => {
    const client = await Client(true)
    try {
        const located = await LocateInMaster(def, codeKey, points, locale, client)
        return located.map(l => l && { code: l.k, prefecture_name: l.names[0] ?? null, municipality_name: l.names[1] ?? null, ward_name: l.names[2] ?? null })
    } finally {
        await RollbackAndRelease(client)
    }
}

/**
 * Looks up address samples (POST /imports/geocode; for the web UI's check and map). Per value, in order: level, matched address and point (4326).
 * Reference data (the geocoder's; ABR for Japan) is read as the effective role (READ ONLY; parsed results are passed with unnest, without temp tables).
 * Region masters are copied first when missing or outdated, then read on the API connection (kazamap_app), because the user's role does not read region_masters
 */
export const GeocodeReferenceSamples = async (geocoder: GeocoderDef, values: string[], pgRole: string | null, userUid: string | null): Promise<GeocodeSample[]> => {
    const usesMaster = geocoder.references.some(r => "master" in r)
    if (usesMaster) { await EnsureRegionMasters() }
    const masters = usesMaster ? await withApiClient(c => PrepareGeocodeMasters(geocoder, c)) : undefined
    return readAsRole(pgRole, userUid, async client => {
        const postgis = await PostgisSchema(client)
        if (!postgis) { throw new ReferenceError("reference_invalid", "PostGIS is not installed") }
        return GeocodeSamples(client, postgis, geocoder, values, masters)
    })
}

/** Borrows an API connection (kazamap_app, not READ ONLY) to read */
const withApiClient = async <T>(fn: (client: pgClient) => Promise<T>): Promise<T> => {
    const client = await Client(true)
    try {
        return await fn(client)
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Recommended locale of the master pack's region (undefined when none) */
const masterLocale = (masterId: string): string | undefined => MasterEntries().find(e => e.def.id === masterId)?.pack.manifest.recommended?.locale

/** How to join names for locales not in the pack's nameJoin */
const DEFAULT_NAME_JOIN: MasterNameJoin = { separator: " ", order: "top_down" }

/** One scope list entry (the part that goes into ScenarioScopeValue) */
interface MasterScopeValue {
    value: string
    /** Name joined with its ancestors (locale -> name; locales present in the row's names) */
    labels: Record<string, string>
    /** Ancestor codes, nearest first (for filtering by parentScope) */
    parents: string[]
    bbox: LonLatBoxes | null
}

/** Master rows valid at a date (bbox is 1 or 2 boxes of [west, south, east, north], in the order they were copied) */
const scopeRowsSql = (postgis: string) => {
    const fn = (name: string) => `${q(postgis)}.${name}`
    return `
SELECT level, code, parent_code, name, extra,
    (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(${fn("ST_XMin")}(d.geom), ${fn("ST_YMin")}(d.geom), ${fn("ST_XMax")}(d.geom), ${fn("ST_YMax")}(d.geom)) ORDER BY d.path)
        FROM ${fn("ST_Dump")}(bbox) AS d) AS bbox
FROM $T{region_masters}
WHERE master_id = $1 AND valid_from <= $2::date AND valid_to > $2::date`
}

type ScopeRow = {
    level: string, code: string, parent_code: string | null, name: Record<string, string>, extra: Record<string, string> | null,
    bbox: LonLatBoxes | null,
}

/** Master rows at a date (API connection; copied first when missing or outdated). Without asOf, the master's today (MasterToday) */
const readScopeRows = async (master: string, asOf: string | undefined): Promise<ScopeRow[]> => {
    await EnsureRegionMasters()
    const client = await Client(true)
    try {
        const postgis = await PostgisSchema(client)
        if (!postgis) { throw new MasterNotLoadedError(master) }
        return await Rows<ScopeRow>(scopeRowsSql(postgis), [master, asOf ?? MasterToday(master)], client) ?? []
    } finally {
        await RollbackAndRelease(client)
    }
}

/** The row's value (code or extra.<key>) */
const scopeValueOf = (r: ScopeRow, value: string | undefined): string | undefined =>
    value?.startsWith("extra.") ? r.extra?.[value.slice("extra.".length)] : r.code

/**
 * Scope list (list.master; GET /scenarios/:id/scopes/:scope): rows valid at asOf (today when omitted) in the given levels, in value order.
 * Names join the ancestors (rows reached by following parent to upper levels, at the same date). Ancestor codes are returned too, so the
 * screen can filter by the parent scope. Copies the master first when missing or outdated (EnsureRegionMasters). null when the master has no rows (not copied)
 */
const masterScopeValues = async (def: MasterDef, levels: string[], value: string | undefined, asOf: string | undefined): Promise<MasterScopeValue[] | null> => {
    type Row = ScopeRow
    const rows = await readScopeRows(def.id, asOf)
    if (!rows.length) { return null }
    const order = def.levels.map(l => l.id)
    // The parent is the same code at "some upper level" (MasterRow.parent of the pack contract). At one date, level and code identify one row
    const byCode = new Map<string, Row[]>()
    for (const r of rows) { byCode.set(r.code, [...byCode.get(r.code) ?? [], r]) }
    const parentOf = (r: Row): Row | null =>
        r.parent_code === null ? null : byCode.get(r.parent_code)?.find(p => order.indexOf(p.level) < order.indexOf(r.level)) ?? null
    const seen = new Set<string>()
    const out: MasterScopeValue[] = []
    for (const r of rows) {
        if (!levels.includes(r.level)) { continue }
        const v = scopeValueOf(r, value)
        if (!v || seen.has(v)) { continue }
        seen.add(v)
        const chain: Row[] = []
        for (let p = parentOf(r); p && chain.length < order.length; p = parentOf(p)) { chain.push(p) }
        const labels = Object.fromEntries(Object.keys(r.name).map(locale => {
            const names = [r, ...chain].map(x => x.name[locale] ?? x.name.en_US ?? Object.values(x.name)[0] ?? "")
            const join = def.nameJoin?.[locale] ?? DEFAULT_NAME_JOIN
            return [locale, (join.order === "top_down" ? names.reverse() : names).join(join.separator)]
        }))
        out.push({ value: v, labels, parents: chain.map(p => p.code), bbox: r.bbox })
    }
    return out.sort((a, b) => a.value < b.value ? -1 : a.value > b.value ? 1 : 0)
}

/**
 * Regions for the data export area: master rows at the level that are valid today (code, name joined with ancestors, ancestor codes).
 * null (404) when the master or level does not exist, MasterNotLoadedError (503) when not copied. Public data in the system schema, so read on the API connection
 */
export const MasterRegionValues = async (masterId: string, level: string): Promise<{ code: string, labels: Record<string, string>, parents: string[] }[] | null> => {
    const def = MasterOf(masterId)
    if (!def?.levels.some(l => l.id === level)) { return null }
    const values = await masterScopeValues(def, [level], undefined, undefined)
    if (!values) { throw new MasterNotLoadedError(masterId) }
    return values.map(v => ({ code: v.value, labels: v.labels, parents: v.parents }))
}

/**
 * Before fetching, replaces scope values with their child level (list.master's expand; e.g. e-Stat distributes designated cities only per ward).
 * A chosen value's row (at levels other than expand) becomes its children at the expand level at that date (minus exclude) when it has any,
 * otherwise stays as is. Returns only the replaced scopes (empty when none). Value shapes are checked by ScenarioDownloads
 */
export const ExpandScenarioScopes = async (scenario: ScenarioDef, scopes: ScenarioScopes): Promise<ScenarioScopes> => {
    const out: ScenarioScopes = {}
    for (const s of scenario.acquire?.scopes ?? []) {
        const list = s.list
        const chosen = scopes[s.id] ?? []
        if (!list || !("master" in list) || list.expand === undefined || chosen.length === 0) { continue }
        const { expand } = list
        const levels = MasterListLevels(list).filter(l => l !== expand)
        const rows = await readScopeRows(list.master, list.asOf)
        const children = new Map<string, string[]>()
        for (const r of rows) {
            const v = r.level === expand && r.parent_code !== null ? scopeValueOf(r, list.value) : undefined
            if (v && !list.exclude?.includes(v)) { children.set(r.parent_code!, [...children.get(r.parent_code!) ?? [], v]) }
        }
        const codeOf = new Map(rows.flatMap(r => { const v = levels.includes(r.level) ? scopeValueOf(r, list.value) : undefined; return v ? [[v, r.code] as const] : [] }))
        const values = chosen.flatMap(v => { const code = codeOf.get(v); return (code !== undefined ? children.get(code) : undefined) ?? [v] })
        if (values.length !== chosen.length || values.some((v, i) => v !== chosen[i])) { out[s.id] = values }
    }
    return out
}

/** The region master is not copied (503 master_not_loaded of GET /scenarios/:id/scopes/:scope; missing file, DB not writable, ...; logged by the copying side) */
export class MasterNotLoadedError extends Error {}

/** Maximum scope values (ABR has about 1,900 municipalities nationwide) */
const SCOPE_VALUES_MAX = 20000

/**
 * Scope values (GET /scenarios/:id/scopes/:scope; the scope's list declaration). From imported reference rows matching where, returns the
 * value role's values named by joining the label roles (for duplicate values, rows whose current role is empty, i.e. not abolished, come first).
 * Read as the effective role. null (404) when the scenario, scope or list does not exist; reference_not_found without the reference data.
 * Region master lists (list.master) use masterScopeValues, and data file lists (list.data) use what was read on registration.
 * SECURITY (identifiers): columns are column names of the kind definition (REFERENCE_NAME_RE shape, checked in LoadPacks) quoted with
 * escapeIdentifier; the table is the app.yaml value matched against pg_catalog
 */
export const ScenarioScopeValues = async (scenarioId: string, scopeId: string, pgRole: string | null, userUid: string | null): Promise<ScenarioScopeValue[] | null> => {
    const scope = ScenarioOf(scenarioId)?.acquire?.scopes?.find(s => s.id === scopeId)
    const list = scope?.list
    if (scope?.bbox && scope.values) {
        // A fixed list of values: bbox from the master rows at that level (names stay as declared).
        // When the master is not copied, values are returned without bbox
        const { master, value, asOf } = scope.bbox
        const levels = MasterListLevels(scope.bbox)
        const rows = (await readScopeRows(master, asOf).catch(e => e instanceof MasterNotLoadedError ? [] : Promise.reject(e))).filter(r => levels.includes(r.level))
        const bboxes = new Map(rows.flatMap(r => { const v = scopeValueOf(r, value); return v && r.bbox ? [[v, r.bbox] as const] : [] }))
        return scope.values.map(v => ({ value: v.value, label: v.label.en_US ?? Object.values(v.label)[0] ?? v.value, labels: v.label as Record<string, string>, ...(bboxes.has(v.value) ? { bbox: bboxes.get(v.value)! } : {}) }))
    }
    if (!list) { return null }
    if ("data" in list) {
        // Data file list: values read on registration. Names per locale (labels; label is English, or the first one).
        // URL parts (parts) are used only while fetching, so they are not returned
        return (scope.values ?? []).map(v => (bbox => ({
            value: v.value, label: v.label.en_US ?? Object.values(v.label)[0] ?? v.value, labels: v.label as Record<string, string>,
            ...(bbox ? { bbox } : {}), ...(v.license ? { license: v.license } : {}), ...(v.approxBytes !== undefined ? { approxBytes: v.approxBytes } : {}),
        }))(v.bbox ? ParseLonLatBoxes(v.bbox) : null))
    }
    if ("master" in list) {
        // Region master list. Public data in the system schema, so not read as the effective role. master_not_loaded when not copied
        const def = MasterOf(list.master)
        const values = def ? await masterScopeValues(def, MasterListLevels(list), list.value, list.asOf) : null
        if (!values) { throw new MasterNotLoadedError(list.master) }
        // label (a single name) uses the recommended locale of the master pack's region (the screen chooses from labels)
        const locale = masterLocale(list.master)
        // Values the distributor has no data for are left out
        return values.filter(v => !list.exclude?.includes(v.value)).map(v => ({
            value: v.value, label: (locale ? v.labels[locale] : undefined) ?? v.labels.en_US ?? Object.values(v.labels)[0] ?? v.value, labels: v.labels, parents: v.parents, ...(v.bbox ? { bbox: v.bbox } : {}),
        }))
    }
    return readAsRole(pgRole, userUid, async client => {
        const def = ReferenceKindRequired(list.reference)
        const rel = await FetchReferenceRelation(def.id, null, client)
        if (!rel) { throw new ReferenceError("reference_not_found", def.id) }
        const col = (role: string) => `r.${q(def.columns[role])}::text`
        const rows = await Query<ScenarioScopeValue>({
            text: `SELECT value, label FROM (
                    SELECT DISTINCT ON (1) ${col(list.value)} AS value, pg_catalog.concat_ws('', ${list.label.map(col).join(", ")}) AS label
                    FROM ${q(rel.schema)}.${q(rel.table)} AS r
                    WHERE ${[`NULLIF(${col(list.value)}, '') IS NOT NULL`, ...ReferenceFilterSql(def, "r", list.where)].join(" AND ")}
                    ORDER BY 1${list.current ? `, (NULLIF(${col(list.current)}, '') IS NULL) DESC` : ""}
                ) AS kz_v ORDER BY value LIMIT ${SCOPE_VALUES_MAX}`,
            expandSchema: false,
        }, client) as ScenarioScopeValue[] | null ?? []
        return rows
    })
}
