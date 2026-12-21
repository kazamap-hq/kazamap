import pg from "pg"
import _ from "ansuko"
import { First, Query, pgClient } from "kazamap-shared/helpers/db"
import { CodeJoinKeySql, CodeJoinKind, CodeKeyRequired } from "kazamap-shared/ingest/code_join"
import { MasterOf, ReferenceOf } from "kazamap-shared/plugin/registry"
import type { ReferenceFilter, ReferenceKindDef } from "kazamap-shared/plugin/types"
import type { ImportCodeJoinMaster } from "kazamap-shared/types/import"
import { GetImportConfig } from "./store"
import { TypeNameSql } from "@src/manager/pg_type"
import { LoadedMasterVersion, MasterBoundaries } from "@src/manager/region_masters"

// Joins municipality codes / postal codes with boundary data (code_join in the Plan's geometry).
// Code kinds are the region pack's CodeKeyDef (jp.municipality, jp.postal). The definition's reference decides how to join: boundary
// (directly with the boundaries) or via (code -> boundary code -> boundary; postal codes). Reference data kinds and column names are
// the region pack's ReferenceKindDef.
// The rules that merge designated city and prefecture codes (step 2 below) stay in the core in the shape of Japan's N03 data, and apply
// only when the boundaries have municipality_name and ward_name columns.
// Reference data is an imported table (import.reference in app.yaml), and the join runs inside PG.
// The import (write.ts) and adding geometry later (table_geometry.ts) use the same SQL.
//
//   1. Key list: normalize the source values into keys (CodeJoinKeySql in shared/ingest/code_join.ts: check digits, dropped leading zeros)
//   2. Build key -> boundary (CodeJoinGeometrySql) into a temp table (kz_code_join)
//      - Municipality codes: a prefecture (PP000) is the whole prefecture. It is checked before exact matches, because N03 areas whose
//        municipality is undetermined (shozoku mitei chi) carry the PP000 code.
//        Otherwise the reference rows with the same code (as is for one row, ST_Union for several).
//        With no matching row and a designated city code (PP1xx), the city's wards are merged (the data has rows for the wards only, not the city):
//        rows with the same municipality name as the next row (the first row with a larger code within the same PP1). When the next row
//        has no ward name, it is the special wards of Tokyo (13100), so all PP1 rows
//      - Hierarchical codes (CodeKeyDef.reference.prefix; KEY_CODE of the census small areas): a key with no matching row merges the rows
//        whose code starts with the key (is longer than it): 5-digit municipality -> the whole municipality, 9-digit town -> the union of its
//        blocks. To avoid scanning the boundary table once per key, boundary codes cut to the lengths of the unmatched keys are joined with
//        the keys (an equi-join)
//      - Postal codes: KEN_ALL maps each to a set of municipality codes, and boundaries are merged per set (usually one; ST_Union for
//        codes spanning several municipalities)
//   3. The caller joins the temp table by key (INSERT ... SELECT for imports, UPDATE ... FROM for adding later)
//
//
// Without boundary reference data, when the code key has a region master (CodeKeyDef.reference.master), the join uses the master's
// simplified geometries. The user's role does not read region_masters, so before switching roles, the API connection (kazamap_app)
// reads the geometries of all keys that have one (PrepareCodeJoinMaster; no second connection is borrowed from the pool) and puts them
// in a temp table on the work connection (kz_master_boundary: k, g).
// That temp table is then joined by the same SQL as "boundaries with only code and geometry columns" (the master has its own geometry
// for prefectures and designated cities too, so the N03 rules are not applied)
//
// SECURITY (identifiers, SQL): only reference schemas / tables / columns from app.yaml that were matched against pg_catalog
// (ResolveReference) are quoted with escapeIdentifier. PostGIS functions are qualified with the PostGIS schema. Source values only go
// through CodeJoinKeySql applied to a column expression (quoted by the caller) and are never embedded in the SQL. Runs inside the
// caller's SET LOCAL ROLE (reading reference data uses the effective role's privileges).
// When changing: do not embed values or unchecked names, and keep running under the caller's role.

const q = pg.escapeIdentifier

/** Key -> boundary temp table (k text, g geometry). ON COMMIT DROP */
export const CODE_JOIN_TABLE = "pg_temp.kz_code_join"

/** Temp table of master geometries used instead of boundaries (k text, g geometry(MultiPolygon, 4326)). ON COMMIT DROP */
const MASTER_BOUNDARY_SCHEMA = "pg_temp"
const MASTER_BOUNDARY_NAME = "kz_master_boundary"

/** Rows per insert of master geometries into the temp table (simplified geometries; keeps one statement under a few MB) */
const MASTER_INSERT_BATCH = 500

export interface MunicipalityReference {
    schema: string
    table: string
    oid: string
    code: string
    geometry: string
    /** PostGIS typmod type ("MultiPolygon", "Geometry", ...) */
    geomType: string
    srid: number
    /** Used to merge designated city codes from their wards (the rule is not used without them) */
    municipalityName: string | null
    wardName: string | null
    /** For display in SRID scoring (POST /imports/locate) */
    prefectureName: string | null
}

/** Code -> boundary code (use: "code_map"; postal code -> municipality code) */
export interface PostalReference {
    schema: string
    table: string
    oid: string
    postalCode: string
    municipalityCode: string
}

export interface ResolvedReferences {
    /** Boundaries (use: "boundary") */
    municipality: MunicipalityReference
    /** Code -> boundary code (when CodeKeyDef.reference.via is set) */
    postal: PostalReference | null
    /** Keys without a matching row are merged from rows whose code starts with the key (CodeKeyDef.reference.prefix) */
    prefix: boolean
    /**
     * Joined with a region master because there is no boundary reference data. municipality then points to the master geometry temp
     * table (created by CreateCodeJoinTable). meta goes into the import summary, the table's properties and the join estimate
     */
    master: PreparedMaster | null
}

/** Region master read instead of boundaries (PrepareCodeJoinMaster). rows are geometries per key (TWKB in base64; none for the estimate) */
export interface PreparedMaster {
    meta: ImportCodeJoinMaster
    rows: { k: string, g: string | null }[]
}

export class ReferenceError extends Error {
    constructor(public reason: "reference_not_found" | "reference_invalid", message: string) {
        super(message)
    }
}

export const RELATION_SQL = `
SELECT c.oid::int8::text AS oid,
       COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object('name', a.attname, 'type', ${TypeNameSql("a.atttypid", "a.atttypmod")}) ORDER BY a.attnum)
                FILTER (WHERE a.attnum > 0 AND NOT a.attisdropped), '[]') AS columns,
       pg_catalog.has_table_privilege(COALESCE($3::name, current_user), c.oid, 'SELECT')
           AND pg_catalog.has_schema_privilege(COALESCE($3::name, current_user), n.oid, 'USAGE') AS readable
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
GROUP BY c.oid, n.oid`

interface Relation {
    oid: string
    columns: { name: string, type: string }[]
    readable: boolean
}

/** Reference data kind (ID or alias). reference_not_found when this build does not have it */
export const ReferenceKindRequired = (kind: string): ReferenceKindDef => {
    const def = ReferenceOf(kind)
    if (!def) { throw new ReferenceError("reference_not_found", kind) }
    return def
}

/**
 * Reference row conditions (ReferenceFilter declared by the region pack) -> SQL conditions. alias is the row alias. Empty means NULL or ''.
 * SECURITY (identifiers): column names come from the kind definition (REFERENCE_NAME_RE shape, checked in LoadPacks) and are quoted with escapeIdentifier
 */
export const ReferenceFilterSql = (def: ReferenceKindDef, alias: string, f: ReferenceFilter | undefined): string[] => [
    ...(f?.absent ?? []).map(r => `NULLIF(${alias}.${q(def.columns[r])}::text, '') IS NULL`),
    ...(f?.present ?? []).map(r => `NULLIF(${alias}.${q(def.columns[r])}::text, '') IS NOT NULL`),
]

/** Reference data table (import.reference in app.yaml), or null. pgRole is used to check readability */
export const FetchReferenceRelation = async (kind: string, pgRole: string | null, client?: pgClient): Promise<Relation & { schema: string, table: string } | null> => {
    const ref = GetImportConfig().reference[ReferenceKindRequired(kind).id]
    if (!ref) { return null }
    const { schema, table } = ref
    const rel = await First<Relation>(RELATION_SQL, [schema, table, pgRole], client)
    return rel ? { ...rel, schema, table } : null
}

/** "geometry(MultiPolygon,6668)" -> { type, srid } */
export const ParseGeometryType = (type: string): { type: string, srid: number } | null => {
    const m = /^geometry(?:\(([A-Za-z]+)(?:,\s*(\d+))?\))?$/.exec(type)
    return m ? { type: m[1] ?? "Geometry", srid: m[2] ? Number(m[2]) : 0 } : null
}

/** The polygon type made Multi (join results of ST_Union / merges are Multi). Geometry when not polygonal */
const multiOf = (type: string) => {
    const m = /^(Multi)?Polygon(Z|M|ZM)?$/.exec(type)
    return m ? `MultiPolygon${m[2] ?? ""}` : "Geometry"
}

/**
 * Resolves the reference data for code_join (when running an import or adding geometry later; must be readable by the effective role).
 * reference_not_found when missing, reference_invalid when required columns are missing
 */
export const ResolveReference = async (kind: CodeJoinKind, pgRole: string | null, client: pgClient, master: PreparedMaster | null = null): Promise<ResolvedReferences> => {
    const { boundary, via, prefix } = CodeKeyRequired(kind).reference
    return ResolveBoundary(boundary, via ?? null, pgRole, client, !!prefix, master)
}

/**
 * Reads the region master used instead of boundaries. When the code key has reference.master, there is no boundary table and the
 * master has been copied: all keys that have a geometry (with the geometries when withGeometry). Otherwise null. client is the API
 * connection (kazamap_app); call it before switching roles and before moving to the work connection. The caller first checks and
 * refreshes the copy (EnsureRegionMasters; the runner for imports, before borrowing a connection for estimates and adding later).
 * asOf is the Plan's as_of
 */
export const PrepareCodeJoinMaster = async (kind: CodeJoinKind, asOf: string | null, client: pgClient, withGeometry = true): Promise<PreparedMaster | null> => {
    const key = CodeKeyRequired(kind)
    const m = key.reference.master
    const masterDef = m ? MasterOf(m.master) : null
    if (!m || !masterDef || key.reference.prefix) { return null }
    if (await FetchReferenceRelation(ReferenceKindRequired(key.reference.boundary).id, null, client)) { return null }
    const loaded = await LoadedMasterVersion(m.master, client)
    if (!loaded) { return null }
    return {
        meta: {
            master: m.master, pack: loaded.pack_id, pack_version: loaded.pack_version, sha256: loaded.sha256,
            as_of: asOf ?? masterDef.source.asOf, license: masterDef.source.license, attribution: masterDef.source.attribution,
        },
        rows: await MasterBoundaries(m, key.id, asOf, withGeometry, loaded.sha256, client),
    }
}

/**
 * Resolves the boundary reference data (use: "boundary") and, if any, the code -> boundary code data (use: "code_map").
 * With master (read earlier by PrepareCodeJoinMaster), it replaces a missing boundary table (code_join and the join estimate;
 * SRID scoring uses the master through LocateMunicipalities in reference.ts)
 */
export const ResolveBoundary = async (
    boundary: string, via: string | null, pgRole: string | null, client: pgClient, prefix = false, prepared: PreparedMaster | null = null,
): Promise<ResolvedReferences> => {
    const boundaryDef = ReferenceKindRequired(boundary)
    const muni = await FetchReferenceRelation(boundaryDef.id, pgRole, client)
    // Hierarchical codes (prefix) read rows with codes longer than the key, so the master cannot replace them (registration checks do not allow both either)
    const master = !muni && !prefix ? prepared : null
    if (!muni && !master) { throw new ReferenceError("reference_not_found", boundaryDef.id) }
    const postal = via ? await resolvePostal(via, pgRole, client) : null
    if (master) {
        const municipality: MunicipalityReference = {
            schema: MASTER_BOUNDARY_SCHEMA, table: MASTER_BOUNDARY_NAME, oid: "", code: "k", geometry: "g", geomType: "MultiPolygon", srid: 4326,
            municipalityName: null, wardName: null, prefectureName: null,
        }
        return { municipality, postal, prefix: false, master }
    }
    if (!muni) { throw new ReferenceError("reference_not_found", boundaryDef.id) }
    const cols = boundaryDef.columns as Record<"code" | "geometry" | "prefecture_name" | "municipality_name" | "ward_name", string>
    const col = (name: string) => muni.columns.find(c => c.name === name) ?? null
    const code = col(cols.code)
    const geom = col(cols.geometry)
    const geomType = geom ? ParseGeometryType(geom.type) : null
    if (!code || !geom || !geomType) { throw new ReferenceError("reference_invalid", `${muni.schema}.${muni.table} needs ${cols.code} and ${cols.geometry} (geometry)`) }
    const municipality: MunicipalityReference = {
        schema: muni.schema, table: muni.table, oid: muni.oid, code: code.name, geometry: geom.name,
        geomType: multiOf(geomType.type), srid: geomType.srid,
        municipalityName: col(cols.municipality_name) && col(cols.ward_name) ? cols.municipality_name : null,
        wardName: col(cols.municipality_name) && col(cols.ward_name) ? cols.ward_name : null,
        prefectureName: col(cols.prefecture_name) ? cols.prefecture_name : null,
    }
    if (!postal) { return { municipality, postal: null, prefix, master: null } }
    return { municipality, postal, prefix: false, master: null }
}

/** Code -> boundary code reference data (use: "code_map"). reference_not_found when missing, reference_invalid when columns are missing */
const resolvePostal = async (via: string, pgRole: string | null, client: pgClient): Promise<PostalReference> => {
    const viaDef = ReferenceKindRequired(via)
    const postal = await FetchReferenceRelation(viaDef.id, pgRole, client)
    if (!postal) { throw new ReferenceError("reference_not_found", viaDef.id) }
    const pc = viaDef.columns as Record<"code" | "target_code", string>
    if (!postal.columns.some(c => c.name === pc.code) || !postal.columns.some(c => c.name === pc.target_code)) {
        throw new ReferenceError("reference_invalid", `${postal.schema}.${postal.table} needs ${pc.code} and ${pc.target_code}`)
    }
    return { schema: postal.schema, table: postal.table, oid: postal.oid, postalCode: pc.code, municipalityCode: pc.target_code }
}

/**
 * SELECT of key -> boundary (columns k, g). keys is a SELECT of the key list (column k; distinct, no NULL).
 * g has the reference data's SRID and is made Multi (for polygons, ST_CollectionExtract keeps only polygons)
 */
export const CodeJoinGeometrySql = (refs: ResolvedReferences, postgis: string, keys: string): string => {
    const fn = (name: string) => `${q(postgis)}.${name}`
    const m = refs.municipality
    const ref = `${q(m.schema)}.${q(m.table)}`
    const code = (alias: string) => `${alias}.${q(m.code)}::text`
    const geom = (alias: string) => `${alias}.${q(m.geometry)}`
    const wrap = (g: string) => m.geomType.startsWith("MultiPolygon") ? `${fn("st_multi")}(${fn("st_collectionextract")}(${g}, 3))` : g
    /** Boundary of the matching rows (as is for one row, ST_Union for several) */
    const union = (where: string) => `CASE (SELECT count(*) FROM ${ref} AS r WHERE ${where})
            WHEN 0 THEN NULL
            WHEN 1 THEN (SELECT ${wrap(geom("r"))} FROM ${ref} AS r WHERE ${where})
            ELSE (SELECT ${wrap(`${fn("st_union")}(${geom("r")})`)} FROM ${ref} AS r WHERE ${where}) END`

    if (!refs.postal) {
        // Designated cities (PP1xx without a row of their own): ward rows with the same municipality name as the next row. Special wards of Tokyo when the next row has no ward name
        const next = (column: string) => `(SELECT n.${q(column)} FROM ${ref} AS n WHERE left(${code("n")}, 3) = left(kz_keys.k, 3) AND ${code("n")} > kz_keys.k ORDER BY ${code("n")} LIMIT 1)`
        const city = m.municipalityName && m.wardName
            ? `WHEN kz_keys.k ~ '^[0-9]{2}1[0-9]{2}$' THEN CASE
                WHEN ${next(m.wardName)} IS NULL THEN ${union(`left(${code("r")}, 3) = left(kz_keys.k, 3) AND r.${q(m.wardName)} IS NULL`)}
                ELSE ${union(`left(${code("r")}, 3) = left(kz_keys.k, 3) AND r.${q(m.wardName)} IS NOT NULL AND r.${q(m.municipalityName)} = ${next(m.municipalityName)}`)} END`
            : ""
        // Prefectures (PP000) are checked first: N03 rows for areas with undetermined municipality carry the prefecture code (13000, ...),
        // so checking exact matches first would not give the whole prefecture. Like designated cities, only for N03-shaped boundaries
        // (with municipality name and ward name columns), so Japanese rules are not applied to codes of other countries or regions
        const prefecture = m.municipalityName && m.wardName
            ? `WHEN kz_keys.k ~ '^[0-9]{2}000$' THEN ${union(`left(${code("r")}, 2) = left(kz_keys.k, 2)`)}`
            : ""
        const cases = `${prefecture}
        WHEN EXISTS (SELECT 1 FROM ${ref} AS r WHERE ${code("r")} = kz_keys.k) THEN ${union(`${code("r")} = kz_keys.k`)}
        ${city}`
        if (!refs.prefix) {
            return `SELECT kz_keys.k, CASE
        ${cases}
    END AS g
FROM (${keys}) AS kz_keys`
        }
        // Hierarchical codes: keys without a matching row (kz_rest) merge the rows whose code starts with the key. Boundary codes cut to the
        // lengths of the kz_rest keys (only a few distinct lengths) are equi-joined with the keys (no scan of the boundary table with
        // left(code, n) = k per key). The merged result is joined to the keys too: a correlated subquery per key would scan the
        // unindexed CTE once per key, which exceeded a 60-minute statement_timeout on the nationwide e-Stat table (250k rows)
        return `WITH kz_keys AS MATERIALIZED (${keys}),
kz_rest AS MATERIALIZED (
    SELECT kz_keys.k FROM kz_keys WHERE NOT EXISTS (SELECT 1 FROM ${ref} AS r WHERE ${code("r")} = kz_keys.k)
), kz_prefix AS MATERIALIZED (
    SELECT u.k, ${wrap(`${fn("st_union")}(p.g)`)} AS g
    FROM kz_rest AS u
    JOIN (
        SELECT left(${code("r")}, l.n) AS p, ${geom("r")} AS g
        FROM ${ref} AS r
        JOIN (SELECT DISTINCT length(kz_rest.k) AS n FROM kz_rest) AS l ON length(${code("r")}) > l.n
    ) AS p ON p.p = u.k
    GROUP BY u.k
)
SELECT kz_keys.k, CASE
        ${cases}
        ELSE kz_x.g
    END AS g
FROM kz_keys
LEFT JOIN kz_prefix AS kz_x ON kz_x.k = kz_keys.k`
    }

    const p = refs.postal!
    const postal = `${q(p.schema)}.${q(p.table)}`
    // Postal code -> set of municipality codes -> boundary per set (about as many sets as municipalities; boundaries are not looked up per postal code)
    return `WITH kz_pm AS (
    SELECT kz_keys.k, pg_catalog.array_agg(DISTINCT pc.${q(p.municipalityCode)}::text ORDER BY pc.${q(p.municipalityCode)}::text) AS ms
    FROM (${keys}) AS kz_keys
    JOIN ${postal} AS pc ON pc.${q(p.postalCode)}::text = kz_keys.k
    GROUP BY kz_keys.k
), kz_sets AS (
    SELECT s.ms, ${union(`${code("r")} = ANY(s.ms)`)} AS g
    FROM (SELECT DISTINCT ms FROM kz_pm) AS s
)
SELECT kz_pm.k, kz_sets.g FROM kz_pm JOIN kz_sets ON kz_sets.ms = kz_pm.ms`
}

/**
 * Creates the temp table of master geometries (k, g) used instead of boundaries. The geometries are the ones PrepareCodeJoinMaster read earlier (all of them).
 * SECURITY (SQL): geometries are passed as TWKB base64 in one JSON array parameter (values are not embedded in the SQL)
 */
const createMasterBoundaryTable = async (exec: (sql: string, values?: unknown[]) => Promise<unknown>, master: PreparedMaster, postgis: string) => {
    const fn = (name: string) => `${q(postgis)}.${name}`
    const rows = master.rows.filter(r => r.g !== null)
    await exec(`CREATE TEMP TABLE ${q(MASTER_BOUNDARY_NAME)} (k text PRIMARY KEY, g ${fn("geometry")}(MultiPolygon, 4326)) ON COMMIT DROP`)
    for (let i = 0; i < rows.length; i += MASTER_INSERT_BATCH) {
        await exec(`INSERT INTO ${q(MASTER_BOUNDARY_SCHEMA)}.${q(MASTER_BOUNDARY_NAME)} (k, g)
SELECT r.k, ${fn("ST_Multi")}(${fn("ST_SetSRID")}(${fn("ST_GeomFromTWKB")}(pg_catalog.decode(r.g, 'base64')), 4326))
FROM pg_catalog.jsonb_to_recordset($1::jsonb) AS r(k text, g text)`, [JSON.stringify(rows.slice(i, i + MASTER_INSERT_BATCH))])
    }
}

/**
 * Keys that have a geometry in the master used instead of boundaries, for the join estimate (POST /imports/match). A postal code
 * matches when any municipality code from KEN_ALL has a geometry (the join is the union of those). client is the work connection
 * (effective role). The master's keys are the ones read earlier
 */
export const MasterMatchedKeys = async (client: pgClient, refs: ResolvedReferences, keys: string[]): Promise<Set<string>> => {
    if (keys.length === 0 || !refs.master) { return new Set() }
    const hit = new Set(refs.master.rows.map(r => r.k))
    const p = refs.postal
    if (!p) { return new Set(keys.filter(k => hit.has(k))) }
    const pairs = await Query<{ k: string, b: string }>({
        text: `SELECT k.k, pc.${q(p.municipalityCode)}::text AS b
FROM pg_catalog.unnest($1::text[]) AS k(k)
JOIN ${q(p.schema)}.${q(p.table)} AS pc ON pc.${q(p.postalCode)}::text = k.k
WHERE pc.${q(p.municipalityCode)} IS NOT NULL`,
        values: [keys], expandSchema: false,
    }, client) as { k: string, b: string }[] | null ?? []
    return new Set(pairs.filter(x => hit.has(x.b)).map(x => x.k))
}

/**
 * Creates the key -> boundary temp table (CODE_JOIN_TABLE). valueExpr is a text expression of the source value, from is the contents of its FROM clause (e.g. `"s"."t"`).
 * Call after switching to the effective role (TEMP privilege for the temp table and SELECT on reference data are the effective role's)
 */
export const CreateCodeJoinTable = async (
    exec: (sql: string, values?: unknown[]) => Promise<unknown>, kind: CodeJoinKind, refs: ResolvedReferences, postgis: string, valueExpr: string, from: string,
) => {
    const keys = `SELECT DISTINCT kz_v.k FROM (SELECT ${CodeJoinKeySql(kind, valueExpr)} AS k FROM ${from}) AS kz_v WHERE kz_v.k IS NOT NULL`
    if (refs.master) { await createMasterBoundaryTable(exec, refs.master, postgis) }
    await exec(`CREATE TEMP TABLE kz_code_join ON COMMIT DROP AS ${CodeJoinGeometrySql(refs, postgis, keys)}`)
    await exec(`CREATE INDEX ON ${CODE_JOIN_TABLE} (k)`)
}

/** Join result stats (ImportSummary.code_join): keys without a boundary (top limit by row count) and the number of rows whose value could not become a key */
export const CodeJoinStats = async (client: pgClient, kind: CodeJoinKind, valueExpr: string, from: string, limit = 20) => {
    const values = `(SELECT ${CodeJoinKeySql(kind, valueExpr)} AS k, NULLIF(btrim(${valueExpr}), '') AS v FROM ${from}) AS kz_v`
    // from holds the user's table name, so $T{ expansion is skipped
    const run = <T extends Record<string, unknown>>(text: string) => Query<T>({ text, expandSchema: false }, client) as Promise<T[] | null>
    const unmatched = await run<{ key: string, rows: string }>(`
        SELECT kz_v.k AS key, count(*)::text AS rows
        FROM ${values}
        LEFT JOIN ${CODE_JOIN_TABLE} AS j ON j.k = kz_v.k
        WHERE kz_v.k IS NOT NULL AND j.g IS NULL
        GROUP BY kz_v.k
        ORDER BY count(*) DESC, kz_v.k
        LIMIT ${Math.trunc(limit)}`)
    const invalid = _.first(await run<{ n: string }>(`SELECT count(*)::text AS n FROM ${values} WHERE kz_v.k IS NULL AND kz_v.v IS NOT NULL`) ?? [])
    return {
        unmatched_keys: (unmatched ?? []).map(r => ({ key: r.key, rows: Number(r.rows) })),
        invalid_rows: Number(invalid?.n ?? 0),
    }
}

/**
 * SRID and expression of the joined boundary (j is the alias of CODE_JOIN_TABLE). With transformSrid (the Plan's geometry.transform_srid),
 * transforms from the reference data's SRID. Returns null when the reference SRID is unknown (cannot transform)
 */
export const JoinedGeometry = (refs: ResolvedReferences, postgis: string, transformSrid: number | null): { srid: number, expr: string } | null => {
    const from = refs.municipality.srid
    if (!transformSrid || transformSrid === from) { return { srid: from, expr: "j.g" } }
    if (!(from > 0) || !Number.isInteger(transformSrid)) { return null }
    return { srid: transformSrid, expr: `${q(postgis)}.st_transform(j.g, ${Math.trunc(transformSrid)})` }
}

/** Multi type -> single type */
const SINGLE_OF: Record<string, string> = { MultiPoint: "Point", MultiLineString: "LineString", MultiPolygon: "Polygon" }

/**
 * When every row is a single-part Multi, changes the column to the single type (the same rule as read.ts). ref is a quoted table name.
 * Returns the new type when changed (geomType otherwise). exec must skip $T{ expansion
 */
export const ReduceSinglePart = async (
    exec: (sql: string) => Promise<unknown>, postgis: string, ref: string, column: string, geomType: string, srid: number,
): Promise<string> => {
    const single = SINGLE_OF[geomType]
    if (!single) { return geomType }
    const fn = (name: string) => `${q(postgis)}.${name}`
    const rows = await exec(`SELECT min(${fn("st_numgeometries")}(${q(column)})) AS lo, max(${fn("st_numgeometries")}(${q(column)})) AS hi FROM ${ref} WHERE ${q(column)} IS NOT NULL`) as { lo: number | null, hi: number | null }[] | null
    const st = _.first(rows ?? [])
    if (Number(st?.lo) !== 1 || Number(st?.hi) !== 1) { return geomType }
    await exec(`ALTER TABLE ${ref} ALTER COLUMN ${q(column)} TYPE ${fn("geometry")}(${single}${srid > 0 ? `, ${Math.trunc(srid)}` : ""}) USING ${fn("st_geometryn")}(${q(column)}, 1)`)
    return single
}
