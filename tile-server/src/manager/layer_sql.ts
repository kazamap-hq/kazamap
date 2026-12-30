import { randomBytes } from "node:crypto"
import { pipeline } from "node:stream/promises"
import pg, { escapeIdentifier } from "pg"
import { to as copyTo, from as copyFrom } from "pg-copy-streams"
import _ from "ansuko"
import { AdvisoryLockArgs, AllowsKeylessStrict, AllowsWeakKey, Client, ExtendQueryTimeout, First, GetConnectionUser, GetRoleMode, GetSqlMode, GetSystemSchemaName, HasRenderConnection, HasRoleConnection, PoolStats, Query, RenderClient, RenderConnectionUser, RenderPoolStats, RoleClient, RollbackAndRelease, Rows, SearchPathConfigValue, TenantLocal, UseSystemSearchPath, pgClient } from "kazamap-shared/helpers/db"
import { IsWeakTileServerApiKey, TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import { SCHEMA_CREATORS_SQL, TileCacheSchemaName } from "kazamap-shared/helpers/schema_acl"
import { LayerMetaLocalTtlSeconds, LayerMetaTtlSeconds } from "./layer_meta"
import { ConfigLabel, TenantMark } from "./tenant_scope"
import { TenantOf } from "./servers"
import { AuthMode } from "@src/gateway/auth"
import { IsKeylessRequest } from "./request_auth"
import { IsServeMode } from "./mode"

// SQL for layers: probing user SQL, building cache tables (CTAS, or COPY in strict mode), and choosing the connection, role and
// search_path that user SQL runs with (withReadRole, withLayerSql). Everything that runs user SQL goes through here.
export type CacheMode = "direct" | "cache" | "auto"
/**
 * How a layer is simplified (map_configs.simplify). null is the default (st_simplify with preserveCollapsed). "coverage" simplifies
 * tiled polygons with st_coveragesimplify (GEOS 3.12 or later) so shared edges are simplified once (no gaps or overlaps).
 * Non-polygon rows use the default. Connections with an older GEOS fall back to the default (CoverageSimplifyAvailable).
 */
export type SimplifyMode = "coverage"
export type EffectiveStrategy = "direct" | "cache"

/**
 * SECURITY (identifiers): an explicitly given layer_id. If names derived from it were cut at PG's 63-byte identifier limit, a rebuild
 * could drop the current table or share a table with another layer with the same prefix. ASCII, up to 40 characters
 * (API UIDs are 19 characters, content hashes 20).
 */
export const LAYER_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/

export class LayerError extends Error {
    reason: string
    statusCode: number
    detail?: unknown
    constructor(reason: string, statusCode = 422, message?: string, detail?: unknown) {
        super(message ?? reason)
        this.reason = reason
        this.statusCode = statusCode
        this.detail = detail
    }
}

const isPgDatabaseError = (e: unknown): e is pg.DatabaseError =>
    _.isObject(e) && _.has(e, "code") && _.has(e, "severity")
type AnyObjectLike = Record<string, unknown>

/** SQLSTATE of a PG error (from pg's DatabaseError, or wrapped in a JSON message by the shared Query helper) */
export const PgErrorCode = (e: unknown): string | undefined => {
    if (isPgDatabaseError(e)) { return e.code }
    return (_.parseJSON((e as Error)?.message ?? "") as { code?: string } | null)?.code
}

/**
 * Converts a PG error into the common response `reason`. `42501` (insufficient_privilege) covers both missing role privileges
 * and owner mismatches (confirmed on a real server).
 */
export const toLayerError = async (e: unknown, sql?: string, values?: unknown[]): Promise<LayerError> => {
    if (e instanceof LayerError) { return e }
    if (isPgDatabaseError(e)) {
        const { ParseError } = await import("kazamap-shared/helpers/db")
        const detail = await ParseError(e, sql, values as any[])
        if (e.code === "42501") {
            return new LayerError("sql_permission_error", 422, e.message, detail)
        }
        return new LayerError("sql_execution_error", 422, e.message, detail)
    }
    // The shared Query helper throws errors wrapped in a JSON message ({ position, reason, message, code }).
    // probeQuery and others take this path, so the SQLSTATE is extracted and mapped the same way
    const wrapped = _.parseJSON((e as Error)?.message ?? "") as { code?: string; message?: string } | null
    if (wrapped?.code) {
        return new LayerError(wrapped.code === "42501" ? "sql_permission_error" : "sql_execution_error", 422, wrapped.message)
    }
    return new LayerError("system_error", 500, (e as Error)?.message)
}

export const schemaName = (): string => GetSystemSchemaName() || _.trim(process.env.TILE_SERVER_SYSTEM_SCHEMA) || "kazamap_tile"

/**
 * SECURITY (privileges): the schema for cache tables: system_schema + `_cache` (TileCacheSchemaName in shared).
 * pg_roles get CREATE only on this schema. system_schema is on tile-server's search_path, so CREATE there would let a pg_role place
 * functions and operators that tile-server's SQL calls with the connection role's privileges. When changing: never put this schema on search_path.
 */
export const CacheSchemaName = (): string => TileCacheSchemaName(schemaName())

/**
 * A recorded cache table (cache_table_schema and cache_table_name of materialized_queries). schema is null for tables made in system_schema
 * by older versions (they move to the cache table schema on the next rebuild; the old fixed names cache_{layer_id} are here too).
 */
export interface CacheTableRef {
    schema: string | null
    name: string
}

/** Qualified cache table name (also usable with to_regclass; system_schema when schema is null) */
export const CacheTableIdent = (ref: CacheTableRef): string =>
    `${escapeIdentifier(ref.schema ?? schemaName())}.${escapeIdentifier(ref.name)}`

// --- Table naming (atomic swap) ---
/**
 * SECURITY (information exposure): cache table names are random for every build. Anyone can read pg_class without USAGE on the schema,
 * so a name like `cache_{layer_id}` would reveal the layer_id and let unauthenticated /tiles read another user's layer. The name is
 * recorded in materialized_queries.cache_table_name and tiles read by it. Index names derive from it too (PG would put the geometry
 * column name in them). Being random, nobody can create a same-named table first to block rebuilds.
 * When changing: never derive cache table or index names from layer_id or column names.
 */
export const NewCacheTableName = (): string => `cache_${randomBytes(12).toString("hex")}`
const cacheIndexName = (table: string): string => `${table}_gist`
/**
 * `tile_view_{id}` made by older versions. A direct VIEW left a dependency (pg_depend) on user tables and blocked the user's DROP and
 * ALTER COLUMN TYPE (kazamap must not interfere with the user's DB). It is no longer created; the name is kept only to drop leftovers.
 */
const legacyTileViewName = (layerId: string): string => `tile_view_${layerId}`

// to_regclass parses the name as an SQL identifier (unquoted, uppercase becomes lowercase and the `-` in a layer_id (UID) fails), so pass it quoted
const qualified = (name: string): string => `${escapeIdentifier(schemaName())}.${escapeIdentifier(name)}`

// SECURITY (tenant isolation): values read from the DB are kept per context (tenant and connection generation); a module variable
// would build SQL with another tenant's OIDs and schemas.
const dbFacts = TenantLocal<{ geometryTypeOid?: number | null, postgisSchema?: string, geosVersion?: [number, number] }>(() => ({}))

/**
 * SECURITY (SQL, function overloading): the PostGIS extension schema (quoted). PostGIS functions and operators in SQL built by kazamap
 * are qualified with it. User SQL runs with the connection's default search_path (withReadRole / withLayerRole), so unqualified calls
 * could be replaced by same-named functions on that path (for example ones someone put in public). The extension schema does not change,
 * so it is remembered per context (tenant DB).
 */
export const PostgisSchema = async (client?: pgClient): Promise<string> => {
    const facts = dbFacts()
    if (facts.postgisSchema) { return facts.postgisSchema }
    const row = await First<{ nspname: string }>(
        `SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis'`,
        undefined, client)
    if (!row) { throw new LayerError("system_error", 500, "PostGIS is not installed") }
    facts.postgisSchema = escapeIdentifier(row.nspname)
    return facts.postgisSchema
}

/**
 * The connection's GEOS version (postgis_geos_version(); "3.13.1-CAPI-1.19.2" -> [3, 13]; [0, 0] if unreadable). Read once per context (tenant DB).
 * st_coveragesimplify (a layer's simplify: "coverage") needs GEOS 3.12 (COVERAGE_SIMPLIFY_GEOS).
 */
export const GeosVersion = async (client?: pgClient): Promise<[number, number]> => {
    const facts = dbFacts()
    if (facts.geosVersion) { return facts.geosVersion }
    const postgis = await PostgisSchema(client)
    const row = await First<{ v: string }>(`SELECT ${postgis}.postgis_geos_version() AS v`, undefined, client)
    const m = /^(\d+)\.(\d+)/.exec(row?.v ?? "")
    facts.geosVersion = m ? [Number(m[1]), Number(m[2])] : [0, 0]
    return facts.geosVersion
}

/** GEOS version needed for st_coveragesimplify (3.12 or later) */
export const COVERAGE_SIMPLIFY_GEOS: readonly [number, number] = [3, 12]

/** Whether simplify: "coverage" works on the connection (GEOS 3.12 or later). If not, tiles use the default simplification (tile.ts). Shown as simplify_effective in the layer row */
export const CoverageSimplifyAvailable = async (client?: pgClient): Promise<boolean> => {
    const [major, minor] = await GeosVersion(client)
    return major > COVERAGE_SIMPLIFY_GEOS[0] || (major === COVERAGE_SIMPLIFY_GEOS[0] && minor >= COVERAGE_SIMPLIFY_GEOS[1])
}

const getGeometryTypeOid = async (client: pgClient): Promise<number | null> => {
    const facts = dbFacts()
    if (!_.isUndefined(facts.geometryTypeOid)) { return facts.geometryTypeOid }
    // SECURITY (SQL): runs inside withLayerRole (the user's search_path), so it is qualified and limited to the type in the PostGIS schema
    // (a type named geometry created in another schema is not picked up; oid = oid and name = name have exact matches in pg_catalog)
    const row = await First<{ oid: number }>(
        `SELECT t.oid FROM pg_catalog.pg_type t JOIN pg_catalog.pg_extension e ON e.extnamespace = t.typnamespace
         WHERE e.extname = 'postgis' AND t.typname = 'geometry'`,
        undefined, client)
    facts.geometryTypeOid = row?.oid ?? null
    return facts.geometryTypeOid
}

/** Extracts the SRID from a PostGIS type modifier (`geometry(Point,6668)`), like liblwgeom's TYPMOD_GET_SRID. null without a modifier or for SRID 0 */
export const SridFromTypmod = (typmod: number | undefined): number | null => {
    if (_.isNil(typmod) || typmod < 0) { return null }
    const srid = ((typmod & 0x0FFFFF00) - (typmod & 0x10000000)) >> 8
    return srid > 0 ? srid : null
}

export interface ProbeResult {
    /** Column names of the result (reused when building the cache table; columns of swapCacheTable) */
    columns: string[]
    geomColumn: string
    srid: number | null
    /** Whether srid came from the type modifier (false: from the first row with non-NULL geometry, or unknown; decides whether CheckSridUniform runs) */
    sridFromTypmod: boolean
    rowEstimate: number | null
}

/** The tile SRID. With several geometry columns, one in this SRID is preferred (no st_transform per tile) */
const TILE_SRID = 3857

/**
 * Picks the geometry column when `geom_column` is omitted. A single one is used as is. With several, a 3857 column is preferred,
 * otherwise the first one. 3857 is checked through the type modifier; only when some columns have none, the first row where any of
 * them is not NULL is read and checked with st_srid (one row only; the first column if it cannot be read). srid is what that row
 * showed for the chosen column (null for columns with a type modifier and when unknown).
 */
const pickGeomColumn = async (
    client: pgClient, sql: string, values: unknown[], geomFields: pg.FieldDef[], postgis: string,
): Promise<{ name: string, srid: number | null } | null> => {
    if (geomFields.length === 0) { return null }
    if (geomFields.length === 1) { return { name: geomFields[0].name, srid: null } }
    const byTypmod = geomFields.find(f => SridFromTypmod(f.dataTypeModifier) === TILE_SRID)
    if (byTypmod) { return { name: byTypmod.name, srid: null } }
    const untyped = geomFields.filter(f => _.isNil(SridFromTypmod(f.dataTypeModifier)))
    if (untyped.length === 0) { return { name: geomFields[0].name, srid: null } }
    const idents = untyped.map(f => escapeIdentifier(f.name))
    const row = (await _.swallow(() => Query<AnyObjectLike>({
        text: `SELECT ${idents.map((g, i) => `${postgis}.st_srid(${g}) AS s${i}`).join(", ")}
                 FROM (${sql}) AS _kazamap_geom_pick WHERE ${idents.map(g => `${g} IS NOT NULL`).join(" OR ")} LIMIT 1`,
        values, expandSchema: false, queryMode: "extended",
    }, client)))?.[0]
    if (!row) { return { name: geomFields[0].name, srid: null } }
    const sampled = untyped.map((f, i) => ({ name: f.name, srid: _.toNumber(row[`s${i}`]) ?? null }))
    const hit = sampled.find(s => s.srid === TILE_SRID)
    if (hit) { return hit }
    return sampled.find(s => s.name === geomFields[0].name && !_.isNil(s.srid)) ?? { name: geomFields[0].name, srid: null }
}

/**
 * Runs the SQL for zero rows to get the column definitions (the probe of `POST /layers`, also when `geom_column` is omitted).
 * The geometry type OID is read from the system catalog and matched, so the geometry column is found in any SELECT,
 * not just direct table reads but also JOINs and computed columns.
 */
export const probeQuery = async (client: pgClient, sql: string, values: unknown[], geomColumnHint?: string | null): Promise<ProbeResult> => {
    let fields: pg.FieldDef[]
    try {
        // SECURITY (SQL): user SQL is never rewritten ($T{ and the like are not expanded); the same SQL runs as in cache table builds
        // and tile generation. Statements containing user SQL go over the extended protocol: with empty values they would be a simple
        // query, and a wrapped string turned into several statements would pass (validateSql is a stub).
        // When changing: keep queryMode "extended" on every statement that embeds user SQL.
        const res = await Query({ text: `SELECT * FROM (${sql}) AS _kazamap_probe LIMIT 0`, values, expandSchema: false, queryMode: "extended" }, client, true)
        fields = (res as pg.QueryResult).fields ?? []
    } catch (e) {
        throw await toLayerError(e, sql, values)
    }

    const postgis = await PostgisSchema(client)
    let geomColumn = geomColumnHint ?? null
    // SRID learned from the one row read while picking the column (pickGeomColumn; only when several columns had no type modifier)
    let sampledSrid: number | null = null
    if (!geomColumn) {
        const geometryOid = await getGeometryTypeOid(client)
        const geomFields = geometryOid ? fields.filter(f => f.dataTypeID === geometryOid) : []
        const picked = await pickGeomColumn(client, sql, values, geomFields, postgis)
        geomColumn = picked?.name ?? null
        sampledSrid = picked?.srid ?? null
    } else if (!fields.some(f => f.name === geomColumn)) {
        throw new LayerError("geom_column_not_found", 422, `column "${geomColumn}" not found in query result`)
    }
    if (!geomColumn) {
        throw new LayerError("geom_column_not_found", 422, "no geometry column found; specify geom_column explicitly")
    }

    // An empty or invalid geometry column, or a failed plan estimate, is not fatal (auto just falls back to "cache"),
    // so each is swallowed with `_.swallow` and null is allowed.
    // The SRID comes from the type modifier first (no rows read: an aggregating SQL reads everything before its first row, which would
    // make creation slow). Without a modifier, from the first row whose geometry is not NULL.
    const geomIdent = escapeIdentifier(geomColumn)
    const typmodSrid = SridFromTypmod(fields.find(f => f.name === geomColumn)?.dataTypeModifier)
    const srid = typmodSrid ?? sampledSrid ?? (await _.swallow(() => Query<{ srid: number }>({
        text: `SELECT ${postgis}.st_srid(${geomIdent}) AS srid FROM (${sql}) AS _kazamap_srid_probe WHERE ${geomIdent} IS NOT NULL LIMIT 1`,
        values, expandSchema: false, queryMode: "extended",
    }, client)))?.[0]?.srid ?? null

    const explainRows = await _.swallow(() => Query<AnyObjectLike>({ text: `EXPLAIN (FORMAT JSON) ${sql}`, values, expandSchema: false, queryMode: "extended" }, client))
    const plan = (explainRows as any)?.[0]?.["QUERY PLAN"]?.[0]?.Plan
    const rowEstimate = plan ? Math.round(Number(plan["Plan Rows"])) : null

    return { columns: fields.map(f => f.name), geomColumn, srid, sridFromTypmod: !_.isNil(typmodSrid), rowEstimate }
}

/**
 * Whether every geometry in the column has SRID srid (rows with NULL geometry are ignored). Runs once when a direct layer without a
 * type modifier is created or its SQL changes. true lets the tile range filter apply to the geometry column itself (tileGeomFilter in
 * tile.ts); PostGIS `&&` silently compares mixed SRIDs without an error, so on a mixed column rows of other SRIDs would be missed.
 * false as soon as one row has another SRID (it stops there). When uniform it reads every row (slower creation is accepted).
 * Failures (privileges, timeout and so on) give null (not checked: the usual filter). It may run in the caller's transaction,
 * so it is wrapped in a savepoint.
 */
export const CheckSridUniform = async (client: pgClient, sql: string, values: unknown[], geomColumn: string, srid: number): Promise<boolean | null> => {
    const postgis = await PostgisSchema(client)
    const geomIdent = escapeIdentifier(geomColumn)
    await Query({ text: "SAVEPOINT kazamap_srid_uniform", expandSchema: false }, client)
    try {
        const rows = await Query<{ uniform: boolean }>({
            text: `SELECT NOT EXISTS (SELECT 1 FROM (${sql}) AS _kazamap_srid_check
                                      WHERE ${geomIdent} IS NOT NULL AND ${postgis}.st_srid(${geomIdent}) OPERATOR(pg_catalog.<>) $${values.length + 1}::int4) AS uniform`,
            values: [...values, srid], expandSchema: false, queryMode: "extended",
        }, client)
        await Query({ text: "RELEASE SAVEPOINT kazamap_srid_uniform", expandSchema: false }, client)
        return rows?.[0]?.uniform ?? null
    } catch (e) {
        await _.swallow(() => Query({ text: "ROLLBACK TO SAVEPOINT kazamap_srid_uniform", expandSchema: false }, client))
        console.warn("[LAYER]", "could not check whether the geometry column has a single SRID; keeping the slower tile filter", (e as Error)?.message)
        return null
    }
}

/**
 * Heuristic for `cache_mode="auto"`: `direct` when the estimated row count exceeds the threshold, otherwise `cache`.
 */
export const resolveEffectiveStrategy = (cacheMode: CacheMode, rowEstimate: number | null): EffectiveStrategy => {
    if (cacheMode === "direct") { return "direct" }
    if (cacheMode === "cache") { return "cache" }
    const threshold = _.toNumber(process.env.AUTO_CACHE_ROW_THRESHOLD) || 100_000
    if (rowEstimate !== null && rowEstimate > threshold) { return "direct" }
    return "cache"
}

/**
 * Zero-downtime cache switch for `effective_strategy = "cache"` (atomic swap): writes a new randomly named table and returns its name.
 * The caller (finalizeLayerBuild) sets materialized_queries.cache_table_name to it in the same transaction and records the previous
 * generation's table to be dropped after a grace period (ScheduleCacheTableDrops). Tiles read by the recorded name, so they switch at COMMIT.
 * Tiles with old LayerMeta read the previous generation during the grace period (if stale metadata outlives it and reads a dropped table,
 * 42P01 makes GetTile in tile.ts reload the metadata from PG and retry once).
 * `CREATE TABLE AS` leaves no dependency on user tables.
 * The geometry column is transformed to 3857, stored as `geometry(Geometry, 3857)` and given a GiST index, so tiles need no transform
 * and the range filter uses the index (buildTileSql in tile.ts). Z and M are dropped with st_force2d after the transform:
 * `geometry(Geometry, 3857)` is XY only, so Z columns would fail with 22023, and everything reading cache tables (tiles, TilesWithData,
 * DataBbox, PMTiles) uses XY only (MVT is 2D). Column order follows the user's SQL.
 * columns: result column names (from probeQuery if it ran in the same transaction; otherwise taken with a LIMIT 0 query).
 * Rebuilds of the same layer are serialized (the per-layer lock in finalizeLayerBuild) so drops of the previous generation do not collide.
 * name: name of the table to create (when another connection creates it, in strict mode or with the render user, the name recorded in
 * cache_table_drops beforehand is passed; created when omitted).
 */
export const swapCacheTable = async (
    client: pgClient, layerId: string, sql: string, values: unknown[], geomColumn: string, columns?: string[], name?: string,
    /**
     * SECURITY (SQL): cache building in strict mode: a separate RW connection for writing, apart from client, which runs user SQL.
     * When given, the copy is "COPY TO on client (READ ONLY) -> empty table + COPY FROM on materialize" (copyMaterialize) instead of CTAS.
     * When omitted, CTAS on client.
     */
    materialize?: pgClient,
): Promise<string> => {
    // Created in the cache table schema. Only the name is returned; the caller records the schema with CacheSchemaName()
    const schema = escapeIdentifier(CacheSchemaName())
    const table = name ?? NewCacheTableName()
    const newTable = escapeIdentifier(table)

    try {
        const postgis = await PostgisSchema(client)
        const geom = escapeIdentifier(geomColumn)
        if (materialize) {
            // SECURITY (SQL): strict mode. CTAS runs user SQL read-write, so a VOLATILE function could write. Instead COPY TO on the READ ONLY
            // client (writes are rejected), then an empty table + COPY FROM on materialize (RW). User SQL is never planned or run on materialize.
            await copyMaterialize(client, materialize, schema, newTable, sql, values, geomColumn, postgis)
            await materialize.query(`CREATE INDEX ${escapeIdentifier(cacheIndexName(table))} ON ${schema}.${newTable} USING gist (${geom})`)
            await materialize.query(`ANALYZE ${schema}.${newTable}`)
            return table
        }
        const names = columns ?? (await client.query({ text: `SELECT * FROM (\n${sql}\n) AS t LIMIT 0`, values: values as any[], queryMode: "extended" } as pg.QueryConfig)).fields.map(f => f.name)
        const selectList = names.map(name => name === geomColumn
            ? `${postgis}.st_force2d(${postgis}.st_transform(t.${geom}, 3857))::${postgis}.geometry(Geometry, 3857) AS ${geom}`
            : `t.${escapeIdentifier(name)}`)
        await client.query({ text: `CREATE TABLE ${schema}.${newTable} AS SELECT ${selectList.join(", ")} FROM (\n${sql}\n) AS t`, values: values as any[], queryMode: "extended" } as pg.QueryConfig)
        await client.query(`CREATE INDEX ${escapeIdentifier(cacheIndexName(table))} ON ${schema}.${newTable} USING gist (${geom})`)
        await client.query(`ANALYZE ${schema}.${newTable}`)
        return table
    } catch (e) {
        throw await toLayerError(e, sql, values)
    }
}

/** OID of untyped literals ("unknown" in pg_catalog). CTAS turns unknown columns into text, so the COPY path does the same */
const UNKNOWN_OID = 705

/**
 * SECURITY (SQL): cache building in strict mode. User SQL runs as `COPY (...) TO STDOUT (FORMAT binary)` on the RO connection (roClient)
 * and is copied with `COPY ... FROM STDIN (FORMAT binary)` into an empty table on another, RW connection (rwClient).
 * - Writes are rejected by the READ ONLY roClient (VOLATILE writing functions and data-modifying CTEs too). CTAS ran them read-write.
 * - User SQL is never planned or run on rwClient: column definitions are built statically from roClient's describe (LIMIT 0) and
 *   format_type. CREATE TABLE AS ... WITH NO DATA on rwClient is not used, since constant folding could run a function falsely marked
 *   IMMUTABLE on the read-write side.
 * - geom is transformed to 2D 3857 and stored as geometry(Geometry, 3857), as with CTAS. unknown columns become text (so the COPY binary
 *   send function matches text too).
 * When changing: keep every statement that contains user SQL on roClient.
 */
const copyMaterialize = async (
    roClient: pgClient, rwClient: pgClient, schema: string, newTable: string, sql: string, values: unknown[], geomColumn: string, postgis: string,
): Promise<void> => {
    const geom = escapeIdentifier(geomColumn)
    // Columns and types are read on the RO connection (read only; even constant folding in LIMIT 0 cannot write under READ ONLY)
    const fields = (await roClient.query({ text: `SELECT * FROM (\n${sql}\n) AS t LIMIT 0`, values: values as any[], queryMode: "extended" } as pg.QueryConfig)).fields
    // Type names (format_type) of non-geometry columns; unknown is read as text
    const others = fields.filter(f => f.name !== geomColumn)
    // unnest(a, b) with several arrays is FROM-only syntax and cannot be a function call, so two single unnests are joined by ordinality
    const typeRows = others.length === 0 ? [] : (await roClient.query({
        text: `SELECT pg_catalog.format_type(o.oid, m.typmod) AS ft
               FROM pg_catalog.unnest($1::oid[]) WITH ORDINALITY AS o(oid, ord)
               JOIN pg_catalog.unnest($2::int[]) WITH ORDINALITY AS m(typmod, ord) ON o.ord = m.ord
               ORDER BY o.ord`,
        values: [others.map(f => f.dataTypeID), others.map(f => f.dataTypeModifier)],
    } as pg.QueryConfig)).rows as { ft: string }[]
    const typeOf = new Map(others.map((f, i) => [f.name, f.dataTypeID === UNKNOWN_OID ? "text" : typeRows[i].ft]))

    // SECURITY (SQL): COPY (simple protocol) cannot bind parameters, so $1..$n in user SQL are replaced with literals quoted by PG
    const literals = await inlineLiterals(roClient, values)
    const copySelect = fields.map(f => f.name === geomColumn
        ? `${postgis}.st_force2d(${postgis}.st_transform(t.${geom}, 3857))::${postgis}.geometry(Geometry, 3857) AS ${geom}`
        : f.dataTypeID === UNKNOWN_OID ? `t.${escapeIdentifier(f.name)}::text` : `t.${escapeIdentifier(f.name)}`).join(", ")
    const colDefs = fields.map(f => f.name === geomColumn
        ? `${geom} ${postgis}.geometry(Geometry, 3857)`
        : `${escapeIdentifier(f.name)} ${typeOf.get(f.name)}`).join(", ")

    // RW runs only static DDL and COPY FROM (never user SQL)
    await rwClient.query(`CREATE TABLE ${schema}.${newTable} (${colDefs})`)
    const copyToSql = `COPY (SELECT ${copySelect} FROM (\n${substituteParams(sql, literals)}\n) AS t) TO STDOUT (FORMAT binary)`
    await pipeline(
        roClient.query(copyTo(copyToSql)),
        rwClient.query(copyFrom(`COPY ${schema}.${newTable} FROM STDIN (FORMAT binary)`)),
    )
}

/**
 * SECURITY (SQL): builds the literals that replace $1..$n in user SQL for the COPY path. Values are quoted by PG on the RO connection
 * (quote_nullable($k::text)), never in JavaScript. node-pg sends values with OID 0 (untyped), so an untyped quoted literal gets its type
 * inferred from context, the same as when bound. NULL becomes 'NULL'.
 */
const inlineLiterals = async (client: pgClient, values: unknown[]): Promise<string[]> => {
    if (values.length === 0) { return [] }
    // node-pg sends $n with OID 0 (untyped), so ::text fixes the type (IS NULL alone leaves it undetermined: 42P08). quote_nullable turns NULL into 'NULL'
    const exprs = values.map((_v, i) => `pg_catalog.quote_nullable($${i + 1}::text) AS l${i}`)
    const res = await client.query({ text: `SELECT ${exprs.join(", ")}`, values: values as any[], queryMode: "extended" } as pg.QueryConfig)
    const row = res.rows[0] as Record<string, string>
    return values.map((_v, i) => row[`l${i}`])
}

/**
 * SECURITY (SQL): replaces the positional parameters $1..$n in user SQL with literals. As in PG's lexer, $n inside strings ('...', and
 * E'...' with backslash escapes), identifiers ("..."), dollar quotes ($tag$...$tag$) and comments (-- and nested slash-star) is left
 * alone. A $ followed by a digit is a positional parameter (dollar-quote tags cannot start with a digit). Out-of-range numbers stay
 * as they are (the caller validates). When changing: keep the lexing in step with PG's rules.
 */
const substituteParams = (sql: string, literals: string[]): string => {
    let out = ""
    let i = 0
    const n = sql.length
    while (i < n) {
        const c = sql[i]
        if (c === "'" || c === '"') {
            // E'...' / e'...' escape with backslashes (standard '...' does not; a doubled '' / "" does not close it)
            const eString = c === "'" && /(^|[^A-Za-z0-9_])[Ee]$/.test(out)
            out += c; i++
            while (i < n) {
                const ch = sql[i]
                if (eString && ch === "\\") { out += ch + (sql[i + 1] ?? ""); i += 2; continue }
                out += ch
                if (ch === c) {
                    if (sql[i + 1] === c) { out += sql[i + 1]; i += 2; continue }
                    i++; break
                }
                i++
            }
            continue
        }
        if (c === "-" && sql[i + 1] === "-") {
            while (i < n && sql[i] !== "\n") { out += sql[i]; i++ }
            continue
        }
        if (c === "/" && sql[i + 1] === "*") {
            out += "/*"; i += 2
            let depth = 1
            while (i < n && depth > 0) {
                if (sql[i] === "/" && sql[i + 1] === "*") { out += "/*"; i += 2; depth++; continue }
                if (sql[i] === "*" && sql[i + 1] === "/") { out += "*/"; i += 2; depth--; continue }
                out += sql[i]; i++
            }
            continue
        }
        if (c === "$") {
            const rest = sql.slice(i)
            // Dollar quote $tag$...$tag$ (tags start with a letter or _; the empty tag $$ too). A leading digit means a positional parameter
            const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest)
            if (tagMatch) {
                const tag = tagMatch[0]
                const end = sql.indexOf(tag, i + tag.length)
                if (end === -1) { out += sql.slice(i); i = n } else { out += sql.slice(i, end + tag.length); i = end + tag.length }
                continue
            }
            const numMatch = /^\$(\d+)/.exec(rest)
            if (numMatch) {
                const k = Number(numMatch[1])
                out += (k >= 1 && k <= literals.length) ? literals[k - 1] : numMatch[0]
                i += numMatch[0].length
                continue
            }
        }
        out += c; i++
    }
    return out
}

/**
 * Drops a leftover `tile_view_{id}` from older versions as its owner role (idempotent; the same shape as DropCacheTables). client is in a
 * transaction and called as the connection role (existence is checked as the connection role, so pg_role needs no USAGE on system_schema).
 */
export const dropLegacyTileView = async (client: pgClient, layerId: string): Promise<void> => {
    const ident = qualified(legacyTileViewName(layerId))
    const row = await First<{ owner: string }>(
        `SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner FROM pg_catalog.pg_class c
         WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass($1) AND c.relkind OPERATOR(pg_catalog.=) 'v'`,
        ident, client)
    if (!row) { return }
    await First(`SELECT pg_catalog.set_config('role', $1, true)`, row.owner, client)
    try {
        await client.query(`DROP VIEW IF EXISTS ${ident}`)
    } finally {
        await _.swallow(() => First(`SELECT pg_catalog.set_config('role', 'none', true)`, undefined, client))
    }
}

/**
 * Where tiles and PMTiles read their rows from.
 * - direct: the saved SQL as a subquery (`(\n<sql>\n)`). `$1..$n` bind sql_values, so tile parameters are numbered after them
 *   (from valuesCount + 1). No VIEW is created, so no dependency (pg_depend) on user tables remains.
 * - cache: the cache table (the random name in materialized_queries.cache_table_name)
 * SECURITY (role switching): with a pg_role, both are read inside withReadRole (the boundary "read with pg_role's privileges").
 */
export interface TileSource extends UserSqlContext {
    layerId: string
    strategy: EffectiveStrategy
    sql: string
    values: unknown[]
    /** Source table for cache (materialized_queries.cache_table_name). null for direct */
    cacheTable: string | null
    /** Schema of the cache source (materialized_queries.cache_table_schema; null means system_schema) */
    cacheSchema: string | null
    /** Random value per layer creation (map_configs.epoch; tells a recreated layer with the same layer_id from the previous one) */
    epoch: string
    /** Simplification (map_configs.simplify; null is the default). "coverage" works only with GEOS 3.12 or later (coverageSimplifyFor in tile.ts) */
    simplify: SimplifyMode | null
    /** Columns for polygon label points (map_configs.label_columns; null: no point layer; buildTileSql in tile.ts) */
    labelColumns: string[] | null
    /** Columns put in tiles (map_configs.columns; null means all; tileShapeOf in tile.ts) */
    columns: string[] | null
    /**
     * The SRID when every geometry is known to have it (map_configs.srid when map_configs.srid_uniform is true). Lets the tile range
     * filter use GiST even without a type modifier (resolveGeomShape in tile.ts). A type modifier wins when present.
     */
    uniformSrid: number | null
}

/**
 * Role and search_path for running user SQL (pg_role / search_path of map_configs).
 * pgRole: null means the connection role. searchPath: null means the connection default (layers saved before search_path was stored).
 */
export interface UserSqlContext {
    pgRole: string | null
    searchPath: string[] | null
}

/** Expression for the FROM clause (the caller adds the alias). The trailing newline for direct keeps a final `--` comment in the SQL from swallowing the closing parenthesis */
export const tileSourceFrom = (source: TileSource): string => {
    if (source.strategy === "direct") { return `(\n${source.sql}\n)` }
    if (!source.cacheTable) { throw new LayerError("system_error", 500, "cache table is not recorded") }
    return CacheTableIdent({ schema: source.cacheSchema, name: source.cacheTable })
}

/** sql_values are bound only for direct (cache runs no user SQL) */
export const tileSourceValues = (source: TileSource): unknown[] => source.strategy === "direct" ? source.values : []

/**
 * SECURITY (role switching): how the connection for user SQL is chosen. tile-server runs standalone, so its own db.yaml holds
 * `sql_mode: strict` and `roles` (the same shape as the API). A pair of "which connection (via)" and "whether to SET LOCAL ROLE (setRole)":
 * - via "login" (setRole): strict mode with connection details for the pg_role -> that login connection. User code (RLS, functions in
 *   views and so on) can RESET ROLE only back to the login role
 * - via "render" (setRole): simple mode with a render user (`render`) in db.yaml and a layer with a pg_role -> SET LOCAL ROLE from the
 *   render user's connection. User code can RESET ROLE only back to the render user (which owns no tile-server schema)
 * - via "meta": simple mode without a render user, with an unusable render user (renderUnusable), or a layer without a pg_role ->
 *   tile-server's connection. With a pg_role it does SET LOCAL ROLE (pg_role is not a boundary there); otherwise the connection user.
 * Strict mode ignores the render user. Strict mode without a pg_role (including tile-server's connection user itself) gives
 * 403 role_required, and a pg_role without connection details gives 403 role_not_configured (never falls back to SET ROLE).
 * `role_mode: ignore` in db.yaml: pg_role is ignored (no setRole); "render" if the render user is usable, otherwise "meta" (the connection user).
 * When changing: strict mode must never run user SQL on tile-server's own connection.
 */
interface UserSqlConnection {
    via: "meta" | "render" | "login"
    setRole: boolean
}

const userSqlConnection = (pgRole: string | null): UserSqlConnection => {
    const strict = GetSqlMode() === "strict"
    const roleModeError = RoleModeError()
    if (roleModeError) { throw new LayerError("invalid_config", 503, roleModeError) }
    // SECURITY (authentication): strict mode without a key lets callers choose the pg_role and breaks the boundary. Blocked unless allow_keyless_strict: true
    const keylessStrictError = KeylessStrictError()
    if (keylessStrictError) { throw new LayerError("invalid_config", 503, keylessStrictError) }
    // SECURITY (authentication): in strict mode the key is the admin, so a weak or example key can be guessed or reused and breaks the
    // boundary. Blocked unless allow_weak_key: true
    const weakKeyError = WeakKeyStrictError()
    if (weakKeyError) { throw new LayerError("invalid_config", 503, weakKeyError) }
    // SECURITY (connection choice): role_mode: ignore does not look at layer pg_roles (it runs as the configured user, like the old tile server).
    // With a render user, even layers without a pg_role run on the render connection (unlike switch, where they go to meta): with ignore,
    // granting the render user the SELECTs it needs is the operator's job, as with the old server's DB user. An unusable render user
    // (cannot log in) still falls back to meta.
    if (GetRoleMode() === "ignore") { return { via: renderLoginUsable() ? "render" : "meta", setRole: false } }
    // SECURITY (authorization): strict mode never runs user SQL as the connection user itself (no role). The API does not create
    // role-less layers in strict mode (403 role_required). Existing role-less layers (made by someone without a pg_role) get
    // 403 role_required for tiles and rebuilds until saved again with a role, so user SQL never runs with tile-server's privileges.
    if (strict) {
        if (!pgRole || (pgRole === GetConnectionUser() && !HasRoleConnection(pgRole))) {
            throw new LayerError("role_required", 403, "strict mode needs a DB role for every layer (save the layer again with a role)")
        }
        if (HasRoleConnection(pgRole)) { return { via: "login", setRole: true } }
        throw new LayerError("role_not_configured", 403, `no login connection is configured for the DB role "${pgRole}" (db.yaml roles)`)
    }
    // SECURITY (connection choice): in simple mode with a render user, a layer with a pg_role runs on the render connection. The same
    // when the pg_role is tile-server's connection user itself (the kazamap_app name the API sends when one user is shared): SET LOCAL
    // ROLE from the render connection. An unusable render user (renderUnusable) and layers without a pg_role run on tile-server's
    // connection (simple mode puts rendering the map first).
    return { via: renderUsable(pgRole) ? "render" : "meta", setRole: !!pgRole }
}

/**
 * SECURITY (connection choice): states where the render user cannot be used. Simple mode puts "it renders" first, so instead of an error
 * user SQL runs on tile-server's connection (meta) as before, and the missing protection is reported with [SECURITY]:
 * - all: the render user cannot log in (the startup check, warnRenderUserLogin in db_startup.ts, or an authentication failure when borrowing)
 * - roles: pg_roles the render user cannot SET ROLE to (the startup check warnRenderUserLayers, or 42501 while applying settings).
 *   Only layers of those pg_roles run on meta (layers of users without a role in a shared-user setup, the kazamap_app name, land here
 *   too unless granted)
 * Without a user in `render` (or with an empty key) it is meta without remembering anything.
 * Layers without a pg_role (only when tile-server is used without the API; the API always sets one) also run on meta even with a
 * render user: running them as the render user itself would fail with 422 on tables it has no SELECT on, inside the user's SQL, which
 * cannot be known beforehand. Those layers have no protection (the startup check reports it with [SECURITY]; give them a pg_role to protect them).
 * What is remembered is dropped when the startup check runs again (WarnDbSetup at startup and after switching the connection);
 * after fixing GRANTs or passwords, restart tile-server.
 */
// SECURITY (tenant isolation): kept per tenant context, so one tenant's render user failing to log in never moves other tenants' user SQL
// off their render user onto tile-server's connection. Recreated when the connection generation changes (TenantLocal; WarnDbSetup learns
// the new target again).
const renderUnusableOf = TenantLocal(() => ({ all: false, roles: new Set<string>() }))

/** Whether the render user can log in (`render` has a user and no login failure is remembered) */
const renderLoginUsable = (): boolean => HasRenderConnection() && !!RenderConnectionUser() && !renderUnusableOf().all

const renderUsable = (pgRole: string | null): boolean => !!pgRole && renderLoginUsable() && !renderUnusableOf().roles.has(pgRole)

/** Whether the current tenant accepts management requests without a key (default: env TILE_SERVER_AUTH=none; tenants: auth: none in servers.yaml) */
const keylessTenant = (): boolean => {
    const mark = TenantMark()
    return mark ? TenantOf(mark.slice(1))?.auth === "none" : AuthMode() === "none"
}

/**
 * Whether user SQL that should use the render user has fallen back to meta because it was remembered as unusable (cannot log in, or
 * cannot SET ROLE to that pg_role). Layers without a pg_role (switch) are meta from the start and are not counted.
 */
const renderFallenBack = (pgRole: string | null): boolean => {
    if (!HasRenderConnection() || !RenderConnectionUser()) { return false }
    if (IgnoresPgRole()) { return renderUnusableOf().all }
    return !!pgRole && (renderUnusableOf().all || renderUnusableOf().roles.has(pgRole))
}

/**
 * SECURITY (role switching): for keyless requests on a keyless setup (auth: none), and jobs queued from them (request_auth.ts), layer
 * creation and rebuilds (withLayerSql) do not fall back to meta (tile-server's connection, the owner's privileges) when the render user
 * is unusable; they answer 503 `render_user_unavailable` instead. Requests that sent a key still fall back. Falling back would silently
 * let anyone run SQL with the owner's privileges, for example after a missed password rotation, with only a single [SECURITY] notice.
 * Tile serving (withReadRole) still falls back (simple mode puts rendering the map first).
 */
const assertNoKeylessFallback = (pgRole: string | null): void => {
    if (GetSqlMode() === "strict" || !IsKeylessRequest() || !keylessTenant() || !renderFallenBack(pgRole)) { return }
    throw new LayerError("render_user_unavailable", 503,
        `the render user (${ConfigLabel()} render) cannot be used, and this tile server accepts management requests without a key; fix the render user and restart tile-server`)
}

/**
 * A bad role_mode setting (unknown value, or combined with strict mode). Returns the message (English; for the log and the 503 message),
 * or undefined. Strict mode relies on pg_role login connections, so it cannot be combined with ignore (either way would not do what was written).
 */
export const RoleModeError = (): string | undefined => {
    const mode = GetRoleMode()
    if (!mode) { return `${ConfigLabel()} role_mode must be "switch" or "ignore"` }
    if (mode === "ignore" && GetSqlMode() === "strict") { return `${ConfigLabel()} role_mode: ignore cannot be combined with sql_mode: strict` }
    return undefined
}

/**
 * SECURITY (authentication): strict mode accepting management requests without a key. Strict mode uses pg_role as the boundary, but
 * without a key (env TILE_SERVER_AUTH=none, or a tenant's auth: none) any caller can create a layer with any pg_role and get values only
 * that role can read into tiles. Blocked by default (layers and tiles answer 503 invalid_config). Passes only when the server admin sets
 * allow_keyless_strict: true in db.yaml or the tenant's db (at their own risk; env cannot lift it). Serve-only mode is not checked: it has
 * no management endpoints and only serves existing layers with the pg_role they were saved with (the risk is in layer creation).
 * Returns the message (English; for the log and the 503 message), or undefined.
 */
export const KeylessStrictError = (): string | undefined => {
    if (GetSqlMode() === "strict" && keylessTenant() && !IsServeMode() && !AllowsKeylessStrict()) {
        return `${ConfigLabel()} sql_mode: strict accepts management requests without a key (${keylessAuthLabel()}), so any caller can choose a layer's DB role and the pg_role boundary does not hold. `
            + `Set a key, or set ${ConfigLabel()} allow_keyless_strict: true to accept this at your own risk`
    }
    return undefined
}

/** Name of the current tenant's keyless setting, for error messages (default: env; tenants: auth in servers.yaml) */
const keylessAuthLabel = (): string => TenantMark() ? `${ConfigLabel()} auth: none` : "TILE_SERVER_AUTH=none"

/**
 * SECURITY (authentication): a weak shared key (TILE_SERVER_API_KEY) in strict mode. The key is the admin, so with fewer than 32
 * characters or the example value (change-me-...) anyone can guess or reuse it, call management endpoints, create a layer with any
 * pg_role and read values only that role can read through anonymous /tiles (as with a missing key). Blocked by default (layers and tiles
 * answer 503 invalid_config). Only env TILE_SERVER_API_KEY (the default tenant, which holds the plaintext) is checked: tenants hold only
 * api_key_sha256 and their length or example value cannot be checked (excluded via TenantMark). Keyless setups (auth: none) are covered
 * by KeylessStrictError (no key boundary). An empty key is not checked either (AuthGateway always answers 401, so management never passes).
 * Serve-only mode has no management endpoints. Passes only when the server admin sets allow_weak_key: true in db.yaml (at their own risk;
 * env cannot lift it). Returns the message (English; for the log and the 503 message), or undefined.
 */
export const WeakKeyStrictError = (): string | undefined => {
    if (GetSqlMode() === "strict" && !TenantMark() && AuthMode() === "key" && !IsServeMode()
        && !AllowsWeakKey() && IsWeakTileServerApiKey(TileServerApiKey())) {
        return "TILE_SERVER_API_KEY is weak (shorter than 32 characters, or the example value), but in strict mode the key is the admin boundary, "
            + "so anyone who guesses it can choose a layer's DB role and read owner-role values through anonymous /tiles. "
            + "Use a long random value (openssl rand -hex 32), or set allow_weak_key: true in db.yaml to accept this at your own risk"
    }
    return undefined
}

/**
 * SECURITY (authentication): whether management requests are accepted without a key (returned to the API as keyless by GET /connection).
 * Then the key is no boundary and callers can choose any pg_role even in strict mode. An API in strict mode treats such a tile server as
 * loose and stops new writes. false in serve-only mode (no management endpoints).
 */
export const KeylessManagement = (): boolean => keylessTenant() && !IsServeMode()

/** Whether layer pg_roles are ignored (role_mode: ignore in db.yaml) */
export const IgnoresPgRole = (): boolean => GetRoleMode() === "ignore"

/** Forgets the remembered "render user unusable" states (at the start of the startup check) */
export const ResetRenderFallback = () => {
    renderUnusableOf().all = false
    renderUnusableOf().roles.clear()
}

/**
 * Clears "the render user cannot log in" (when a temporary failure at the startup check later connects; retryRenderUserLogin in
 * db_startup.ts). Entries for pg_roles it cannot SET ROLE to stay.
 */
export const RestoreRenderLogin = () => { renderUnusableOf().all = false }

/**
 * Remembers that the render user cannot be used (pgRole null means it cannot log in, so for everything). With reason, the first time
 * is reported with [SECURITY] (the startup check writes its own message and passes none).
 */
export const FallBackFromRender = (pgRole: string | null, reason?: string) => {
    const known = pgRole ? renderUnusableOf().roles.has(pgRole) : renderUnusableOf().all
    if (pgRole) { renderUnusableOf().roles.add(pgRole) } else { renderUnusableOf().all = true }
    if (!known && reason) {
        console.warn("[SECURITY]", `the render user (${ConfigLabel()} render) cannot be used${pgRole ? ` for layers of the DB role "${pgRole}"` : ""}: ${reason}. `
            + "User SQL runs on tile-server's own connection as before (the render user does not protect it). Fix it and restart tile-server.")
    }
}

/**
 * SECURITY (role switching): `role_login: true`, sent by an API in strict mode (POST / PATCH /layers): throws 403 if this layer's pg_role
 * cannot run on a login connection. When only tile-server is still in simple mode (sql_mode differs between the API and tile-server),
 * user code could go back to tile-server's connection role; this stops it when the layer is created. Simple mode without a role passes
 * (strict mode without a role gets 403 role_required from userSqlConnection). Simple mode stays 403 even with a render user: it reaches
 * every pg_role, so it is no substitute for a login connection.
 */
export const RequireRoleLogin = (pgRole: string | null | undefined) => {
    // role_mode: ignore never uses login connections (the API is strict and tile-server ignores roles; stopped at creation)
    if (IgnoresPgRole()) { throw new LayerError("role_not_configured", 403, "the tile server ignores DB roles (db.yaml role_mode: ignore)") }
    const conn = userSqlConnection(pgRole ?? null)
    if (conn.via !== "login" && conn.setRole) {
        throw new LayerError("role_not_configured", 403, "the tile server is not in strict mode (db.yaml sql_mode: strict and roles)")
    }
}

/** Login connection of a pg_role (BEGIN already sent). Connection details were checked by userSqlConnection */
const roleLoginClient = async (pgRole: string): Promise<pg.PoolClient> => {
    const client = await RoleClient(pgRole, true)
    if (!client) { throw new LayerError("role_not_configured", 403, `no login connection is configured for the DB role "${pgRole}"`) }
    return client
}

/** A connection for user SQL separate from tile-server's (meta), with BEGIN sent: the login connection in strict mode, or the render user's in simple mode */
const separateSqlClient = (via: "render" | "login", pgRole: string | null): Promise<pg.PoolClient> =>
    via === "login" ? roleLoginClient(pgRole!) : RenderClient(true)

type UserSqlSettings = Parameters<typeof applyUserSqlSettings>[1]

/**
 * SECURITY (connection choice): borrows the separate connection and applies the settings that precede user SQL. If the render connection
 * is unusable, remembers it and returns null (the caller runs on tile-server's connection; renderUnusable). Only two failures count:
 * an authentication failure when borrowing (SQLSTATE 28: wrong password, NOLOGIN, pg_hba) and 42501 from the settings statement
 * (the render user cannot SET ROLE to the pg_role). Both happen before user SQL runs, so retrying never runs it twice.
 * Other failures (unreachable, pool timeout and so on) are thrown, so a temporary failure never drops the protection.
 * Strict mode login connections never fall back (they throw).
 */
const openSeparateSql = async (conn: UserSqlConnection & { via: "render" | "login" }, pgRole: string | null, settings: UserSqlSettings): Promise<pg.PoolClient | null> => {
    let client: pg.PoolClient
    try {
        client = await separateSqlClient(conn.via, pgRole)
    } catch (e) {
        if (conn.via !== "render" || !(PgErrorCode(e) ?? "").startsWith("28")) { throw e }
        FallBackFromRender(null, (e as Error)?.message)
        return null
    }
    try {
        await applyUserSqlSettings(client, settings)
        return client
    } catch (e) {
        await RollbackAndRelease(client)
        if (conn.via !== "render" || !pgRole || !conn.setRole || PgErrorCode(e) !== "42501") { throw e }
        FallBackFromRender(pgRole, "the render user cannot SET ROLE to it")
        return null
    }
}

/**
 * SECURITY (role switching): applies the settings that precede user SQL (statement_timeout -> search_path -> role) in one statement, in
 * this order (one round trip instead of one per setting). Each is set_config(..., true) (the same as SET LOCAL) with bound values (never put
 * into the SQL text). PG does not guarantee the evaluation order of the select list, but all of them can be changed by anyone, and changing
 * role first does not affect whether search_path or the timeout can be changed, so nothing depends on the order. If one fails the whole
 * statement fails and the transaction is aborted (the caller rolls back).
 * - statementTimeoutMs: applies to statements after this one. undefined sets nothing (the connection's statement_timeout_sec from db.yaml
 *   stays); 0 means no limit (seed; also lifts the db.yaml value). When set, node-pg's query_timeout is extended by the same amount
 *   (ExtendQueryTimeout; none for 0)
 * - searchPath: null means the connection default (SearchPathConfigValue; the same as SET LOCAL search_path TO DEFAULT)
 * - role: not set when null (stays the connection role)
 * - readOnly: turns transaction_read_only on (strict mode reads; user SQL is a single read-only statement). It can be turned on at any
 *   time, but turned off only before the first query (PG answers "transaction read-write mode must be set before any query"), so user SQL
 *   running after this statement cannot lift it (confirmed on a real server).
 * When changing: keep values bound and keep readOnly in the same statement, before any user SQL.
 */
const applyUserSqlSettings = async (
    client: pgClient, { statementTimeoutMs, searchPath, role, readOnly = false }: { statementTimeoutMs?: number, searchPath: string[] | null, role: string | null, readOnly?: boolean },
): Promise<void> => {
    const settings: Array<[string, string | null]> = []
    if (!_.isNil(statementTimeoutMs)) {
        settings.push(["statement_timeout", `${statementTimeoutMs}ms`])
        ExtendQueryTimeout(client, statementTimeoutMs)
    }
    settings.push(["search_path", SearchPathConfigValue(searchPath)])
    if (role) { settings.push(["role", role]) }
    if (readOnly) { settings.push(["transaction_read_only", "on"]) }
    await First(`SELECT ${settings.map(([name], i) => `pg_catalog.set_config('${name}', $${i + 1}, true)`).join(", ")}`, settings.map(([, v]) => v), client)
}

/**
 * SECURITY (role switching): the role used to read user data when building tiles and PMTiles.
 * Simple mode: on a pool connection, BEGIN -> set_config('role', pg_role, true) (= SET LOCAL ROLE) -> fn -> ROLLBACK (read only).
 *   With a render user (`render`) in db.yaml and a layer with a pg_role, the same happens on a connection from the render user's pool
 *   instead of tile-server's shared pool. User code can RESET ROLE only back to the render user.
 * Strict mode: on the pg_role's login connection, BEGIN -> set_config('role', pg_role, true) -> fn -> ROLLBACK.
 *   Even when the login role has another name (user in roles), privileges are aligned to pg_role (the login role must be a member that
 *   can SET to it). User code can RESET ROLE only back to the login role.
 * Without a pg_role it stays the connection role (tile-server's connection even with a render user; see renderUnusable). Functions run
 * with pg_role's privileges too (with a VIEW owned by pg_role, functions inside it would run with the reader's privileges).
 * Reading a cache table is the same (its owner pg_role can add RLS policies to it, so user code can run even on tables kazamap built).
 * search_path is the order saved with the layer (the connection default if none).
 * SECURITY (search_path): applyUserSqlSettings binds the order as a set_config value (never put into the SQL text). The order is validated
 * on save (NormalizeSearchPath in CreateLayer / UpdateLayer). SQL kazamap adds around user SQL is schema-qualified.
 */
export const withReadRole = async <T>(
    ctx: UserSqlContext, fn: (client: pgClient) => Promise<T>, { statementTimeoutMs }: { statementTimeoutMs?: number } = {},
): Promise<T> => {
    const conn = userSqlConnection(ctx.pgRole)
    const settings = (via: UserSqlConnection["via"]): UserSqlSettings =>
        ({ statementTimeoutMs, searchPath: ctx.searchPath, role: conn.setRole ? ctx.pgRole : null, readOnly: via === "login" })
    // null when the render connection is unusable (then tile-server's connection is used; openSeparateSql)
    const separate = conn.via === "meta" ? null : await openSeparateSql({ ...conn, via: conn.via }, ctx.pgRole, settings(conn.via))
    const client = separate ?? await Client(true)
    try {
        // The tile time limit is set only when configured (TILE_STATEMENT_TIMEOUT_MS; none by default, so heavy tiles still render). One
        // statement runs in one Execute, so set_config('statement_timeout', ...) evaluated inside user SQL cannot lift that statement's limit
        // (that only matters when Execute is split).
        // direct runs user SQL as is, so search_path is the user's (kazamap's own connection uses only pg_catalog, pg_temp).
        // Strict mode runs READ ONLY (user SQL is read only). Simple mode is not a boundary, so it is not set (keeping freedom in an
        // environment protected from outside).
        if (!separate) { await applyUserSqlSettings(client, settings("meta")) }
        return await fn(client)
    } finally {
        // Never hand a connection with SET LOCAL ROLE / search_path left over to the next user (it is discarded if ROLLBACK fails)
        await RollbackAndRelease(client)
    }
}

/**
 * SECURITY (role switching): runs DDL in which no user code runs (dropping old-version VIEWs, renaming cache tables) as pg_role during
 * layer create, update and delete. Anything that runs user SQL (probe, cache table builds) uses withLayerSql. Reads and writes of system
 * tables such as map_configs stay with the connection role (pg_role needs no write access to kazamap_tile).
 * - set_config('role', $1, true) is the same as SET LOCAL ROLE (the role is a bound parameter, so no string is built)
 * - If fn fails with a PG error the transaction is aborted and the resetting set_config fails too. The caller rolls back
 *   (SET LOCAL is undone with it), so that failure is swallowed
 * - search_path is the order saved with the layer (as in withReadRole); after fn it goes back to kazamap's search_path
 * Assumes the connection role can SET ROLE to pg_role. pg_role needs only USAGE / CREATE on the cache table schema (CacheSchemaName).
 */
export const withLayerRole = async <T>(
    client: pgClient, ctx: UserSqlContext, fn: () => Promise<T>, { statementTimeoutMs }: { statementTimeoutMs?: number } = {},
): Promise<T> => {
    // User SQL runs here, so search_path is the user's (kazamap's search_path is restored afterwards).
    // statementTimeoutMs is set_config(..., true), so it stays until the transaction ends (seed snapshots; not reset)
    await applyUserSqlSettings(client, { statementTimeoutMs, searchPath: ctx.searchPath, role: ctx.pgRole })
    try {
        return await fn()
    } finally {
        if (ctx.pgRole) { await _.swallow(() => First(`SELECT pg_catalog.set_config('role', 'none', true)`, undefined, client)) }
        await _.swallow(() => UseSystemSearchPath(client))
    }
}

/**
 * SECURITY (role switching): runs layer work that runs user SQL (probe, cache table builds) as pg_role. fn receives the connection to use
 * and the kind of connection actually used (via: "meta" is the caller's transaction, the others are separate connections). Tables a separate
 * connection will COMMIT are recorded as scheduled for dropping before they are created, and dropped if recording fails. Whether a build
 * used a login connection (built_with_login) is decided from the via passed to fn, never looked up from settings again: the render
 * connection may turn out unusable right before running and be replaced by tile-server's connection (openSeparateSql), so a fresh lookup
 * could disagree with the connection actually used.
 * - Simple mode without a render user: same as withLayerRole on client (the caller's transaction): SET LOCAL ROLE -> fn -> reset
 * - On a separate connection: the pg_role's login connection in strict mode, or the render user's connection in simple mode with one.
 *   BEGIN -> search_path -> set_config('role', pg_role, true) -> fn.
 *   Created tables are owned by pg_role (DROP and GC SET ROLE to the owner from tile-server's connection; layers without a pg_role never
 *   run on a separate connection).
 *   With persist, that connection COMMITs after fn (cache tables). The caller's transaction (materialized_queries, map_configs) COMMITs
 *   after that (READ COMMITTED, so its later statements see the committed table). Without persist it rolls back (probe).
 *   client's idle limit is lifted so the caller's transaction is not cut while it waits (the limits of the running connection still apply).
 */
export const withLayerSql = async <T>(
    client: pgClient, ctx: UserSqlContext, fn: (client: pgClient, via: UserSqlConnection["via"], materialize?: pgClient) => Promise<T>,
    { persist = false, statementTimeoutMs }: { persist?: boolean; statementTimeoutMs?: number } = {},
): Promise<T> => {
    const conn = userSqlConnection(ctx.pgRole)
    // role_mode: ignore (no setRole) does not SET ROLE on the meta path either (withLayerRole switches to ctx's pg_role, so it is removed)
    const metaCtx: UserSqlContext = conn.setRole ? ctx : { ...ctx, pgRole: null }
    if (conn.via === "meta") {
        assertNoKeylessFallback(ctx.pgRole)
        return withLayerRole(client, metaCtx, () => fn(client, "meta"), { statementTimeoutMs })
    }
    // SECURITY (SQL): strict mode always runs user SQL READ ONLY (probe and cache builds alike). With persist (CTAS) read-write, a
    // VOLATILE writing function in user SQL could write with pg_role's privileges during a cache build. separate stays READ ONLY even with
    // persist, and writes are COPYed to a separate RW connection (materialize; copyMaterialize). Simple mode (render connection) is not a
    // boundary, so it is not set (as in withReadRole). When changing: never run user SQL on a read-write connection in strict mode.
    const separate = await openSeparateSql({ ...conn, via: conn.via }, ctx.pgRole, {
        statementTimeoutMs, searchPath: ctx.searchPath, role: conn.setRole ? ctx.pgRole : null, readOnly: conn.via === "login",
    })
    // Render connection unusable (openSeparateSql): run in the caller's transaction as before (keyless setups answer 503 instead)
    if (!separate) {
        assertNoKeylessFallback(ctx.pgRole)
        return withLayerRole(client, metaCtx, () => fn(client, "meta"), { statementTimeoutMs })
    }
    // Only strict mode cache builds (persist) borrow a second, RW connection that fills the empty table (materialize). In simple mode
    // separate itself is read-write, so persist works as before (separate COMMITs too). Role pools default to the main pool size
    // (UseBasePoolMaxForRoles), so two connections do not exhaust them.
    let materialize: pg.PoolClient | null = null
    try {
        if (persist && conn.via === "login") {
            materialize = await roleLoginClient(ctx.pgRole!)
            // materialize never runs user SQL (only CREATE / COPY FROM / INDEX / ANALYZE), so it is not READ ONLY. The owner is set to pg_role
            await applyUserSqlSettings(materialize, { statementTimeoutMs, searchPath: ctx.searchPath, role: ctx.pgRole })
        }
        // The caller's transaction stays idle while statements run on the other connection, so its idle limit is lifted (the limits of
        // the running connection still apply). The same for probe (no persist): it could be cut while waiting for a slow SQL's first row,
        // and the later INSERT would fail.
        await First(`SELECT pg_catalog.set_config('idle_in_transaction_session_timeout', '0', true)`, undefined, client)
        const result = await fn(separate, conn.via, materialize ?? undefined)
        // With persist, COMMIT the created table: on materialize for the COPY path, otherwise on separate
        if (persist) { await (materialize ?? separate).query("COMMIT") }
        return result
    } finally {
        // SECURITY (SQL): after COMMIT, ROLLBACK only warns. Session advisory locks are released and session settings user SQL changed
        // with set_config(..., false) are reset with RESET ALL; with persist they would survive the COMMIT and affect the next user of the pool.
        if (materialize) { await RollbackAndRelease(materialize) }
        await RollbackAndRelease(separate)
    }
}

/** Load of the pool withReadRole borrows from for this layer (the role's pool for strict login connections, the render pool with a render user). seed uses it to leave room for serving */
export const ReadPoolStats = (ctx: UserSqlContext): ReturnType<typeof PoolStats> => {
    const { via } = userSqlConnection(ctx.pgRole)
    return via === "login" ? PoolStats(ctx.pgRole) : via === "render" ? RenderPoolStats() : PoolStats()
}

/**
 * Whether user SQL runs on the pg_role's login connection (strict mode). Used for materialized_queries.built_with_login and to decide
 * whether strict mode may serve a build. Render connections do not count: the render user reaches every pg_role, so builds made with it
 * are rebuilt after switching to strict mode.
 */
export const UsesRoleLogin = (pgRole: string | null | undefined): boolean => userSqlConnection(pgRole ?? null).via === "login"

/**
 * SECURITY (authorization): whether tiles of layers with this role may be served (LayerError 403 in strict mode for a role missing from roles,
 * or no role). Called before reading caches (LocalFS, memory), so old contents of layers skipped by the strict mode startup rebuild, or of
 * earlier role-less layers, are never returned from the cache instead of 403. Looks only at settings; no DB query.
 */
export const AssertServableRole = (pgRole: string | null | undefined): void => { userSqlConnection(pgRole ?? null) }

/**
 * Whether a layer cannot be served in strict mode for lack of a role (tiles and rebuilds answer 403 role_required; layers made earlier by
 * someone without a pg_role). Used for the layer row's `role_required` flag, from which the API asks the user to choose a role and save again.
 * pg_roles missing from roles (role_not_configured) are an admin configuration problem and are not included.
 */
export const RoleRequired = (pgRole: string | null | undefined): boolean => unservableReason(pgRole) === "role_required"

/**
 * Whether a layer cannot be served in strict mode because its pg_role has no login connection (tiles and rebuilds answer
 * 403 role_not_configured). The layer row's `role_not_configured` flag. When a layer with no recorded role (made by someone without one)
 * has this, the API shows the same "choose a role and save again" as for RoleRequired: with separate DB users for the API and tile-server,
 * such a layer's pg_role is the API's connection user, not tile-server's, so RoleRequired would not be set.
 */
export const RoleNotConfigured = (pgRole: string | null | undefined): boolean => unservableReason(pgRole) === "role_not_configured"

const unservableReason = (pgRole: string | null | undefined): string | undefined => {
    try {
        userSqlConnection(pgRole ?? null)
        return undefined
    } catch (e) {
        return e instanceof LayerError ? e.reason : undefined
    }
}

/**
 * Drops cache tables as their owner role (skipped if missing; idempotent). client is in a transaction and called as the connection role.
 * The owner is the pg_role at build time (after a PATCH changes pg_role, previous generations still belong to the previous role). Whether
 * SET ROLE works depends on the session user (connection role) being a member, so any role it could switch to at build time still works.
 * Switches back to the connection role afterwards.
 * SECURITY (irreversible delete): tables are only those kazamap recorded (cache_table_schema and cache_table_name of materialized_queries,
 * and the old fixed names). When changing: never drop names that did not come from these records.
 */
export const DropCacheTables = async (client: pgClient, tables: Array<CacheTableRef | null | undefined>): Promise<void> => {
    const idents = _.uniq(tables.filter((t): t is CacheTableRef => !!t?.name).map(CacheTableIdent))
    for (const ident of idents) {
        const row = await First<{ owner: string }>(
            `SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner FROM pg_catalog.pg_class c
             WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass($1) AND c.relkind OPERATOR(pg_catalog.=) 'r'`,
            ident, client)
        if (!row) { continue }
        await First(`SELECT pg_catalog.set_config('role', $1, true)`, row.owner, client)
        try {
            await client.query(`DROP TABLE IF EXISTS ${ident}`)
        } finally {
            await _.swallow(() => First(`SELECT pg_catalog.set_config('role', 'none', true)`, undefined, client))
        }
    }
}

/** Grace period before scheduled cache table drops: the longest time stale LayerMeta can survive (Redis expiry plus in-process expiry) plus 5 minutes */
// Metadata copied to memory during the Redis expiry (L) can stay for another LAYER_META_LOCAL_TTL_SECONDS (Ll), so stale metadata can survive
// up to L + Ll. Every process must use the same values.
export const CacheDropGraceSeconds = (): number => LayerMetaTtlSeconds() + LayerMetaLocalTtlSeconds() + 300

/** How long GC waits before dropping a cache table recorded before a separate connection built it (strict mode, render user; rebuilds and seed snapshots), in case recording the build failed and the table was left behind */
export const PENDING_BUILD_DROP_SECONDS = 24 * 60 * 60

/** Removes a name recorded before building (put into ScheduleCacheTableDrops with PENDING_BUILD_DROP_SECONDS) once the build is recorded (in the same transaction as the record) */
export const ForgetPendingCacheTable = async (client: pgClient, table: CacheTableRef): Promise<void> => {
    await Query({
        text: `DELETE FROM $T{cache_table_drops} WHERE table_name = $1 AND table_schema IS NOT DISTINCT FROM $2`,
        values: [table.name, table.schema],
    }, client)
}

/**
 * SECURITY (SQL, cache tables): records cache tables to be dropped after a grace period. Previous generations of a rebuild, tables of
 * deleted layers and released held tables are not dropped on the spot: another pg_role with CREATE on the cache table schema could take
 * the freed name, and a tile still reading with stale LayerMeta would then read that table with the layer owner's role instead of getting
 * 42P01. GC (dropScheduledCacheTables in gc.ts) drops them after the grace period (CacheDropGraceSeconds).
 * With client undefined, the record is written in its own transaction (committed at once). Tables stale metadata may reference are dropped
 * this way. Tables no metadata refers to (seed snapshots, new tables whose recording failed) may be dropped at once with DropCacheTables.
 */
export const ScheduleCacheTableDrops = async (client: pgClient | undefined, tables: Array<CacheTableRef | null | undefined>, graceSeconds = CacheDropGraceSeconds()): Promise<void> => {
    const refs = _.uniqBy(tables.filter((t): t is CacheTableRef => !!t?.name), t => `${t.schema ?? ""}.${t.name}`)
    if (_.isEmpty(refs)) { return }
    await Query({
        text: `INSERT INTO $T{cache_table_drops} (table_schema, table_name, drop_after)
               SELECT s, n, pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => $3::float8)
               FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[])) AS t(s, n)`,
        values: [refs.map(t => t.schema), refs.map(t => t.name), graceSeconds],
    }, client)
}

/**
 * The layer rebuild lock (`build:{layer_id}`, released at transaction end). With try, returns false instead of waiting.
 * Holding a table in held_table.ts uses the same lock.
 * SECURITY (locking order): always take the build lock before the map_configs row. A rebuild (finalizeLayerBuild) takes the lock and then
 * UPDATEs map_configs in bump, so delete, GC or a synchronous PATCH that locked the row first and then waited for the lock would deadlock (40P01).
 */
export const LockLayerBuild = async (client: pgClient, layerId: string, opts: { try?: boolean } = {}): Promise<boolean> => {
    const lock = AdvisoryLockArgs(`build:${layerId}`)
    if (opts.try) {
        return (await First<{ locked: boolean }>(`SELECT pg_catalog.pg_try_advisory_xact_lock(${lock.sql}) AS locked`, lock.values, client))?.locked === true
    }
    await First(`SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, lock.values, client)
    return true
}

export const countCacheTableRows = async (client: pgClient, table: CacheTableRef): Promise<number | null> => {
    // swapCacheTable has just run ANALYZE, so read pg_class's estimate (reltuples) instead of counting every row (-1 means before ANALYZE).
    // SECURITY (SQL): runs inside withLayerRole (the user's search_path), so it is qualified. `oid = regclass` has no exact match in pg_catalog,
    // and an `=(oid, regclass)` placed in a schema on the path would be chosen.
    const row = await _.swallow(() => First<{ reltuples: number }>(
        `SELECT c.reltuples FROM pg_catalog.pg_class c WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass($1)`,
        CacheTableIdent(table), client,
    ))
    return row && row.reltuples >= 0 ? Math.round(Number(row.reltuples)) : null
}

/**
 * SECURITY (SQL, function overloading): warns loudly at startup when roles other than the owner and superusers (PUBLIC included) can
 * CREATE in the PostGIS schema. Such a role can add a function with the same name and types as `st_asmvt(anyelement, ...)` and the like,
 * and it is chosen even by qualified calls (hijacking the SQL of unauthenticated tile requests). Exact argument types prevent this where
 * possible, but st_asmvt, which takes anyelement, cannot be protected. Does nothing if the catalog cannot be read.
 */
export const WarnPostgisSchemaAcl = async (): Promise<void> => {
    // Also counts shadowing functions (st_* functions not belonging to an extension). The ACL alone misses functions placed by someone who
    // could CREATE earlier, or by a member of the owner role. With PostGIS in public, user functions share the schema, so it filters by name.
    const row = await _.swallow(() => First<{ nspname: string; creators: string[]; shadows: string[] }>(
        `SELECT n.nspname, ${SCHEMA_CREATORS_SQL} AS creators,
                ARRAY(SELECT DISTINCT p.proname::text FROM pg_catalog.pg_proc p
                      WHERE p.pronamespace OPERATOR(pg_catalog.=) n.oid
                        AND pg_catalog.starts_with(p.proname::text, 'st_')
                        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                                        WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass::oid
                                          AND d.objid OPERATOR(pg_catalog.=) p.oid AND d.deptype OPERATOR(pg_catalog.=) 'e'::"char")
                      ORDER BY 1) AS shadows
         FROM pg_catalog.pg_extension e
         JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) e.extnamespace
         WHERE e.extname OPERATOR(pg_catalog.=) 'postgis'::name`))
    if (!row) { return }
    if (!_.isEmpty(row.creators)) {
        console.warn("[SECURITY]", `PostGIS schema "${row.nspname}" allows CREATE for ${row.creators.join(", ")}. `
            + "Those roles can override PostGIS functions used to build tiles (including unauthenticated /tiles requests). "
            + `Revoke it (e.g. REVOKE CREATE ON SCHEMA ${escapeIdentifier(row.nspname)} FROM PUBLIC) or move PostGIS to a schema only its owner can write to.`)
    }
    if (!_.isEmpty(row.shadows)) {
        console.warn("[SECURITY]", `PostGIS schema "${row.nspname}" has st_* functions that are not part of an extension: ${row.shadows.join(", ")}. `
            + "They can override PostGIS functions used to build tiles. Check who created them and drop them if they are not yours.")
    }
}
