import _ from "ansuko"
import { IsReadingQuery, SearchReadingKey } from "kazamap-shared/helpers/search_reading"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import pg from "pg"
import { AdvisoryLockArgs, Client, Query, Rows, RollbackAndRelease, type pgClient } from "kazamap-shared/helpers/db"
import { getBaseDir } from "kazamap-shared/node-util"
import { ParseLonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { CodeJoinKeySql } from "kazamap-shared/ingest/code_join"
import { MasterEntries, MasterOf } from "kazamap-shared/plugin/registry"
import { CheckMasterRows, ParseMasterLines, type LoadedPack, type CodeKeyMasterDef, type MasterDef } from "kazamap-shared/plugin/types"
import { PostgisSchema, TrgmSchema } from "@src/manager/pg_type"

// Region masters: copies the master data files of the enabled packs into the system schema table region_masters (the file is the
// source of truth). The copy is made by setup (InitialDB in setup/db.ts), the upgrade CLI (--su-user in migrate.ts) and before an import
// (EnsureRegionMasters); it is not made when the api starts. Only masters whose file sha256 differs from region_master_versions (or has
// no row) are deleted and reloaded, in one transaction, one master at a time under an advisory lock. Masters of packs that are no longer
// enabled (in the versions table but neither built nor in the enabled regions) are deleted.
// A master whose file cannot be read or whose contents fail validation is neither reloaded nor deleted (the previous copy stays; it is reported as a failure).

/**
 * The master's "today" (YYYY-MM-DD): the date in the time zone the master's pack wrote in MasterDef.timeZone (UTC if absent or unknown).
 * The effective date of mergers and splits is a date in that country, so the api decides it and passes it in instead of using the DB's
 * CURRENT_DATE (the connection's TimeZone; RDS defaults to UTC).
 */
export const MasterToday = (masterId: string, now = new Date()): string => {
    const tz = MasterOf(masterId)?.timeZone
    try {
        return new Intl.DateTimeFormat("en-CA", { timeZone: tz ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now)
    } catch {
        return now.toISOString().slice(0, 10)
    }
}

/** Rows per INSERT when copying (rows hold simplified polygons, so one statement stays under a few MB). */
const INSERT_BATCH = 500

/** A master that could not be copied, with the reason. */
export interface MasterSyncFailure { id: string, error: string }
/** Result of a sync. */
export interface MasterSyncResult {
    /** Masters that were reloaded. */
    loaded: string[]
    /** Masters that were deleted (those of packs that are no longer enabled). */
    removed: string[]
    /** Masters left alone because the version is the same. */
    unchanged: string[]
    failed: MasterSyncFailure[]
}

/**
 * Where to look for a pack's directory, in order: the environment variable KAZAMAP_PLUGIN_DATA_DIR (for custom images that keep pack
 * data elsewhere), dist/plugins (copied by the api build with gen.mjs --data-out), and the repository's plugins/ (development; /plugins
 * in the dev container). Each is <location>/<pack dir>/<file>. If dir is an absolute path, only that (synthetic packs in golden tests).
 */
export const PackDataDirs = (dir: string): string[] => {
    if (path.isAbsolute(dir)) { return [dir] }
    const base = getBaseDir(import.meta.dirname ?? process.cwd())
    const custom = process.env.KAZAMAP_PLUGIN_DATA_DIR
    return [...custom ? [path.resolve(custom, dir)] : [], path.join(base, "plugins", dir), path.resolve(base, "..", "plugins", dir)]
}

/** sha256 of data files (not recomputed while the path, size and modified time are the same). */
const hashCache = new Map<string, { size: number, mtimeMs: number, sha256: string }>()

interface MasterFile { def: MasterDef, pack: LoadedPack, file: string, sha256: string }

/** Finds a master's data file and computes its sha256. Returns the reason if it is not found. */
const locate = ({ def, pack }: { def: MasterDef, pack: LoadedPack }): MasterFile | string => {
    if (pack.dir === undefined) { return "the pack has no directory (plugins.gen.ts is older than the master)" }
    const file = PackDataDirs(pack.dir).map(d => path.join(d, def.file)).find(f => existsSync(f))
    if (!file) { return `file not found: ${def.file}` }
    const st = statSync(file)
    const cached = hashCache.get(file)
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) { return { def, pack, file, sha256: cached.sha256 } }
    const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex")
    hashCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha256 })
    return { def, pack, file, sha256 }
}

/** Files of the enabled masters that were found, and the ones that were not. */
const masterFiles = (): { files: MasterFile[], failed: MasterSyncFailure[] } => {
    const files: MasterFile[] = []
    const failed: MasterSyncFailure[] = []
    for (const entry of MasterEntries()) {
        const f = locate(entry)
        if (typeof f === "string") { failed.push({ id: entry.def.id, error: f }) } else { files.push(f) }
    }
    return { files, failed }
}

/** Reads a file and checks its rows. Returns the reason if invalid. bbox is normalized to an array of boxes (a single box with west > east is split in two at the antimeridian). */
const readRows = (f: MasterFile): unknown[] | string => {
    const rows = ParseMasterLines(readFileSync(f.file, "utf8"))
    if (typeof rows === "string") { return rows }
    const error = CheckMasterRows(f.def, rows)
    if (error) { return error }
    const out: unknown[] = []
    for (const [i, r] of rows.entries()) {
        const row = r as Record<string, unknown>
        if (row.bbox === undefined) { out.push(row); continue }
        // The plugin-api check (isMasterBBox) is a copy of ParseLonLatBoxes. If they disagree and the value cannot be parsed, the row is not copied instead of silently becoming NULL.
        const bbox = ParseLonLatBoxes(row.bbox)
        if (!bbox) { return `line ${i + 1}: invalid bbox` }
        out.push({ ...row, bbox })
    }
    return out
}

const VERSIONS_SQL = "SELECT master_id, sha256 FROM $T{region_master_versions}"

/**
 * SECURITY (SQL): rows are passed as one JSON array ($2) and turned into columns with jsonb_to_recordset (values are never embedded in SQL).
 * PostGIS functions are qualified with the extension's schema (the connection's search_path is pg_catalog, pg_temp). bbox (an array of one
 * or two boxes, normalized by readRows) becomes a MultiPolygon of one rectangle per box, in array order. The shape is read from TWKB,
 * set to 4326 and made a MultiPolygon (if it is not a polygon the INSERT fails on the column type and the whole transaction rolls back).
 */
const insertSql = (postgis: string) => {
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    return `INSERT INTO $T{region_masters} (master_id, level, code, parent_code, name, valid_from, valid_to, bbox, point, geom, extra)
        SELECT $1::text, r.level, r.code, r.parent, r.name,
            COALESCE(r."validFrom"::date, '-infinity'::date), COALESCE(r."validTo"::date, 'infinity'::date),
            (SELECT ${fn("ST_Multi")}(${fn("ST_Collect")}(${fn("ST_MakeEnvelope")}((b.v->>0)::float8, (b.v->>1)::float8, (b.v->>2)::float8, (b.v->>3)::float8, 4326) ORDER BY b.i))
                FROM pg_catalog.jsonb_array_elements(r.bbox) WITH ORDINALITY AS b(v, i)),
            CASE WHEN r.point IS NULL THEN NULL ELSE ${fn("ST_SetSRID")}(${fn("ST_MakePoint")}((r.point->>0)::float8, (r.point->>1)::float8), 4326) END,
            CASE WHEN r.geometry IS NULL THEN NULL ELSE ${fn("ST_Multi")}(${fn("ST_SetSRID")}(${fn("ST_GeomFromTWKB")}(pg_catalog.decode(r.geometry, 'base64')), 4326)) END,
            r.extra
        FROM pg_catalog.jsonb_to_recordset($2::jsonb) AS r(level text, code text, parent text, name jsonb, "validFrom" text, "validTo" text, bbox jsonb, point jsonb, geometry text, extra jsonb)`
}

const UPSERT_VERSION_SQL = `INSERT INTO $T{region_master_versions} (master_id, pack_id, pack_version, sha256, row_count)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (master_id) DO UPDATE SET pack_id = EXCLUDED.pack_id, pack_version = EXCLUDED.pack_version, sha256 = EXCLUDED.sha256,
        row_count = EXCLUDED.row_count, loaded_at = pg_catalog.clock_timestamp()`

/** Copies inside the transaction already started on the given connection (the caller COMMITs). With removeStale, masters of packs that are no longer enabled are deleted. */
const syncIn = async (client: pgClient, removeStale: boolean): Promise<MasterSyncResult> => {
    const lock = AdvisoryLockArgs("region_masters")
    await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
    const { files, failed } = masterFiles()
    // If another process copied while we waited, the version is already the same here.
    const current = new Map((await Rows<{ master_id: string, sha256: string }>(VERSIONS_SQL, [], client) ?? []).map(r => [r.master_id, r.sha256]))
    const result: MasterSyncResult = { loaded: [], removed: [], unchanged: [], failed }
    let postgis: string | null | undefined
    for (const f of files) {
        if (current.get(f.def.id) === f.sha256) { result.unchanged.push(f.def.id); continue }
        const rows = readRows(f)
        if (typeof rows === "string") { failed.push({ id: f.def.id, error: rows }); continue }
        postgis ??= await PostgisSchema(client)
        if (!postgis) { throw new Error("PostGIS is not installed") }
        await Query({ text: "DELETE FROM $T{region_masters} WHERE master_id = $1", values: [f.def.id] }, client)
        for (let i = 0; i < rows.length; i += INSERT_BATCH) {
            await Query({ text: insertSql(postgis), values: [f.def.id, JSON.stringify(rows.slice(i, i + INSERT_BATCH))] }, client)
        }
        await Query({ text: UPSERT_VERSION_SQL, values: [f.def.id, f.pack.manifest.id, f.pack.manifest.version, f.sha256, rows.length] }, client)
        result.loaded.push(f.def.id)
    }
    // Masters of packs that are no longer enabled (ones that could not be read stay as the previous copy).
    const keep = new Set([...files.map(f => f.def.id), ...failed.map(f => f.id)])
    const stale = [...current.keys()].filter(id => !keep.has(id))
    if (removeStale && stale.length) {
        await Query({ text: "DELETE FROM $T{region_masters} WHERE master_id = ANY($1::text[])", values: [stale] }, client)
        await Query({ text: "DELETE FROM $T{region_master_versions} WHERE master_id = ANY($1::text[])", values: [stale] }, client)
        result.removed.push(...stale)
    }
    return result
}

const logResult = (label: string, r: MasterSyncResult) => {
    if (r.loaded.length || r.removed.length) { console.log("[REGION_MASTERS]", label, `loaded: ${r.loaded.join(", ") || "-"}`, `removed: ${r.removed.join(", ") || "-"}`) }
    for (const f of r.failed) { console.warn("[REGION_MASTERS]", label, `master "${f.id}" is not loaded: ${f.error}`) }
}

/**
 * Copies the masters. With client, on that connection (setup and the upgrade CLI; this function begins and ends the transaction, and the
 * caller does SET ROLE to the owner role); without it, on the api connection. Failures are thrown (after rolling back). With removeStale: false,
 * masters of packs that are no longer enabled are not deleted (the upgrade CLI: if the CLI environment's regions differ from the api's, it
 * could delete the api's masters, so deletion is left to the copy the api makes before an import).
 */
export const SyncRegionMasters = async (client?: pg.Client, label = "sync", { removeStale = true }: { removeStale?: boolean } = {}): Promise<MasterSyncResult> => {
    if (client) {
        await client.query("BEGIN")
        try {
            const result = await syncIn(client, removeStale)
            await client.query("COMMIT")
            logResult(label, result)
            return result
        } catch (e) {
            try { await client.query("ROLLBACK") } catch { /* noop */ }
            throw e
        }
    }
    const pooled = await Client(true)
    try {
        const result = await syncIn(pooled, removeStale)
        await Query({ text: "COMMIT" }, pooled)
        logResult(label, result)
        return result
    } finally {
        await RollbackAndRelease(pooled)
    }
}

/** Whether the versions match (reads the versions table once, without taking the lock). */
const upToDate = async (): Promise<boolean> => {
    const { files } = masterFiles()
    const current = new Map((await Rows<{ master_id: string, sha256: string }>(VERSIONS_SQL) ?? []).map(r => [r.master_id, r.sha256]))
    const active = new Set(MasterEntries().map(e => e.def.id))
    return files.every(f => current.get(f.def.id) === f.sha256) && [...current.keys()].every(id => active.has(id))
}

let ensuring: Promise<void> | null = null

const ensure = async (): Promise<void> => {
    try {
        if (!MasterEntries().length && !(await Rows(VERSIONS_SQL))?.length) { return }
        if (await upToDate()) { return }
        await SyncRegionMasters(undefined, "ensure")
    } catch (e) {
        console.warn("[REGION_MASTERS]", "could not load the region masters", (e as Error)?.message ?? e)
    }
}

/**
 * Called before an import (before the scope list, code_join and so on read the masters): copies if there is no copy or the version differs
 * (including replaced data). Reads the versions table every time (to follow DB connection changes and copies made by other processes, the
 * result of the check is not kept in the process). Concurrent calls in the same process are merged into one. Failures are only logged
 * (the code that reads the masters decides how to treat a missing master).
 */
export const EnsureRegionMasters = (): Promise<void> => {
    ensuring ??= ensure().finally(() => { ensuring = null })
    return ensuring
}

/** Version of a copied master (a row of region_master_versions; null if none). Checked before a master is used in place of boundaries. */
export const LoadedMasterVersion = async (id: string, client?: pgClient): Promise<{ pack_id: string, pack_version: string, sha256: string } | null> =>
    (await Rows<{ pack_id: string, pack_version: string, sha256: string }>("SELECT pack_id, pack_version, sha256 FROM $T{region_master_versions} WHERE master_id = $1", [id], client))?.[0] ?? null

/** Master used in place of boundaries (CodeKeyDef.reference.master): value -> key expression. The value column is code or a key of extra (the MASTER_NAME_RE shape; already validated at registration). */
const masterKeySql = (def: CodeKeyMasterDef, codeKey: string) =>
    CodeJoinKeySql(def.codeKey ?? codeKey, !def.value || def.value === "code" ? "m.code" : `(m.extra ->> ${pg.escapeLiteral(def.value.slice("extra.".length))})`)

/** Orders versions: the one valid on that day (day is a parameter reference) first, otherwise the nearest by date (infinite ends are not subtracted: only the difference to a finite end when d is outside the range). */
const versionOrder = (day: string) => `(m.valid_from <= ${day}::date AND ${day}::date < m.valid_to) DESC,
        CASE WHEN ${day}::date < m.valid_from THEN m.valid_from - ${day}::date WHEN ${day}::date >= m.valid_to THEN ${day}::date - m.valid_to + 1 ELSE 0 END,
        m.valid_to DESC`

/** One region of the export area (MasterAreaRows). k is the reference-data key (when keyDef is given); g is the shape as EWKB (hex; null if no version has a shape). */
export interface MasterAreaRow { level: string, code: string, k: string | null, g: string | null }

/**
 * Master rows of the specified regions (level and code) for a data export area. One version per region: the one valid today (MasterToday)
 * with a shape, otherwise the nearest by date with a shape, otherwise the one nearest to today (g is null). Regions not in the master are not returned.
 * With keyDef (the code key that links a region to reference-data boundaries), the reference-data key (k) is also returned. client is the api connection (kazamap_app).
 * SECURITY (SQL): master, level, code and dates are parameters. The key expression is the pack's keySql (the same as code_join).
 */
export const MasterAreaRows = async (
    master: string, regions: { level: string, code: string }[], keyDef: { def: CodeKeyMasterDef, codeKey: string } | null, client: pgClient,
): Promise<MasterAreaRow[]> => {
    const postgis = await PostgisSchema(client)
    if (!postgis) { throw new Error("PostGIS is not installed") }
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    return await Rows<MasterAreaRow>(`
        SELECT DISTINCT ON (m.level, m.code) m.level, m.code, ${keyDef ? masterKeySql(keyDef.def, keyDef.codeKey) : "NULL::text"} AS k,
            CASE WHEN m.geom IS NULL THEN NULL ELSE pg_catalog.encode(${fn("ST_AsEWKB")}(m.geom), 'hex') END AS g
        FROM $T{region_masters} AS m
        JOIN ROWS FROM (pg_catalog.unnest($2::text[]), pg_catalog.unnest($3::text[])) AS r(level, code) ON r.level = m.level AND r.code = m.code
        WHERE m.master_id = $1
        ORDER BY m.level, m.code, m.geom IS NOT NULL DESC, ${versionOrder("$4")}`,
    [master, regions.map(r => r.level), regions.map(r => r.code), MasterToday(master)], client) ?? []
}

/** One row of a table built from a master level (MasterLevelRows). name is the name per language; g is the shape as EWKB (hex; null if no version has a shape). */
export interface MasterLevelRow { code: string, name: Record<string, string>, g: string | null }

/**
 * Rows of a table built from a master level: one row per region of the level that is valid today (MasterToday). The name is from that
 * valid version; the shape is from the version with a shape nearest to today (null if none). client is the api connection (kazamap_app;
 * the user's role is not used to read the master, because region data is not user data; the caller writes with the user's role).
 * SECURITY (SQL): master, level and date are parameters.
 */
export const MasterLevelRows = async (master: string, level: string, client: pgClient): Promise<MasterLevelRow[]> => {
    const postgis = await PostgisSchema(client)
    if (!postgis) { throw new Error("PostGIS is not installed") }
    return await Rows<MasterLevelRow>(`
        SELECT DISTINCT ON (cur.code) cur.code, cur.name,
            CASE WHEN m.geom IS NULL THEN NULL ELSE pg_catalog.encode(${pg.escapeIdentifier(postgis)}.ST_AsEWKB(m.geom), 'hex') END AS g
        FROM $T{region_masters} AS cur
        LEFT JOIN $T{region_masters} AS m ON m.master_id = cur.master_id AND m.level = cur.level AND m.code = cur.code AND m.geom IS NOT NULL
        WHERE cur.master_id = $1 AND cur.level = $2 AND cur.valid_from <= $3::date AND $3::date < cur.valid_to
        ORDER BY cur.code, ${versionOrder("$3")}`,
    [master, level, MasterToday(master)], client) ?? []
}

/** Name columns from a master: name is in the master pack's recommended language (else English, else the first); name_en is English (null if none). */
export const MasterFillNames = (master: string, name: Record<string, string>): { name: string | null, name_en: string | null } => {
    const locale = MasterEntries().find(e => e.def.id === master)?.pack.manifest.recommended?.locale
    return {
        name: (locale ? name[locale] : undefined) ?? name.en_US ?? Object.values(name)[0] ?? null,
        name_en: name.en_US ?? null,
    }
}

/** Cache of the shapes read (per master, level, value, date and sha256; a few MB for a whole country, so only the newest few are kept). */
const boundaryCache = new Map<string, { k: string, g: string }[]>()
const BOUNDARY_CACHE_MAX = 4

/**
 * All keys that have a shape for a master used in place of boundaries (all are read before moving to the import connection). One
 * version per key: the one valid on asOf (the master's today, MasterToday, when absent), and if that version has no shape, the nearest
 * by date (the newer one if equally near). With withGeometry, the shape (TWKB as base64; kept in the process while the copy has the same
 * version) is also returned. client is the api connection (kazamap_app; the user's role is not used to read the master).
 * SECURITY (SQL): the key expression is the pack's keySql (it only wraps the value expression, and is also applied to the user's value column in code_join). The date is a parameter.
 */
export const MasterBoundaries = async (
    def: CodeKeyMasterDef, codeKey: string, asOf: string | null, withGeometry: boolean, sha256: string, client: pgClient,
): Promise<{ k: string, g: string | null }[]> => {
    const day = asOf ?? MasterToday(def.master)
    const cacheKey = JSON.stringify([def.master, def.levels, def.value ?? "code", def.codeKey ?? codeKey, day, sha256])
    const cached = withGeometry ? boundaryCache.get(cacheKey) : undefined
    if (cached) { return cached }
    const postgis = await PostgisSchema(client)
    if (!postgis) { throw new Error("PostGIS is not installed") }
    const g = withGeometry ? `pg_catalog.encode(${pg.escapeIdentifier(postgis)}.ST_AsTWKB(m.geom, 5), 'base64')` : "NULL::text"
    const order = versionOrder("$3")
    const rows = await Rows<{ k: string, g: string | null }>(`
        SELECT DISTINCT ON (m.k) m.k, ${g} AS g
        FROM (SELECT ${masterKeySql(def, codeKey)} AS k, m.geom, m.valid_from, m.valid_to FROM $T{region_masters} AS m
              WHERE m.master_id = $1 AND m.level = ANY($2::text[]) AND m.geom IS NOT NULL) AS m
        WHERE m.k IS NOT NULL
        ORDER BY m.k, ${order}`, [def.master, def.levels, day], client) ?? []
    if (withGeometry) {
        boundaryCache.delete(cacheKey)
        boundaryCache.set(cacheKey, rows as { k: string, g: string }[])
        while (boundaryCache.size > BOUNDARY_CACHE_MAX) { boundaryCache.delete(boundaryCache.keys().next().value!) }
    }
    return rows
}

/** A master row the geocoder stage looks up (one result of MasterPoints). extra holds only the keys that were read (missing keys are null). */
export interface MasterPointRow { code: string, extra: Record<string, string | null>, x: number, y: number }

/**
 * Master rows the geocoder stage looks up: rows of the given levels that are valid today (MasterToday) and have a representative point.
 * extraKeys are the extra keys to read (the MASTER_NAME_RE shape; already validated at registration). client is the api connection
 * (kazamap_app; the user's role is not used to read the master).
 * SECURITY (SQL): master, levels, keys and dates are parameters (keys are passed as array elements on the right-hand side of jsonb ->>).
 */
export const MasterPoints = async (master: string, levels: string[], extraKeys: string[], client: pgClient): Promise<MasterPointRow[]> => {
    const postgis = await PostgisSchema(client)
    if (!postgis) { throw new Error("PostGIS is not installed") }
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const rows = await Rows<{ code: string, extra: (string | null)[], x: number, y: number }>(`
        SELECT m.code, ARRAY(SELECT m.extra ->> k FROM pg_catalog.unnest($3::text[]) WITH ORDINALITY AS kz(k, i) ORDER BY kz.i) AS extra,
            ${fn("ST_X")}(m.point) AS x, ${fn("ST_Y")}(m.point) AS y
        FROM $T{region_masters} AS m
        WHERE m.master_id = $1 AND m.level = ANY($2::text[]) AND m.point IS NOT NULL AND m.valid_from <= $4::date AND $4::date < m.valid_to
        ORDER BY m.level, m.code`, [master, levels, extraKeys, MasterToday(master)], client) ?? []
    return rows.map(r => ({ code: r.code, extra: Object.fromEntries(extraKeys.map((k, i) => [k, r.extra[i] ?? null])), x: Number(r.x), y: Number(r.y) }))
}

/** State of a key in the master. valid_to is the end of the last version (null if valid today); shape is whether any version has a shape; name is the name of the last version. */
export interface MasterKeyState { valid_to: string | null, shape: boolean, name: Record<string, string> }

/**
 * State of each key in the master (lets a join estimate tell "does not exist" from "was abolished (when)"). Keys not in the master are not in the Map.
 * client is the api connection (kazamap_app).
 * SECURITY (SQL): the key expression is the same as MasterBoundaries. The array of keys is a parameter.
 */
export const MasterKeyStates = async (def: CodeKeyMasterDef, codeKey: string, keys: string[], client?: pgClient): Promise<Map<string, MasterKeyState>> => {
    if (keys.length === 0) { return new Map() }
    const rows = await Rows<{ k: string, valid_to: string | null, shape: boolean, name: Record<string, string> }>(`
        SELECT m.k, CASE WHEN max(m.valid_to) <= $4::date THEN max(m.valid_to)::text END AS valid_to,
            bool_or(m.shape) AS shape, (pg_catalog.array_agg(m.name ORDER BY m.valid_to DESC, m.valid_from DESC))[1] AS name
        FROM (SELECT ${masterKeySql(def, codeKey)} AS k, m.valid_from, m.valid_to, m.geom IS NOT NULL AS shape, m.name FROM $T{region_masters} AS m
              WHERE m.master_id = $1 AND m.level = ANY($2::text[])) AS m
        WHERE m.k = ANY($3::text[])
        GROUP BY m.k`, [def.master, def.levels, keys, MasterToday(def.master)], client) ?? []
    return new Map(rows.map(r => [r.k, { valid_to: r.valid_to, shape: r.shape, name: r.name }]))
}

/** The area a point falls in (one result of LocateInMaster). names are the names per level position of the master (in the order of MasterDef.levels, down to the point's lowest level; null for a missing level). */
export interface MasterLocated { k: string, names: (string | null)[] }

/**
 * Finds the area a point (longitude, latitude; 4326) falls in, using the shapes of the versions valid today (MasterToday), when scoring
 * SRIDs without boundary reference data. Picks the area of the lowest level and returns the names of its ancestors (in locale) by
 * following parents. A parent is in any of the upper levels. client is the api connection (kazamap_app).
 * SECURITY (SQL): the point, master, levels and dates are parameters. The key expression is the same as MasterBoundaries.
 */
export const LocateInMaster = async (def: CodeKeyMasterDef, codeKey: string, points: [number, number][], locale: string, client: pgClient): Promise<(MasterLocated | null)[]> => {
    if (points.length === 0) { return [] }
    const postgis = await PostgisSchema(client)
    if (!postgis) { throw new Error("PostGIS is not installed") }
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const day = MasterToday(def.master)
    // Level order follows the master's definition (even if CodeKeyMasterDef.levels skips levels, ancestors are searched in all levels of the master).
    const order = MasterOf(def.master)?.levels.map(l => l.id) ?? def.levels
    type Row = { i: string, k: string | null, level: string | null, parent: string | null, name: string | null }
    const hits = await Rows<Row>(`
        SELECT p.i::text AS i, h.k, h.level, h.parent_code AS parent, h.name ->> $5 AS name
        FROM ROWS FROM (pg_catalog.unnest($3::float8[]), pg_catalog.unnest($4::float8[])) WITH ORDINALITY AS p(x, y, i)
        LEFT JOIN LATERAL (
            SELECT ${masterKeySql(def, codeKey)} AS k, m.level, m.parent_code, m.name
            FROM $T{region_masters} AS m
            WHERE m.master_id = $1 AND m.level = ANY($2::text[]) AND m.valid_from <= $6::date AND $6::date < m.valid_to AND m.geom IS NOT NULL
              AND ${fn("ST_Intersects")}(m.geom, ${fn("ST_SetSRID")}(${fn("ST_MakePoint")}(p.x, p.y), 4326))
            ORDER BY pg_catalog.array_position($7::text[], m.level) DESC
            LIMIT 1
        ) AS h ON true
        ORDER BY p.i`, [def.master, def.levels, points.map(p => p[0]), points.map(p => p[1]), locale, day, order], client) ?? []
    // Follow the ancestors (the row of the upper level for each code, valid on the same day).
    type Node = { level: string, code: string, parent: string | null, name: string | null }
    const byCode = new Map<string, Node[]>()
    const looked = new Set<string>()
    const parentOf = (level: string, parent: string | null): Node | null => {
        if (!parent) { return null }
        const at = order.indexOf(level)
        // The nearest of the upper levels.
        return _.maxBy((byCode.get(parent) ?? []).filter(n => order.indexOf(n.level) < at), n => order.indexOf(n.level)) ?? null
    }
    for (let pending = _.uniq(hits.flatMap(h => h.parent ? [h.parent] : [])); pending.length > 0;) {
        pending.forEach(c => looked.add(c))
        const rows = await Rows<Node>(`
            SELECT m.level, m.code, m.parent_code AS parent, m.name ->> $3 AS name
            FROM $T{region_masters} AS m
            WHERE m.master_id = $1 AND m.code = ANY($2::text[]) AND m.level = ANY($5::text[]) AND m.valid_from <= $4::date AND $4::date < m.valid_to`,
            [def.master, pending, locale, day, order], client) ?? []
        rows.forEach(r => byCode.set(r.code, [...byCode.get(r.code) ?? [], r]))
        pending = _.uniq(rows.flatMap(r => r.parent && !looked.has(r.parent) ? [r.parent] : []))
    }
    return hits.map(h => {
        if (!h.k || !h.level) { return null }
        const names: (string | null)[] = order.map(() => null)
        const at = order.indexOf(h.level)
        if (at < 0) { return null }
        names[at] = h.name
        for (let n = parentOf(h.level, h.parent); n; n = parentOf(n.level, n.parent)) { names[order.indexOf(n.level)] = n.name }
        return { k: h.k, names: names.slice(0, at + 1) }
    })
}

// ------------------------------------------------------------------ map search box: look up by name

/** One search result (a master row; label joins the ancestors' names). */
export interface MasterPlace {
    master: string
    level: string
    code: string
    label: string
    lng: number
    lat: number
    /** [west, south, east, north] (null for a row without a shape). */
    bbox: [number, number, number, number] | null
}

/** Turns LIKE special characters into literal characters (escape is \). */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`)

/** Lowest score for a similarity candidate (only added when there is no prefix or substring match at all), from 0 to 1. A little stricter than pg_trgm's default % threshold of 0.3, so names that only share the same upper level (such as a city in the same prefecture) do not match. */
const TRGM_MIN_SCORE = 0.4

/** Normalizes for search: NFKC, lowercase, whitespace removed (the name side does lower and whitespace removal in SQL). */
export const SearchKey = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "")

// In-memory name index. A substring match on the full name cannot use a DB index, and running the recursion that joins ancestors over every
// row each time is slow (measured: 0.15-0.65 s for the Japanese master in dev, about 3.7 s for about 40,000 US rows). Masters only change when
// they are copied (setup, upgrade, before an import), so one name index is kept in api memory (per master and locale; rebuilt when the
// sha256 in the versions table or the date changes). It is built once on first use (1-4 s for the US) and takes a few ms afterwards.
// No column or index is added to the DB (the result of nameJoin per locale cannot be stored in a column, and it works the same with or without pg_trgm).

interface MasterNameRow extends MasterPlace {
    depth: number
    /** Parent code (null at the top level) and this row's own name for display (for the tree list). */
    parent: string | null
    own: string
    /** Name for search: ancestors joined, and the row's own name (the same as lower and whitespace removal in SQL). */
    fullKey: string
    ownKey: string
    /** Reading (kana) for search (SearchReadingKey). The full key joins the readings of all ancestors. Empty if there is no reading or an ancestor lacks one. */
    kanaKey: string
    ownKanaKey: string
    /** Trigram set for similarity (built when first needed). */
    triFull?: Set<string>
    triOwn?: Set<string>
}
const nameIndexes = new Map<string, { day: string, sha: string, rows: MasterNameRow[] }>()

const masterNameRows = async (master: string, locale: string, client: pgClient): Promise<MasterNameRow[] | null> => {
    const def = MasterOf(master)
    if (!def) { return null }
    const sha = (await LoadedMasterVersion(master, client))?.sha256
    if (!sha) { return null }
    const day = MasterToday(master)
    const at = `${master}|${locale}`
    const cached = nameIndexes.get(at)
    if (cached && cached.day === day && cached.sha === sha) { return cached.rows }
    const postgis = await PostgisSchema(client)
    if (!postgis) { return null }
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const join = def.nameJoin?.[locale] ?? { separator: " ", order: "top_down" as const }
    const rows = await Rows<{ code: string, level: string, label: string, depth: number, parent: string | null, own: string, kana: string | null, own_kana: string | null, full_key: string, own_key: string, x: number, y: number, bbox: (number | null)[] | null }>(`
        WITH RECURSIVE cur AS (
            SELECT m.level, m.code, m.parent_code, m.point, m.bbox,
                COALESCE(m.name ->> $3, (SELECT kz.value FROM pg_catalog.jsonb_each_text(m.name) AS kz LIMIT 1)) AS n,
                m.extra ->> 'kana' AS k
            FROM $T{region_masters} AS m
            WHERE m.master_id = $1 AND m.valid_from <= $2::date AND $2::date < m.valid_to
        ), chain AS (
            SELECT c.code AS leaf, c.parent_code AS next, c.n, c.k, 0 AS depth FROM cur AS c
            UNION ALL
            SELECT ch.leaf, p.parent_code, p.n, p.k, ch.depth + 1 FROM chain AS ch JOIN cur AS p ON p.code = ch.next WHERE ch.depth < 5
        ), named AS (
            SELECT ch.leaf AS code, pg_catalog.string_agg(ch.n, $4::text ORDER BY CASE WHEN $5::text = 'top_down' THEN -ch.depth ELSE ch.depth END) AS label,
                pg_catalog.count(*) AS depth,
                -- No reading if any ancestor lacks one (a prefix match on a partial reading would hit another name). No separator (kana take no spaces)
                CASE WHEN pg_catalog.count(ch.k) = pg_catalog.count(*)
                    THEN pg_catalog.string_agg(ch.k, '' ORDER BY CASE WHEN $5::text = 'top_down' THEN -ch.depth ELSE ch.depth END) END AS kana
            FROM chain AS ch GROUP BY ch.leaf
        )
        SELECT c.level, c.code, nm.label, nm.depth, c.parent_code AS parent, c.n AS own, nm.kana, c.k AS own_kana,
            pg_catalog.replace(pg_catalog.lower(nm.label), ' ', '') AS full_key, pg_catalog.replace(pg_catalog.lower(c.n), ' ', '') AS own_key,
            ${fn("ST_X")}(c.point) AS x, ${fn("ST_Y")}(c.point) AS y,
            CASE WHEN c.bbox IS NULL THEN NULL ELSE ARRAY[${fn("ST_XMin")}(c.bbox), ${fn("ST_YMin")}(c.bbox), ${fn("ST_XMax")}(c.bbox), ${fn("ST_YMax")}(c.bbox)] END AS bbox
        FROM cur AS c JOIN named AS nm ON nm.code = c.code
        WHERE c.point IS NOT NULL`, [master, day, locale, join.separator, join.order], client) ?? []
    const built = rows.map((r): MasterNameRow => ({
        master, level: r.level, code: r.code, label: r.label, lng: Number(r.x), lat: Number(r.y),
        bbox: r.bbox && r.bbox.every(v => v !== null) ? r.bbox.map(Number) as [number, number, number, number] : null,
        depth: Number(r.depth), parent: r.parent, own: r.own, fullKey: r.full_key, ownKey: r.own_key,
        kanaKey: SearchReadingKey(r.kana ?? ""), ownKanaKey: SearchReadingKey(r.own_kana ?? ""),
    }))
    nameIndexes.set(at, { day, sha, rows: built })
    return built
}

/** Looks up the name index (same order as the SQL: full name match -> own name match -> own prefix -> full prefix -> substring; ties by upper level -> shorter name -> code). */
const searchMasterNameRows = (rows: MasterNameRow[], needle: string, contains: boolean, limit: number, kana: string | null = null): MasterPlace[] => {
    const hits: { r: MasterNameRow, rank: number }[] = []
    for (const r of rows) {
        let rank = r.fullKey === needle ? 0 : r.ownKey === needle ? 1 : r.ownKey.startsWith(needle) ? 2 : r.fullKey.startsWith(needle) ? 3 : contains && r.fullKey.includes(needle) ? 4 : -1
        // Reading: only for rows the name did not match, a prefix match on the reading (ranked after name matches).
        if (rank < 0 && kana && (r.ownKanaKey.startsWith(kana) || r.kanaKey.startsWith(kana))) {
            rank = r.kanaKey === kana ? 10 : r.ownKanaKey === kana ? 11 : r.ownKanaKey.startsWith(kana) ? 12 : 13
        }
        if (rank >= 0) { hits.push({ r, rank }) }
    }
    const byCode = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
    hits.sort((a, b) => a.rank - b.rank || a.r.depth - b.r.depth || a.r.label.length - b.r.label.length || byCode(a.r.code, b.r.code))
    return hits.slice(0, limit).map(({ r }) => ({ master: r.master, level: r.level, code: r.code, label: r.label, lng: r.lng, lat: r.lat, bbox: r.bbox }))
}

/** Trigrams counted like pg_trgm's similarity (search names have no whitespace so they are one word; two spaces are added in front and one behind, then every 3 characters). */
const trigrams = (s: string): Set<string> => {
    const cs = Array.from(`  ${s} `)
    const out = new Set<string>()
    for (let i = 0; i + 3 <= cs.length; i++) { out.add(cs[i] + cs[i + 1] + cs[i + 2]) }
    return out
}

const similarity = (a: Set<string>, b: Set<string>): number => {
    let n = 0
    for (const t of a) { if (b.has(t)) { n++ } }
    return n === 0 ? 0 : n / (a.size + b.size - n)
}

/**
 * Spelling variants (only when there is no prefix or substring match at all): computes similarity on the name index. It does not rely
 * on the DB's pg_trgm (it works the same on a DB without the extension or with a C ctype, and no SQL is run, so it takes tens of ms even for about 40,000 US rows).
 * Points at or above TRGM_MIN_SCORE count.
 */
const similarMasterNameRows = (rows: MasterNameRow[], needle: string, limit: number): MasterPlace[] => {
    const want = trigrams(needle)
    const hits: { r: MasterNameRow, score: number }[] = []
    for (const r of rows) {
        const score = Math.max(similarity(want, r.triOwn ??= trigrams(r.ownKey)), similarity(want, r.triFull ??= trigrams(r.fullKey)))
        if (score >= TRGM_MIN_SCORE) { hits.push({ r, score }) }
    }
    const byCode = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
    hits.sort((a, b) => b.score - a.score || a.r.depth - b.r.depth || a.r.label.length - b.r.label.length || byCode(a.r.code, b.r.code))
    return hits.slice(0, limit).map(({ r }) => ({ master: r.master, level: r.level, code: r.code, label: r.label, lng: r.lng, lat: r.lat, bbox: r.bbox }))
}

/**
 * Looks up master rows by name (the standard search). First looks in the in-memory name index (prefix and substring matches), and if
 * there are none adds spelling variants (similarity) on the same index (no SQL is run). If the index cannot be built (no version, or PostGIS not found), SQL is used.
 */
export const SearchMasterPlaces = async (
    master: string, key: string, locale: string, limit: number, client: pgClient,
): Promise<MasterPlace[]> => {
    const needle = SearchKey(key)
    if (!needle) { return [] }
    const rows = await masterNameRows(master, locale, client)
    if (!rows) { return searchMasterPlacesSql(master, key, locale, limit, client) }
    const contains = [...needle].length >= 3
    // If the input is only a reading (kana) of two or more characters, also look up the reading by prefix (no substring or similarity). The SQL path (when the index cannot be built) does not look up readings.
    const kana = IsReadingQuery(key) && [...SearchReadingKey(key)].length >= 2 ? SearchReadingKey(key) : null
    const found = searchMasterNameRows(rows, needle, contains, limit, kana)
    if (found.length || !contains) { return found }
    return similarMasterNameRows(rows, needle, limit)
}

/**
 * Looks up master rows by name (the standard search: down to cities, states and counties without importing anything). Rows that are valid
 * today (MasterToday) and have a representative point. The name is in locale (else the first one present), joined with the ancestors' names by the nameJoin rule.
 * Matching: with 3 or more input characters, a substring of the full name; with 1 or 2, only a prefix of the own name or the full name (so a short input does not match everything).
 * Order: full name match -> own name match -> own name prefix -> full name prefix -> substring; ties by upper level -> shorter name -> code.
 * A parent is in any of the upper levels (joined by code). client is the api connection (kazamap_app; the user's role does not read region_masters).
 * SECURITY (SQL): master, date, locale, separator and input are all parameters (LIKE special characters are escaped with likeEscape).
 */
const searchMasterPlacesSql = async (
    master: string, key: string, locale: string, limit: number, client: pgClient,
): Promise<MasterPlace[]> => {
    const needle = SearchKey(key)
    if (!needle) { return [] }
    const def = MasterOf(master)
    if (!def) { return [] }
    const postgis = await PostgisSchema(client)
    if (!postgis) { return [] }
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const join = def.nameJoin?.[locale] ?? { separator: " ", order: "top_down" as const }
    const contains = [...needle].length >= 3
    // Only when pg_trgm is available, add spelling variants (similarity candidates) for inputs of 3 or more characters. Without it, only prefix and substring matches.
    const trgm = contains ? await TrgmSchema(client) : null
    const tfn = (name: string) => `${pg.escapeIdentifier(trgm ?? "")}.${name}`
    const score = trgm ? `GREATEST(${tfn("similarity")}(h.own_key, $7), ${tfn("similarity")}(h.full_key, $7))` : "0"
    const esc = likeEscape(needle)
    const ESC = "ESCAPE '\\'"
    const rows = await Rows<{ code: string, level: string, label: string, x: number, y: number, bbox: (number | null)[] | null }>(`
        WITH RECURSIVE cur AS (
            SELECT m.level, m.code, m.parent_code, m.point, m.bbox,
                COALESCE(m.name ->> $3, (SELECT kz.value FROM pg_catalog.jsonb_each_text(m.name) AS kz LIMIT 1)) AS n
            FROM $T{region_masters} AS m
            WHERE m.master_id = $1 AND m.valid_from <= $2::date AND $2::date < m.valid_to
        ), chain AS (
            SELECT c.code AS leaf, c.parent_code AS next, c.n, 0 AS depth FROM cur AS c
            UNION ALL
            SELECT ch.leaf, p.parent_code, p.n, ch.depth + 1 FROM chain AS ch JOIN cur AS p ON p.code = ch.next WHERE ch.depth < 5
        ), named AS (
            SELECT ch.leaf AS code, pg_catalog.string_agg(ch.n, $4::text ORDER BY CASE WHEN $5::text = 'top_down' THEN -ch.depth ELSE ch.depth END) AS label,
                pg_catalog.count(*) AS depth
            FROM chain AS ch GROUP BY ch.leaf
        ), hit AS (
            SELECT c.level, c.code, nm.label, nm.depth, c.n,
                pg_catalog.replace(pg_catalog.lower(nm.label), ' ', '') AS full_key, pg_catalog.replace(pg_catalog.lower(c.n), ' ', '') AS own_key,
                ${fn("ST_X")}(c.point) AS x, ${fn("ST_Y")}(c.point) AS y,
                CASE WHEN c.bbox IS NULL THEN NULL ELSE ARRAY[${fn("ST_XMin")}(c.bbox), ${fn("ST_YMin")}(c.bbox), ${fn("ST_XMax")}(c.bbox), ${fn("ST_YMax")}(c.bbox)] END AS bbox
            FROM cur AS c JOIN named AS nm ON nm.code = c.code
            WHERE c.point IS NOT NULL
        )
        SELECT h.code, h.level, h.label, h.x, h.y, h.bbox
        FROM hit AS h
        WHERE h.full_key LIKE $6 || '%' ${ESC} OR h.own_key LIKE $6 || '%' ${ESC}
            ${contains ? `OR h.full_key LIKE '%' || $6 || '%' ${ESC}` : ""}
            ${trgm ? `OR (${score} >= ${TRGM_MIN_SCORE} AND NOT EXISTS (
                SELECT 1 FROM hit AS h2 WHERE h2.full_key LIKE '%' || $6 || '%' ${ESC} OR h2.own_key LIKE $6 || '%' ${ESC}))` : ""}
        ORDER BY CASE WHEN h.full_key = $7 THEN 0 WHEN h.own_key = $7 THEN 1 WHEN h.own_key LIKE $6 || '%' ${ESC} THEN 2
                      WHEN h.full_key LIKE $6 || '%' ${ESC} THEN 3
                      WHEN h.full_key LIKE '%' || $6 || '%' ${ESC} THEN 4 ELSE 5 END,
            ${trgm ? `${score} DESC,` : ""}
            h.depth, pg_catalog.length(h.label), h.code
        LIMIT $8`, [master, MasterToday(master), locale, join.separator, join.order, esc, needle, limit], client) ?? []
    return rows.map(r => ({
        master, level: r.level, code: r.code, label: r.label, lng: Number(r.x), lat: Number(r.y),
        bbox: r.bbox && r.bbox.every(v => v !== null) ? r.bbox.map(Number) as [number, number, number, number] : null,
    }))
}

/**
 * Outline of a master region picked in the search. Prefers the detail shape built by "build" (region_master_details; the source
 * boundary shape, the coarsest of the simplified zoom levels = the lightest); otherwise the master's simplified shape (geom; the version valid today). null if none.
 * It is a coarse shape, so the map only draws it lightly as a marker after moving there (not a precise boundary). Master, level and code are parameters.
 */
export const MasterPlaceOutline = async (master: string, level: string, code: string, client: pgClient): Promise<string | null> => {
    if (!MasterOf(master)) { return null }
    const postgis = await PostgisSchema(client)
    if (!postgis) { return null }
    const asJson = `${pg.escapeIdentifier(postgis)}.ST_AsGeoJSON`
    const detail = await Rows<{ g: string | null }>(`
        SELECT ${asJson}(d.geom, 5) AS g
        FROM $T{region_master_details} AS d
        WHERE d.master_id = $1 AND d.level = $2 AND d.code = $3
        ORDER BY d.zoom, d.source
        LIMIT 1`, [master, level, code], client) ?? []
    if (detail[0]?.g) { return detail[0].g }
    const rows = await Rows<{ g: string | null }>(`
        SELECT ${asJson}(m.geom, 5) AS g
        FROM $T{region_masters} AS m
        WHERE m.master_id = $1 AND m.level = $2 AND m.code = $3 AND m.valid_from <= $4::date AND $4::date < m.valid_to AND m.geom IS NOT NULL
        LIMIT 1`, [master, level, code, MasterToday(master)], client) ?? []
    return rows[0]?.g ?? null
}

// ------------------------------------------------------------------ map search box tree (picking down from the upper levels)

/** One row of the tree (a master row; label is the row's own name only, full joins the ancestors' names). */
export interface MasterTreeNode extends MasterPlace {
    own: string
    hasChildren: boolean
}

/**
 * Children of a master row (the top level if parent is null). Looks up the in-memory name index. With filter, narrows by a substring of
 * the own name (a substring per separator-delimited word; for a reading-only (kana) input, also a prefix of the reading). null if the index cannot be built.
 */
export const MasterChildren = async (master: string, parent: string | null, filter: string, locale: string, client: pgClient): Promise<MasterTreeNode[] | null> => {
    const def = MasterOf(master)
    if (!def) { return null }
    if (!(await LoadedMasterVersion(master, client))?.sha256) { return null }
    const postgis = await PostgisSchema(client)
    if (!postgis) { return null }
    const fn = (name: string) => `${pg.escapeIdentifier(postgis)}.${name}`
    const join = def.nameJoin?.[locale] ?? { separator: " ", order: "top_down" as const }
    // Only the children of the opened level are read with SQL (no full-name index is built: building one for about 40,000 US rows made merely opening the tree take seconds to over ten seconds).
    // The full name joins the child's name with the ancestors shared by the children of the same parent (up to 5 levels above the parent), looked up once. Whether a lower level exists is judged by whether the row has children.
    const day = MasterToday(master)
    const nameOf = `COALESCE(m.name ->> $3, (SELECT kz.value FROM pg_catalog.jsonb_each_text(m.name) AS kz LIMIT 1))`
    const ancestors = parent === null ? [] : await Rows<{ n: string | null }>(`
        WITH RECURSIVE up AS (
            SELECT m.parent_code, ${nameOf} AS n, 0 AS depth
            FROM $T{region_masters} AS m
            WHERE m.master_id = $1 AND m.code = $4 AND m.valid_from <= $2::date AND $2::date < m.valid_to
            UNION ALL
            SELECT m.parent_code, ${nameOf}, u.depth + 1
            FROM up AS u JOIN $T{region_masters} AS m ON m.master_id = $1 AND m.code = u.parent_code AND m.valid_from <= $2::date AND $2::date < m.valid_to
            WHERE u.depth < 4
        )
        SELECT n FROM up ORDER BY depth`, [master, day, locale, parent], client) ?? []
    // The nearest ancestor (the parent) first. With top_down, ordered from the farthest ancestor.
    const names = ancestors.map(a => a.n).filter((n): n is string => n !== null)
    const labelOf = (own: string) => (join.order === "top_down" ? [...names].reverse().concat(own) : [own, ...names]).join(join.separator)
    const raw = await Rows<{ code: string, level: string, own: string, own_kana: string | null, has_children: boolean, x: number, y: number, bbox: (number | null)[] | null }>(`
        SELECT m.level, m.code, ${nameOf} AS own, m.extra ->> 'kana' AS own_kana,
            EXISTS (SELECT 1 FROM $T{region_masters} AS ch WHERE ch.master_id = $1 AND ch.parent_code = m.code AND ch.valid_from <= $2::date AND $2::date < ch.valid_to) AS has_children,
            ${fn("ST_X")}(m.point) AS x, ${fn("ST_Y")}(m.point) AS y,
            CASE WHEN m.bbox IS NULL THEN NULL ELSE ARRAY[${fn("ST_XMin")}(m.bbox), ${fn("ST_YMin")}(m.bbox), ${fn("ST_XMax")}(m.bbox), ${fn("ST_YMax")}(m.bbox)] END AS bbox
        FROM $T{region_masters} AS m
        WHERE m.master_id = $1 AND m.valid_from <= $2::date AND $2::date < m.valid_to AND m.point IS NOT NULL
            AND ${parent === null ? "m.parent_code IS NULL" : "m.parent_code = $4"}`, parent === null ? [master, day, locale] : [master, day, locale, parent], client) ?? []
    const rows = raw.map(r => ({ ...r, label: labelOf(r.own) }))
    const needle = SearchKey(filter)
    const kana = IsReadingQuery(filter) && [...SearchReadingKey(filter)].length >= 1 ? SearchReadingKey(filter) : null
    return rows
        .filter(r => !needle || SearchKey(r.own).includes(needle) || (kana !== null && SearchReadingKey(r.own_kana ?? "").startsWith(kana)))
        // Order: if the master's childOrder is code, by code (jp: national local government codes = the conventional order, independent of the display language); otherwise by name
        // (the FIPS of US county subdivisions is not in name order; state and county FIPS are in name order already).
        .sort(MasterEntries().find(e => e.def.id === master)?.def.childOrder === "code" ? (a, b) => a.code < b.code ? -1 : a.code > b.code ? 1 : 0 : (a, b) => a.own.localeCompare(b.own, locale.replace("_", "-")) || (a.code < b.code ? -1 : 1))
        .map(r => ({
            master, level: r.level, code: r.code, label: r.label, own: r.own, lng: Number(r.x), lat: Number(r.y),
            bbox: r.bbox && r.bbox.every(v => v !== null) ? r.bbox.map(Number) as [number, number, number, number] : null, hasChildren: r.has_children,
        }))
}
