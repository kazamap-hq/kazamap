import { createWriteStream } from "node:fs"
import { once } from "node:events"
import _ from "ansuko"
import pg from "pg"
import { Query, pgClient } from "kazamap-shared/helpers/db"
import { GEOCODE_ADDRESS_MAX, GeocodeReportLevels, GeocodeResultLevel, GeocodeResultLevels } from "kazamap-shared/ingest/geocode"
import { GEOCODE_RANGE_OFFSET_MAX } from "kazamap-shared/plugin/types"
import type { AddressParser, GeocodeDictionaryRow, GeocoderDef, GeocodeMasterReference, GeocodePointStepDef, GeocodeRangeStepDef, GeocodeStepDef, ReferenceKindDef } from "kazamap-shared/plugin/types"
import { GeocodeMasterExtraKeys, MasterOf } from "kazamap-shared/plugin/registry"
import { PostgisSchema } from "@src/manager/pg_type"
import { LoadedMasterVersion, MasterPoints, type MasterPointRow } from "@src/manager/region_masters"
import { FetchReferenceRelation, ParseGeometryType, ReferenceError, ReferenceFilterSql, ReferenceKindRequired } from "./code_join"

// Address -> coordinates (the geocode geometry of a Plan). The same code is used by imports (write.ts), by adding a geometry afterwards (table_geometry.ts)
// and by the sample check (POST /imports/geocode).
//
// The geocoder is our own: the reference data is a table that was imported (import.reference in app.yaml), address parsing runs in Node,
// and coordinates are joined inside PG. The geocoder is the region pack's GeocoderDef (Japan: jp.abr = Address Base Registry (ABR)).
// The unit that can be swapped (GeocodeProvider) ends at "address -> pg_temp.kz_geocode (k, g, level, address)". The only kind for now is
// "import reference data into PG and look it up": the pack declares the parsing (JS) and the steps that look up coordinates, and the SQL is built here
// (a pack holds no SQL; an external API would add a new kind to the core). Steps are point dictionaries (first, centroid) and interpolation
// over house number ranges (range; US TIGER ADDRFEAT). A point dictionary can also pick a point inside an area (surface; a coarse step that points into a boundary polygon).
// A step's reference is imported reference data or a region master (representative points of region_masters). A user's role cannot read region_masters,
// so they are read with the api connection (kazamap_app) before switching roles (PrepareGeocodeMasters) and passed to SQL as one jsonb parameter
// (no temp table is made; the sample runs READ ONLY):
//
//   1. Reference data (ResolveGeocodeReferences): the geocoder's references (the first is required, and is the dictionary's reference data when there is a dictionary;
//      the others are not used if missing or unreadable)
//   2. Parsing (ParseGeocodeAddresses): the distinct address values are read a few at a time with a cursor (DECLARE ... CURSOR; never taken out of COPY),
//      partitions of the pack's parser assign partitions (municipalities), then only the dictionary rows of those partitions are read from the reference data
//      (with the effective role), and the parsed fields go into a temp table (pg_temp.kz_geocode_parsed)
//   3. Coordinates (GeocodeResultSql): the parsed result is joined with the points of the reference data in the order of the step declarations.
//      The accuracy is that of the first step that actually found a coordinate (even if parsing reached the house number, without residential reference data it falls to block or town)
//   4. The caller joins the temp table (pg_temp.kz_geocode: k, g, level, address) with the original values
//
// SECURITY (building identifiers and literals): the schema and table of the reference data are app.yaml values checked against pg_catalog (ResolveGeocodeReferences);
// columns are column names from the pack's kind definition, and temp table columns are parsed field names (both have the REFERENCE_NAME_RE shape, checked by LoadPacks);
// only these are quoted with escapeIdentifier. The step accuracy id and address strings (declared by the pack) go through escapeLiteral.
// PostGIS functions and types are qualified with the PostGIS schema. Address values and parse results are passed as bind parameters (unnest arrays) and never embedded in SQL.
// Master rows (code, extra, representative point) are also passed as a jsonb parameter, and column names are x_<key> built from roles
// (MASTER_NAME_RE shape) quoted with escapeIdentifier. Only two kinds of numbers are embedded: the offset distance of an interpolation step
// (declared by the pack; LoadPacks and rangeCte check it is a finite number in range) and the SRID of the reference data (an integer read from the pg_catalog type).
// Execution happens inside the caller's SET LOCAL ROLE (the privilege to read reference data and the TEMP privilege are the effective role's).
// When changing: never put address values or master rows into SQL text, and keep every embedded identifier on the checked lists above.

const q = pg.escapeIdentifier
const lit = pg.escapeLiteral

/** Temp table of parse results */
export const GEOCODE_PARSED_TABLE = "pg_temp.kz_geocode_parsed"
/** Temp table of address -> point, accuracy and address (k text, g geometry, level text, address text). ON COMMIT DROP */
export const GEOCODE_TABLE = "pg_temp.kz_geocode"

/** Number of addresses read per cursor fetch */
const GEOCODE_BATCH = 5000

interface GeocodeRelation {
    def: ReferenceKindDef
    /** Schema and table of imported reference data (empty for a master) */
    schema: string
    table: string
    /** Region master (rows read by PrepareGeocodeMasters; the columns of def are code, x_<key> and g) */
    master?: PreparedGeocodeMaster
    srid: number
    /** Geometry type (LineString etc.; a geometry column without a type is Geometry) */
    geomType: string
    /** Column name -> type (format_type) */
    types: Map<string, string>
}

export interface GeocodeReferences {
    geocoder: GeocoderDef
    /** The dictionary (the first of references; null for a geocoder without a dictionary) */
    dictionary: GeocodeRelation | null
    /** Kind or master id -> reference data (missing or unreadable ones are not included) */
    relations: Map<string, GeocodeRelation>
    /** SRID of the points (the earlier one in references among imported reference data; the others are the same. 4326 = master when none were imported) */
    srid: number
    /** Whether the SRID is longitude/latitude (for interpolation offsets it is made a geography as is, without a round trip through 4326; true only for 4326 when no step offsets) */
    geographic: boolean
}

/** One reference data (the columns of the kind definition must all exist; geometry is a point) */
const resolveOne = async (kind: string, pgRole: string | null, client: pgClient, required: boolean): Promise<GeocodeRelation | null> => {
    const def = ReferenceKindRequired(kind)
    const rel = await FetchReferenceRelation(def.id, pgRole, client)
    if (!rel) {
        if (required) { throw new ReferenceError("reference_not_found", def.id) }
        return null
    }
    // A non-required one (block, residential) is not used if unreadable (stops at a coarser accuracy). If a required one (town) is unreadable, it fails at run time with 42501 (permission_denied)
    if (!required && !rel.readable) { return null }
    const names = new Set(rel.columns.map(c => c.name))
    const missing = Object.values(def.columns).filter(c => !names.has(c))
    const geom = ParseGeometryType(rel.columns.find(c => c.name === def.columns.geometry)?.type ?? "")
    if (missing.length > 0 || !geom) {
        throw new ReferenceError("reference_invalid", `${rel.schema}.${rel.table} needs ${Object.values(def.columns).join(", ")} (${def.columns.geometry} geometry)`)
    }
    return { def, schema: rel.schema, table: rel.table, srid: geom.srid, geomType: geom.type, types: new Map(rel.columns.map(c => [c.name, c.type])) }
}

/** A region master a geocoder step looks up (read by PrepareGeocodeMasters with the api connection before switching roles) */
export interface PreparedGeocodeMaster {
    rows: MasterPointRow[]
    /** The extra keys that were read (those that appear in step match and where) */
    extraKeys: string[]
}

/** Master id -> the rows read (masters that were not mirrored are not included) */
export type PreparedGeocodeMasters = Map<string, PreparedGeocodeMaster>

/** Temp column name of a master's extra key (the key has the MASTER_NAME_RE shape) */
const masterColumn = (key: string) => `x_${key}`

/**
 * Reads the region masters the geocoder uses. client is the api connection (kazamap_app, before switching roles).
 * Masters that were not mirrored (not in region_master_versions) are not included (if required, ResolveGeocodeReferences gives reference_not_found)
 */
export const PrepareGeocodeMasters = async (geocoder: GeocoderDef, client: pgClient): Promise<PreparedGeocodeMasters> => {
    const out: PreparedGeocodeMasters = new Map()
    for (const r of geocoder.references) {
        if (!("master" in r) || !await LoadedMasterVersion(r.master, client)) { continue }
        const extraKeys = GeocodeMasterExtraKeys(geocoder, r.master)
        out.set(r.master, { rows: await MasterPoints(r.master, r.levels, extraKeys, client), extraKeys })
    }
    return out
}

/** Turns a master into the shape of reference data (column roles code, extra.<key>, geometry -> temp column names) */
const masterRelation = (r: GeocodeMasterReference, m: PreparedGeocodeMaster): GeocodeRelation => {
    const columns: Record<string, string> = { code: "code", geometry: "g", ...Object.fromEntries(m.extraKeys.map(k => [`extra.${k}`, masterColumn(k)])) }
    const def: ReferenceKindDef = { id: r.master, label: MasterOf(r.master)?.label ?? { en_US: r.master }, use: "geocode", columns }
    return { def, schema: "", table: "", master: m, srid: 4326, geomType: "Point", types: new Map() }
}

/** Types allowed for the range columns of an interpolation step (integers only; a text column is never cast to an integer inside SQL) */
const RANGE_INTEGER_TYPES = ["smallint", "integer", "bigint"]
/** Geometry types of an interpolation step (lines; for a geometry column without a type, rows that are not lines are skipped) */
const RANGE_GEOMETRY_RE = /^(Multi)?LineString(Z|M|ZM)?$|^Geometry$/

/** Whether the SRID is longitude/latitude (proj4text in spatial_ref_sys is +proj=longlat; an unknown SRID is false) */
const isGeographic = async (client: pgClient, srid: number): Promise<boolean> => {
    const postgis = await PostgisSchema(client)
    if (!postgis) { return false }
    const row = (await Query<{ proj4text: string | null }>({
        text: `SELECT proj4text FROM ${q(postgis)}.spatial_ref_sys WHERE srid = $1`, values: [srid], expandSchema: false,
    }, client) as { proj4text: string | null }[] | null)?.[0]
    return /\+proj=longlat\b/.test(row?.proj4text ?? "")
}

/** Reference data of an interpolation step: the range columns must be integers and the geometry lines (otherwise reference_invalid) */
const checkRangeRelation = (step: GeocodeRangeStepDef, r: GeocodeRelation) => {
    const bad = [step.range.from, step.range.to].map(role => r.def.columns[role]).find(c => !RANGE_INTEGER_TYPES.includes(r.types.get(c) ?? ""))
    if (bad !== undefined) { throw new ReferenceError("reference_invalid", `${r.schema}.${r.table}.${bad} must be ${RANGE_INTEGER_TYPES.join(", ")}`) }
    if (!RANGE_GEOMETRY_RE.test(r.geomType)) { throw new ReferenceError("reference_invalid", `${r.schema}.${r.table}.${r.def.columns.geometry} must be lines`) }
}

/**
 * Looks up the reference data used by geocode (at run time; the first is required). Imported reference data must all have the same SRID
 * (all of ABR are representative points = EPSG:6668; otherwise reference_invalid). Reference data of interpolation steps goes through checkRangeRelation.
 * Region masters come from masters (read first by PrepareGeocodeMasters). Reference data with no point SRID (0) cannot be used together with masters (reference_invalid)
 */
export const ResolveGeocodeReferences = async (
    geocoder: GeocoderDef, pgRole: string | null, client: pgClient, masters: PreparedGeocodeMasters = new Map(),
): Promise<GeocodeReferences> => {
    const relations = new Map<string, GeocodeRelation>()
    let first: GeocodeRelation | null = null
    for (const r of geocoder.references) {
        if ("master" in r) {
            const m = masters.get(r.master)
            if (!m && r.required) { throw new ReferenceError("reference_not_found", r.master) }
            if (m) { relations.set(r.master, masterRelation(r, m)) }
            continue
        }
        const rel = await resolveOne(r.kind, pgRole, client, r.required)
        if (!rel) { continue }
        relations.set(rel.def.id, rel)
        first ??= rel
    }
    for (const r of relations.values()) {
        if (!r.master && first && r.srid !== first.srid) {
            throw new ReferenceError("reference_invalid", `${r.schema}.${r.table} SRID ${r.srid} differs from ${first.schema}.${first.table} (${first.srid})`)
        }
    }
    const srid = first ? first.srid : 4326
    if (!(srid > 0) && [...relations.values()].some(r => r.master)) {
        throw new ReferenceError("reference_invalid", `${first!.schema}.${first!.table} has no SRID to put the points of the region master in`)
    }
    let shifts = false
    for (const step of geocoder.steps) {
        const rel = relationOf(relations, step)
        if (step.point === "range" && rel) {
            checkRangeRelation(step, rel)
            shifts ||= step.range.offset > 0
        }
    }
    const geographic = srid === 4326 || (shifts && srid > 0 && await isGeographic(client, srid))
    // The dictionary is the reference data of the kind in dictionary.reference (null if it was not imported: parsing then uses only the generated dictionary)
    const dictionary = geocoder.dictionary ? relations.get(ReferenceKindRequired(geocoder.dictionary.reference).id) ?? null : null
    return { geocoder, dictionary, relations, srid, geographic }
}

/** The reference data of a step (an alias of a reference data kind is read as the ID; a master stays its id; undefined if unusable) */
const relationOf = (relations: Map<string, GeocodeRelation>, step: GeocodeStepDef): GeocodeRelation | undefined => {
    const direct = relations.get(step.reference)
    if (direct) { return direct }
    try { return relations.get(ReferenceKindRequired(step.reference).id) } catch { return undefined }
}

/** Table of imported reference data (when reading the dictionary; masters go through sourceOf in the step SQL) */
const refOf = (r: GeocodeRelation) => `${q(r.schema)}.${q(r.table)}`
/** A text expression of a reference data column (by role) */
const colOf = (r: GeocodeRelation, alias: string, role: string) => `${alias}.${q(r.def.columns[role])}::text`

// ------------------------------------------------------------------ Parsing (Node)

/** SELECT that reads the dictionary (columns as text by role name; where is a list of conditions) */
const dictionarySelect = (refs: GeocodeReferences, d: GeocodeRelation, where: string[]) => {
    return `SELECT ${refs.geocoder.dictionary!.columns.map(role => `${colOf(d, "r", role)} AS ${q(role)}`).join(", ")} FROM ${refOf(d)} AS r WHERE ${where.length ? where.join(" AND ") : "true"}`
}

/** Builds a parser from the base rows of the dictionary (partition rows are added with loadPartitions only for the partitions that were matched; with no dictionary, empty rows) */
const createParser = async (client: pgClient, refs: GeocodeReferences): Promise<AddressParser> => {
    const d = refs.dictionary
    if (!d) { return refs.geocoder.createParser([]) }
    const rows = await Query<GeocodeDictionaryRow>({
        text: dictionarySelect(refs, d, ReferenceFilterSql(d.def, "r", refs.geocoder.dictionary!.base)),
        expandSchema: false,
    }, client) as GeocodeDictionaryRow[] | null ?? []
    return refs.geocoder.createParser(rows)
}

/** Reads the dictionary rows of partitions not read yet (does nothing without a dictionary) */
const loadPartitions = async (client: pgClient, refs: GeocodeReferences, parser: AddressParser, addresses: string[]) => {
    const d = refs.dictionary
    if (!d) { return }
    const keys = _.uniq(addresses.flatMap(a => parser.partitions(a))).filter(k => !parser.hasPartition(k))
    if (keys.length === 0) { return }
    const { role, where } = refs.geocoder.dictionary!.partition
    const rows = await Query<GeocodeDictionaryRow>({
        text: dictionarySelect(refs, d, [`${colOf(d, "r", role)} = ANY($1::text[])`, ...ReferenceFilterSql(d.def, "r", where)]),
        values: [keys],
        expandSchema: false,
    }, client) as GeocodeDictionaryRow[] | null ?? []
    const byKey = _.groupBy(rows, r => r[role] ?? "")
    for (const k of keys) { parser.addPartition(k, byKey[k] ?? []) }
}

/** Columns of the parse result (the same order in GEOCODE_PARSED_TABLE and in the sample's unnest): k (the original value) + the parsed fields */
const parsedColumns = (geocoder: GeocoderDef) => ["k", ...geocoder.fields]
type ParsedRow = Record<string, string | null>

/** Parses addresses (adding partition dictionaries as needed) */
const parseBatch = async (client: pgClient, refs: GeocodeReferences, parser: AddressParser, addresses: string[]): Promise<ParsedRow[]> => {
    await loadPartitions(client, refs, parser, addresses)
    return addresses.map(a => {
        const parsed = parser.parse(a)
        return Object.fromEntries([["k", a], ...refs.geocoder.fields.map(f => [f, typeof parsed[f] === "string" && parsed[f] !== "" ? parsed[f] : null])])
    })
}

/**
 * unnest of the parse result (arrays $1 ...; columns in the order of parsedColumns). With one argument it is a real function, so it is qualified with pg_catalog
 * (a polymorphic function loses to a better-matching function that someone places). With two or more it is special FROM syntax that the parser
 * rewrites to pg_catalog.unnest (qualifying it would give "no such function")
 */
const parsedUnnest = (geocoder: GeocoderDef, offset = 0) => {
    const cols = parsedColumns(geocoder)
    return `${cols.length === 1 ? "pg_catalog." : ""}unnest(${cols.map((_c, i) => `$${i + 1 + offset}::text[]`).join(", ")}) AS p(${cols.map(c => q(c)).join(", ")})`
}
const parsedValues = (geocoder: GeocoderDef, rows: ParsedRow[]) => parsedColumns(geocoder).map(c => rows.map(r => r[c]))

/**
 * Parses the address values (valueExpr: a text expression inside from) and puts them in GEOCODE_PARSED_TABLE.
 * Call it after switching to the effective role (the privilege to read the dictionary and the TEMP privilege are the effective role's). onProgress receives the number of addresses parsed
 */
export const ParseGeocodeAddresses = async (
    client: pgClient, refs: GeocodeReferences, valueExpr: string, from: string, signal?: AbortSignal, onProgress?: (parsed: number) => void,
): Promise<void> => {
    const exec = (text: string, values?: unknown[]) => Query({ text, values, expandSchema: false }, client)
    const parser = await createParser(client, refs)
    await exec(`CREATE TEMP TABLE kz_geocode_parsed (${parsedColumns(refs.geocoder).map(c => `${q(c)} text`).join(", ")}) ON COMMIT DROP`)
    // Only the head of a too long value is looked at (parsing handles up to twice GEOCODE_ADDRESS_MAX; k is not cut because the join uses the original value)
    await exec(`DECLARE kz_geocode_cur NO SCROLL CURSOR FOR
        SELECT DISTINCT kz_v.k FROM (SELECT ${valueExpr} AS k FROM ${from}) AS kz_v WHERE NULLIF(btrim(kz_v.k), '') IS NOT NULL`)
    let parsed = 0
    for (;;) {
        signal?.throwIfAborted()
        const batch = (await exec(`FETCH ${GEOCODE_BATCH} FROM kz_geocode_cur`) as { k: string }[] | null ?? []).map(r => r.k)
        if (batch.length === 0) { break }
        const rows = await parseBatch(client, refs, parser, batch.map(k => k.slice(0, GEOCODE_ADDRESS_MAX * 2)))
        rows.forEach((r, i) => { r.k = batch[i] })
        await exec(`INSERT INTO ${GEOCODE_PARSED_TABLE} SELECT * FROM ${parsedUnnest(refs.geocoder)}`, parsedValues(refs.geocoder, rows))
        parsed += batch.length
        onProgress?.(parsed)
    }
    await exec("CLOSE kz_geocode_cur")
    await exec(`ANALYZE ${GEOCODE_PARSED_TABLE}`)
}

// ------------------------------------------------------------------ Coordinates (PG)

/** Roles of the columns of the reference row a step matched ({ column } in address; CTE columns a0...) */
const addressColumns = (step: GeocodeStepDef) =>
    _.uniq(step.address.flatMap(x => typeof x !== "string" && "column" in x ? [x.column] : []))

/** The SQL expression for the matched address of a step (alias is the step's CTE; a string is a literal, { field } is a column of p, { column } is a<j> of the CTE = a column of the matched row; an empty column is an empty string) */
const addressSql = (step: GeocodeStepDef, alias: string) => {
    const columns = addressColumns(step)
    return step.address.map(x => typeof x === "string" ? lit(x)
        : "column" in x ? `COALESCE(${alias}.a${columns.indexOf(x.column)}, '')`
            : `p.${q(x.field)}`).join(" || ")
}

/**
 * The CTE of one step (alias s<i>; columns m0... are the match columns and g is the point). The reference data is first narrowed by the keys that appear in the addresses (semi-join)
 * and then duplicates are removed (the whole partition is not sorted; lot numbers can be hundreds of thousands in one city)
 */
const stepCte = (step: GeocodePointStepDef, rel: GeocodeRelation, source: string, alias: string, fn: (name: string) => string): string => {
    const keys = step.match.map(([field, role], i) => ({ field, col: colOf(rel, "x", role), m: `m${i}` }))
    const geom = `x.${q(rel.def.columns.geometry)}`
    const where = [
        `${geom} IS NOT NULL`,
        ...ReferenceFilterSql(rel.def, "x", step.where),
        ...(step.current?.only ? [`NULLIF(${colOf(rel, "x", step.current.role)}, '') IS NULL`] : []),
    ]
    const keyJoin = `JOIN (SELECT DISTINCT ${keys.map(k => q(k.field)).join(", ")} FROM p WHERE ${keys.map(k => `p.${q(k.field)} IS NOT NULL`).join(" AND ")}) AS kz_k
            ON ${keys.map(k => `${k.col} = kz_k.${q(k.field)}`).join(" AND ")}`
    const cols = keys.map(k => `${k.col} AS ${k.m}`).join(", ")
    const ordinals = keys.map((_k, i) => i + 1).join(", ")
    const columns = addressColumns(step).map((role, j) => ({ col: colOf(rel, "x", role), a: `a${j}` }))
    if (step.point === "centroid") {
        return `${alias} AS (SELECT ${cols}, ${columns.map(c => `min(${c.col}) AS ${c.a}, `).join("")}${fn("st_centroid")}(${fn("st_collect")}(${geom})) AS g
            FROM ${source} AS x ${keyJoin}
            WHERE ${where.join(" AND ")}
            GROUP BY ${ordinals})`
    }
    const current = step.current && !step.current.only ? `, (NULLIF(${colOf(rel, "x", step.current.role)}, '') IS NULL) DESC` : ""
    const one = `SELECT DISTINCT ON (${ordinals}) ${cols}, ${columns.map(c => `${c.col} AS ${c.a}, `).join("")}${geom} AS g
            FROM ${source} AS x ${keyJoin}
            WHERE ${where.join(" AND ")}
            ORDER BY ${ordinals}${current}`
    // The point in an area is made after choosing one row (ST_PointOnSurface is not run for the overlapping rows)
    if (step.point === "surface") {
        return `${alias} AS (SELECT ${[...keys.map(k => k.m), ...columns.map(c => c.a)].map(c => `kz_s.${c}`).join(", ")}, ${fn("st_pointonsurface")}(kz_s.g) AS g FROM (${one}) AS kz_s)`
    }
    return `${alias} AS (${one})`
}

/**
 * The CTE of one interpolation step (alias s<i>; columns m0... are the match columns, mn is the house number and g is the point).
 * The reference data is first narrowed by the keys that appear in the addresses (match fields and house number); among rows whose range contains the number
 * and whose parity matches, the one with the narrowest range is chosen, and then the point is made (interpolated on the line, then offset left or right).
 * The line is merged into one with ST_LineMerge, and rows that do not become one line are not used (MultiLineString import).
 * The offset direction is the bearing between two points before and after t (0.1% of the line) (geography; a longitude/latitude SRID is used as is, others make a round trip through 4326).
 * When it cannot be offset (no direction, side value is not left/right, no SRID), the point is on the line. Side and parity values are case-insensitive.
 * ST_LineMerge can reverse a line's direction when it joins parts of mixed direction (documented on GeocodeRangeStepDef).
 * For a geometry column without a type, rows that do not become lines (areas etc.) are skipped (they fall to a coarser step)
 */
const rangeCte = (step: GeocodeRangeStepDef, rel: GeocodeRelation, source: string, alias: string, fn: (name: string) => string, postgis: string, geographic: boolean): string => {
    const r = step.range
    if (!Number.isFinite(r.offset) || r.offset < 0 || r.offset > GEOCODE_RANGE_OFFSET_MAX) { throw new Error(`invalid range offset: ${r.offset}`) }
    const keys = step.match.map(([field, role], i) => ({ field, col: colOf(rel, "x", role), m: `m${i}` }))
    const geom = `x.${q(rel.def.columns.geometry)}`
    const int = (role: string) => `x.${q(rel.def.columns[role])}::int8`
    const [from, to] = [int(r.from), int(r.to)]
    const number = q(r.number)
    const where = [
        `${geom} IS NOT NULL`,
        ...ReferenceFilterSql(rel.def, "x", step.where),
        `${fn("st_geometrytype")}(kz_l.line) = 'ST_LineString'`,
        `kz_k.kz_n BETWEEN least(${from}, ${to}) AND greatest(${from}, ${to})`,
        ...(r.parity ? [`(COALESCE(pg_catalog.upper(${colOf(rel, "x", r.parity)}), '') NOT IN ('O', 'E') OR (pg_catalog.upper(${colOf(rel, "x", r.parity)}) = 'O') = (kz_k.kz_n % 2 = 1))`] : []),
    ]
    // The house number is cast to an integer only if it is digits (up to 9). Other shapes are NULL (never in a range)
    const keyJoin = `JOIN (SELECT DISTINCT ${[...keys.map(k => q(k.field)), number].join(", ")},
                CASE WHEN p.${number} ~ '^[0-9]{1,9}$' THEN p.${number}::int8 END AS kz_n
            FROM p WHERE ${[...keys.map(k => k.field), r.number].map(f => `p.${q(f)} IS NOT NULL`).join(" AND ")}) AS kz_k
            ON ${keys.map(k => `${k.col} = kz_k.${q(k.field)}`).join(" AND ")}`
    const columns = addressColumns(step).map((role, j) => ({ col: colOf(rel, "x", role), a: `a${j}` }))
    const cols = [...keys.map(k => `${k.col} AS ${k.m}`), `kz_k.${number} AS mn`, ...columns.map(c => `${c.col} AS ${c.a}`)].join(", ")
    const ordinals = [...keys, "mn"].map((_k, i) => i + 1).join(", ")
    const t = `CASE WHEN ${to} = ${from} THEN 0.5 ELSE (kz_k.kz_n - ${from})::float8 / (${to} - ${from}) END`
    const at = (pos: string) => `${fn("st_lineinterpolatepoint")}(c.line, ${pos})`
    let g = "kz_pt.pt"
    let azimuth = ""
    if (r.offset > 0 && rel.srid > 0) {
        const srid = Math.trunc(rel.srid)
        // A longitude/latitude SRID is made a geography as is (the result of ST_Project has the same SRID). A projected CRS makes a round trip through 4326
        const geog = (e: string) => `${geographic ? e : `${fn("st_transform")}(${e}, 4326)`}::${q(postgis)}.geography`
        azimuth = `, ${fn("st_azimuth")}(${geog(at("greatest(c.t - 0.001, 0)"))}, ${geog(at("least(c.t + 0.001, 1)"))}) AS az`
        // ST_Project offsets north even when the azimuth is NULL, so when there is no direction or the side is not left/right, a CASE keeps the point on the line
        const project = (turn: string) => {
            const e = `${fn("st_project")}(${geog("kz_pt.pt")}, ${r.offset}, kz_pt.az ${turn} pg_catalog.pi() / 2)::${q(postgis)}.geometry`
            return geographic ? e : `${fn("st_transform")}(${e}, ${srid})`
        }
        g = `CASE WHEN kz_pt.az IS NULL THEN kz_pt.pt WHEN c.side = 'L' THEN ${project("-")} WHEN c.side = 'R' THEN ${project("+")} ELSE kz_pt.pt END`
    }
    return `${alias} AS (SELECT c.${[...keys.map(k => k.m), "mn", ...columns.map(c => c.a)].join(", c.")}, ${g} AS g
        FROM (SELECT DISTINCT ON (${ordinals}) ${cols}, kz_l.line, ${t} AS t, pg_catalog.upper(${colOf(rel, "x", r.side)}) AS side
            FROM ${source} AS x ${keyJoin}
            CROSS JOIN LATERAL (SELECT ${fn("st_linemerge")}(${geom}) AS line) AS kz_l
            WHERE ${where.join(" AND ")}
            ORDER BY ${ordinals}, pg_catalog.abs(${to} - ${from})) AS c
        CROSS JOIN LATERAL (SELECT ${at("c.t")} AS pt${azimuth}) AS kz_pt)`
}

/** How a step's CTE joins p (an interpolation step also joins by house number) */
const stepJoin = (step: GeocodeStepDef, alias: string) => [
    ...step.match.map(([field], j) => `${alias}.m${j} = p.${q(field)}`),
    ...(step.point === "range" ? [`${alias}.mn = p.${q(step.range.number)}`] : []),
].join(" AND ")

/**
 * The FROM body for a step's reference data. Imported data is a table; a master is the jsonb parameter ($<param>) turned into rows
 * (columns code, x_<key> and g; g is the representative point transformed to the SRID of the points)
 */
const sourceOf = (rel: GeocodeRelation, refs: GeocodeReferences, fn: (name: string) => string, param: number): string => {
    if (!rel.master) { return refOf(rel) }
    const extras = rel.master.extraKeys.map(k => q(masterColumn(k)))
    const point = `${fn("st_setsrid")}(${fn("st_makepoint")}(r.x, r.y), 4326)`
    const g = refs.srid === 4326 ? point : `${fn("st_transform")}(${point}, ${Math.trunc(refs.srid)})`
    return `(SELECT r.code, ${extras.map(c => `r.${c}, `).join("")}${g} AS g
            FROM pg_catalog.jsonb_to_recordset($${param}::jsonb) AS r(code text, ${extras.map(c => `${c} text, `).join("")}x float8, y float8))`
}

/** Master rows -> the parameter of sourceOf (a jsonb array) */
const masterValue = (m: PreparedGeocodeMaster) =>
    JSON.stringify(m.rows.map(r => ({ code: r.code, ...Object.fromEntries(m.extraKeys.map(k => [masterColumn(k), r.extra[k]])), x: r.x, y: r.y })))

/**
 * The parse result (parsed: the body of a FROM clause with the columns of parsedColumns; alias p) -> a SELECT of k, g, level and address, and the master row parameters
 * (from $<offset + 1>, after the parameters parsed uses).
 * The accuracy is that of the first step in declaration order that found a point (steps with no usable reference data are skipped). g is a point in the point SRID (GeocodeReferences.srid)
 */
export const GeocodeResultSql = (refs: GeocodeReferences, postgis: string, parsed: string, offset = 0): { text: string, values: unknown[] } => {
    const fn = (name: string) => `${q(postgis)}.${name}`
    const ctes = [`p AS (SELECT * FROM ${parsed})`]
    const joins: string[] = []
    const pick: { level: string, g: string, address: string }[] = []
    const values: unknown[] = []
    // A master takes one parameter per master, not per step
    const params = new Map<string, number>()
    const paramOf = (rel: GeocodeRelation) => {
        if (!rel.master) { return 0 }
        if (!params.has(rel.def.id)) {
            values.push(masterValue(rel.master))
            params.set(rel.def.id, offset + values.length)
        }
        return params.get(rel.def.id)!
    }
    refs.geocoder.steps.forEach((step, i) => {
        const rel = relationOf(refs.relations, step)
        if (!rel) { return }
        const alias = `s${i}`
        const source = sourceOf(rel, refs, fn, paramOf(rel))
        ctes.push(step.point === "range" ? rangeCte(step, rel, source, alias, fn, postgis, refs.geographic) : stepCte(step, rel, source, alias, fn))
        joins.push(`LEFT JOIN ${alias} ON ${stepJoin(step, alias)}`)
        pick.push({
            level: typeof step.level === "string" ? lit(step.level) : `p.${q(step.level.field)}`,
            g: `${alias}.g`,
            address: addressSql(step, alias),
        })
    })
    const caseOf = (field: "level" | "g" | "address", otherwise: string) =>
        pick.length ? `CASE ${pick.map(x => `WHEN ${x.g} IS NOT NULL THEN ${x[field]}`).join(" ")} ELSE ${otherwise} END` : otherwise
    return {
        text: `WITH ${ctes.join(",\n")}
SELECT p.k, ${caseOf("g", "NULL")} AS g, ${caseOf("level", lit("unknown"))} AS level, ${caseOf("address", "NULL")} AS address
FROM p
${joins.join("\n")}`,
        values,
    }
}

/**
 * Makes GEOCODE_TABLE from GEOCODE_PARSED_TABLE (points are transformed when transformSrid is given).
 * Returns the SRID of the points (the SRID of the dictionary's reference data, or the target)
 */
export const CreateGeocodeTable = async (
    exec: (sql: string, values?: unknown[]) => Promise<unknown>, refs: GeocodeReferences, postgis: string, transformSrid: number | null,
): Promise<number> => {
    const from = refs.srid
    const out = transformSrid && transformSrid !== from ? transformSrid : from
    if (out !== from && !(from > 0)) { throw new ReferenceError("reference_invalid", "the reference data has no SRID to transform from") }
    const g = out !== from ? `${q(postgis)}.st_transform(kz_r.g, ${Math.trunc(out)})` : "kz_r.g"
    const result = GeocodeResultSql(refs, postgis, `${GEOCODE_PARSED_TABLE} AS kz_pp`)
    await exec(`CREATE TEMP TABLE kz_geocode ON COMMIT DROP AS
SELECT kz_r.k, ${g} AS g, kz_r.level, kz_r.address FROM (${result.text}) AS kz_r`, result.values)
    await exec(`CREATE INDEX ON ${GEOCODE_TABLE} (k)`)
    await exec(`ANALYZE ${GEOCODE_TABLE}`)
    return out
}

/** Counts of the results (ImportSummary.geocode). valueExpr and from are the same as when parsing */
export const GeocodeStats = async (client: pgClient, geocoder: GeocoderDef, valueExpr: string, from: string) => {
    const rows = await Query<{ level: string | null, n: string }>({
        text: `SELECT j.level, count(*)::text AS n
            FROM (SELECT ${valueExpr} AS k FROM ${from}) AS kz_v
            LEFT JOIN ${GEOCODE_TABLE} AS j ON j.k = kz_v.k
            GROUP BY j.level`,
        expandSchema: false,
    }, client) as { level: string | null, n: string }[] | null ?? []
    // Ordered by accuracy (coarse -> fine -> unknown)
    const count = (level: string | null) => Number(rows.find(r => r.level === level)?.n ?? 0)
    const levels: Partial<Record<GeocodeResultLevel, number>> = {}
    for (const level of GeocodeResultLevels(geocoder)) {
        if (count(level) > 0) { levels[level] = count(level) }
    }
    return { levels, empty_rows: count(null) }
}

// ------------------------------------------------------------------ Sample (POST /imports/geocode)

/** Rounds to 1e-7 degrees (about 1 cm; digits finer than the accuracy of representative points are meaningless) */
const round7 = (n: number) => Math.round(n * 1e7) / 1e7

export interface GeocodeSample {
    level: GeocodeResultLevel | null
    address: string | null
    /** Longitude and latitude in EPSG:4326 (shown on the map) */
    point: [number, number] | null
    /** Fields that parsing left empty (only those in GeocoderDef.missingHints; omitted when none) */
    missing?: string[]
}

/**
 * Looks up samples of addresses (the web UI's check). client is READ ONLY and the effective role's (no temp table is made; the parse result is passed through unnest).
 * masters are the region masters read first with the api connection (PrepareGeocodeMasters)
 */
export const GeocodeSamples = async (
    client: pgClient, postgis: string, geocoder: GeocoderDef, values: string[], masters: PreparedGeocodeMasters = new Map(),
): Promise<GeocodeSample[]> => {
    const refs = await ResolveGeocodeReferences(geocoder, null, client, masters)
    const parser = await createParser(client, refs)
    const distinct = _.uniq(values.filter(v => _.isString(v) && v.trim() !== ""))
    const parsed = distinct.length > 0 ? await parseBatch(client, refs, parser, distinct) : []
    const fn = (name: string) => `${q(postgis)}.${name}`
    const unnested = parsedValues(geocoder, parsed)
    const result = GeocodeResultSql(refs, postgis, parsedUnnest(geocoder), unnested.length)
    const rows = parsed.length === 0 ? [] : await Query<{ k: string, level: string, address: string | null, x: number | null, y: number | null }>({
        text: `SELECT r.k, r.level, r.address, ${fn("st_x")}(pt) AS x, ${fn("st_y")}(pt) AS y
            FROM (${result.text}) AS r
            CROSS JOIN LATERAL (SELECT CASE WHEN r.g IS NOT NULL THEN ${refs.srid > 0 ? `${fn("st_transform")}(r.g, 4326)` : "r.g"} END AS pt) AS kz_pt`,
        values: [...unnested, ...result.values],
        expandSchema: false,
    }, client) as { k: string, level: string, address: string | null, x: number | null, y: number | null }[] | null ?? []
    const byKey = new Map(rows.map(r => [r.k, r]))
    const hinted = (geocoder.missingHints ?? []).map(h => h.field)
    const missingOf = new Map(parsed.map(p => [p.k!, hinted.filter(f => p[f] === null)]))
    return values.map(v => {
        const r = _.isString(v) && v.trim() !== "" ? byKey.get(v) : undefined
        if (!r) { return { level: null, address: null, point: null } }
        const missing = missingOf.get(r.k) ?? []
        return {
            level: r.level, address: r.address, point: r.x !== null && r.y !== null ? [round7(Number(r.x)), round7(Number(r.y))] : null,
            ...(missing.length > 0 ? { missing } : {}),
        }
    })
}

/** A text expression for the address value (joins the sources' columns in order, skipping NULL). A PG expression (for adding afterwards). cols are the quoted column expressions */
export const GeocodeValueSql = (cols: string[]) => `NULLIF(pg_catalog.concat_ws('', ${cols.map(c => `${c}::text`).join(", ")}), '')`

// ------------------------------------------------------------------ List of addresses that could not be matched (report; report.ts)

/**
 * One CSV value. So that spreadsheet software does not read it as a formula, a value that starts with = + - @, tab or CR (or their full-width forms, since the data is Japanese addresses)
 * gets a ' in front (the user's address data is written as is; CSV injection protection)
 */
const csvValue = (v: string | null) => {
    if (v === null) { return "" }
    const safe = /^[=+\-@\t\r＝＋－＠]/.test(v) ? `'${v}` : v
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll("\"", "\"\"")}"` : safe
}

/**
 * Writes the list of addresses that could not be matched as a CSV (UTF-8 with BOM, so Excel opens it). Columns are address (the original address), level and rows (the number of rows with that address).
 * Ordered by unknown, then coarse steps (prefecture, municipality; GeocodeReportLevels), then by row count descending. valueExpr and from are the same as when parsing
 * (call it after GEOCODE_TABLE is made). Returns the number of addresses written (no file is made for 0). Nothing is put in the DB
 */
export const WriteGeocodeReport = async (client: pgClient, geocoder: GeocoderDef, valueExpr: string, from: string, file: string, signal?: AbortSignal): Promise<number> => {
    const exec = (text: string, values?: unknown[]) => Query({ text, values, expandSchema: false }, client)
    await exec(`DECLARE kz_geocode_report NO SCROLL CURSOR FOR
        SELECT kz_v.k AS address, j.level, count(*)::text AS n
        FROM (SELECT ${valueExpr} AS k FROM ${from}) AS kz_v
        JOIN ${GEOCODE_TABLE} AS j ON j.k = kz_v.k
        WHERE j.level = ANY($1::text[])
        GROUP BY kz_v.k, j.level
        ORDER BY pg_catalog.array_position($1::text[], j.level), count(*) DESC, kz_v.k`, [GeocodeReportLevels(geocoder)])
    let out: ReturnType<typeof createWriteStream> | null = null
    let count = 0
    try {
        for (;;) {
            signal?.throwIfAborted()
            const rows = await exec(`FETCH ${GEOCODE_BATCH} FROM kz_geocode_report`) as { address: string, level: string, n: string }[] | null ?? []
            if (rows.length === 0) { break }
            if (!out) {
                out = createWriteStream(file)
                out.write("\uFEFFaddress,level,rows\r\n")
            }
            const text = rows.map(r => `${csvValue(r.address)},${r.level},${r.n}\r\n`).join("")
            if (!out.write(text)) { await once(out, "drain") }
            count += rows.length
        }
    } finally {
        await exec("CLOSE kz_geocode_report")
        if (out) {
            out.end()
            await once(out, "close")
        }
    }
    return count
}
