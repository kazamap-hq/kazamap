// Golden test for creating a table from a region master level (an import Plan with kind: "create" and fill: master).
// Runs even in builds without packs (registers a master with a synthetic pack, same shape as region_masters.ts).
// - Plan validation: a create with fill allows only the fixed columns and geometry (MASTER_FILL_COLUMNS, MASTER_FILL_GEOMETRY) and a well-formed level name
// - Runner (CreateTableIngestRunner -> WriteTableCreate): created with the user's role (the owner is the writing role); one row per region valid today in the master
//   (abolished regions are excluded; names in the preferred language and English; geometry from the version that has one); properties.created; row count
// - Rejections: unknown master/level (source_not_found), a role without CREATE on the schema, a table with the same name
//
//   cd api && npx tsx test/golden/table_from_master.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; after npm run golden:bootstrap). Creates and drops schema golden_tm. Data files are written to a temp directory.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { compareGolden, resetSql, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig, TEST_USER_UID } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "table_from_master.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

setupConfig({ import: { default_schema: "golden_tm" } })

const WRITER = "golden_tm_writer"
const READER = "golden_tm_reader"

const su = new pg.Client({ connectionString: SUPERUSER_URL })
await su.connect()
await su.query(`DROP SCHEMA IF EXISTS golden_tm CASCADE`)
await su.query(resetSql([WRITER, READER, "golden_tm_owner"]))
await su.query(`
    CREATE SCHEMA golden_tm AUTHORIZATION golden_tm_owner;
    GRANT USAGE, CREATE ON SCHEMA golden_tm TO ${WRITER};
    GRANT USAGE ON SCHEMA golden_tm TO ${READER};
    GRANT ${WRITER}, ${READER} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
    TRUNCATE ${SYSTEM_SCHEMA}.region_masters, ${SYSTEM_SCHEMA}.region_master_versions;
`)

const registry = await import("kazamap-shared/plugin/registry")
const { MASTER_FILL_COLUMNS, MASTER_FILL_GEOMETRY, ParseImportPlan } = await import("kazamap-shared/types/import")
const { SyncRegionMasters } = await import("../../src/manager/region_masters")
const { CreateTableIngestRunner } = await import("../../src/manager/ingest/runner")
const { Close } = await import("kazamap-shared/helpers/db")

// ------------------------------------------------------------------ Synthetic pack (preferred language is ja_JP)

const dataRoot = mkdtempSync(path.join(tmpdir(), "kazamap-golden-table-master-"))
const label = (s: string) => ({ en_US: s })
const twkb = async (wkt: string) => (await su.query<{ b: string }>(
    "SELECT pg_catalog.replace(pg_catalog.encode(public.ST_AsTWKB(public.ST_GeomFromText($1, 4326), 5), 'base64'), E'\\n', '') AS b", [wkt])).rows[0].b
const SQUARE = await twkb("POLYGON((140 40, 141 40, 141 41, 140 41, 140 40))")
const MULTI = await twkb("MULTIPOLYGON(((142 40, 143 40, 143 41, 142 40)), ((144 40, 145 40, 145 41, 144 40)))")
const dir = path.join(dataRoot, "zt", "data/masters")
mkdirSync(dir, { recursive: true })
writeFileSync(path.join(dir, "area.jsonl"), [
    { level: "pref", code: "01", name: { ja_JP: "甲県", en_US: "Ko" }, geometry: SQUARE },
    // The name comes from the current version, the geometry from the previous one (the current version has none).
    { level: "pref", code: "02", name: { ja_JP: "乙県（旧）", en_US: "Otsu (old)" }, validTo: "2020-01-01", geometry: MULTI },
    { level: "pref", code: "02", name: { ja_JP: "乙県" }, validFrom: "2020-01-01" },
    // Abolished regions are excluded.
    { level: "pref", code: "03", name: { ja_JP: "丙県" }, validTo: "2001-01-01", geometry: SQUARE },
    { level: "city", code: "01001", parent: "01", name: { ja_JP: "丁市" }, geometry: SQUARE },
].map(r => JSON.stringify(r)).join("\n") + "\n")
const loaded = registry.UsePluginModules([{
    manifest: { id: "zt", apiVersion: 1, version: "0.0.1", name: label("zt"), license: "Apache-2.0", recommended: { locale: "ja_JP" } },
    pack: { masters: [{
        id: "zt.area", label: label("area"), levels: [{ id: "pref", label: label("pref") }, { id: "city", label: label("city") }],
        file: "data/masters/area.jsonl", source: { name: label("golden"), license: "CC BY 4.0", attribution: "golden", asOf: "2024-01-31" },
    }] },
    dir: path.join(dataRoot, "zt"),
}] as never)
check("pack loads", !loaded.failures.length)
const synced = await SyncRegionMasters()
check("master synced", synced.loaded.includes("zt.area"))

// ------------------------------------------------------------------ Plan validation

const planOf = (table: string, patch: Record<string, unknown> = {}) => ({
    version: 1, kind: "create", target: { schema: "golden_tm", table, label: "pref" },
    columns: MASTER_FILL_COLUMNS.map(c => ({ ...c })), geometry: { ...MASTER_FILL_GEOMETRY },
    fill: { type: "master", master: "zt.area", level: "pref" }, ...patch,
})
const validate = (p: unknown) => {
    const r = ParseImportPlan(p)
    return r.ok ? "ok" : r.issues.map((i: any) => `${i.path.join(".")}: ${i.reason ?? i.code}`)
}
result["validation"] = {
    "the fixed shape": validate(planOf("x")),
    "column labels may be changed": validate(planOf("x", { columns: MASTER_FILL_COLUMNS.map(c => ({ ...c, label: c.name.toUpperCase() })) })),
    "column added": validate(planOf("x", { columns: [...MASTER_FILL_COLUMNS, { name: "extra", type: "text" }] })),
    "column type differs": validate(planOf("x", { columns: MASTER_FILL_COLUMNS.map(c => ({ ...c, type: c.name === "code" ? "integer" : c.type })) })),
    "geometry is a point": validate(planOf("x", { geometry: { type: "column", geom_type: "point" } })),
    "SRID differs": validate(planOf("x", { geometry: { ...MASTER_FILL_GEOMETRY, srid: 6668 } })),
    "no geometry": validate(planOf("x", { geometry: { type: "none" } })),
    "together with a structure copy": validate(planOf("x", { copied_from: "AAAA-BBBB-CCCC-DDDD" })),
    "shape of the level name": validate(planOf("x", { fill: { type: "master", master: "zt.area", level: "Pref!" } })),
    "unknown fill": validate(planOf("x", { fill: { type: "file" } })),
}

// ------------------------------------------------------------------ Runner

const run = async (p: Record<string, unknown>, pgRole = WRITER) => {
    const parsed = ParseImportPlan(p)
    if (!parsed.ok) { return { error: "invalid_plan" } }
    try {
        const r = await CreateTableIngestRunner({
            row: { plan: parsed.plan, pg_role: pgRole, created_user_uid: TEST_USER_UID },
            signal: new AbortController().signal,
            progress: async () => {},
        } as never)
        return { row_count: r.row_count, table_uid: typeof r.table_uid }
    } catch (e) {
        return { error: (e as { reason?: string })?.reason ?? String((e as Error)?.message ?? e).slice(0, 200) }
    }
}
const tableOf = async (table: string) => ({
    columns: (await su.query(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
        WHERE a.attrelid = ('golden_tm.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [table])).rows,
    owner: (await su.query("SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE oid = ('golden_tm.' || quote_ident($1))::regclass", [table])).rows[0].o,
    rows: (await su.query(`SELECT code, name, name_en, public.GeometryType(geom) AS geom_type, public.ST_NumGeometries(geom) AS parts, public.ST_SRID(geom) AS srid,
        length(kz_uid) AS uid_length FROM golden_tm.${table} ORDER BY code`)).rows,
    info: (await su.query(`SELECT type, properties::jsonb -> 'created' AS created, properties::jsonb ->> 'label' AS label,
            (properties::jsonb -> 'code_join_master') - 'sha256' - 'as_of' AS code_join_master,
            (properties::jsonb -> 'code_join_master' ->> 'sha256') ~ '^[0-9a-f]{64}$' AS sha256_ok,
            (properties::jsonb -> 'code_join_master' ->> 'as_of') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AS as_of_ok
        FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_tm' AND table_name = $1`, [table])).rows,
    indexes: (await su.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'golden_tm' AND tablename = $1 ORDER BY indexname`, [table])).rows
        .map(r => String(r.indexdef).replace(/INDEX \S+ ON/, "INDEX <name> ON")),
})

result["create"] = { ...await run(planOf("prefs")), table: await tableOf("prefs") }
result["same name (table_exists)"] = await run(planOf("prefs"))
result["unknown master (source_not_found)"] = await run(planOf("nm", { fill: { type: "master", master: "zz.area", level: "pref" } }))
result["unknown level (source_not_found)"] = await run(planOf("nl", { fill: { type: "master", master: "zt.area", level: "town" } }))
result["role without CREATE on the schema"] = {
    ...await run(planOf("reader_t"), READER),
    "table does not exist": (await su.query("SELECT to_regclass('golden_tm.reader_t') IS NULL AS none")).rows[0].none,
}
result["master not mirrored (source_not_found)"] = await (async () => {
    await su.query(`DELETE FROM ${SYSTEM_SCHEMA}.region_master_versions WHERE master_id = 'zt.area'`)
    const r = await run(planOf("not_loaded"))
    await SyncRegionMasters()
    return { ...r, "table does not exist": (await su.query("SELECT to_regclass('golden_tm.not_loaded') IS NULL AS none")).rows[0].none }
})()
result["lower level (city)"] = { ...await run(planOf("cities", { fill: { type: "master", master: "zt.area", level: "city" } })), rows: (await tableOf("cities")).rows }
// append (immutable log): the creator is also added to the base, and the same rows appear in _live.
result["append"] = await (async () => {
    const r = await run(planOf("prefs_log", { table_mode: "append" }))
    const base = (await su.query(`SELECT code, name, public.GeometryType(geom) AS geom_type, kz_created_user_uid = $1 AS by_user
        FROM golden_tm.prefs_log ORDER BY code`, [TEST_USER_UID])).rows
    const live = (await su.query(`SELECT code, kz_created_user_uid = $1 AS by_user FROM golden_tm.prefs_log_live ORDER BY code`, [TEST_USER_UID])).rows
    return { ...r, base, live }
})()

await su.query(`DROP SCHEMA IF EXISTS golden_tm CASCADE`)
await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.region_masters, ${SYSTEM_SCHEMA}.region_master_versions`)
await su.end()
await Close()

compareGolden(GOLDEN_PATH, result)
if (failures.length) {
    console.error("[golden] failures:", failures)
    process.exit(1)
}
