// Golden test for user scenarios.
//   POST/GET/PUT/DELETE /scenarios/user[/:uid]
//   Everyone can see and use them; only the creator and admin can edit or delete (others get 403); versions are added (the creator stays the first version's author);
//   content validation (passes Plan validation; join is not allowed; a wrong shape is 400); defaults are filled in when stored; conversion from an import Plan (ScenarioPlanOf);
//   export to a pack definition (ExportUserScenario; blanks stay blank); how a scenario is applied to a file (MatchesUserScenario); the Plan's scenario mark (user_scenario);
//   grouping rules (series_rules; not set on a single table); whole scenarios (tables)
//
// Uses the test DB (kazamap_golden; npm run golden:bootstrap). Users are inserted directly.
// Results are compared with user_scenarios.golden.json.
//
//   cd api && npx tsx test/golden/user_scenarios.ts

import "ansuko/plugins/prototype"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, RunService, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "user_scenarios.golden.json")
const OTHER_USER_UID = "GOLD-OTHER-USER-001"
const ADMIN_USER_UID = "GOLD-ADMIN-USER-01"

setupConfig({ role_check_cache_sec: 0 })

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const { ScenarioPlanOf, ExportUserScenario, MatchesUserScenario, UserScenarioImportPlan } = await import("kazamap-shared/types/user_scenarios")
const { ScenarioSchema } = await import("kazamap-shared/plugin/types")
const { BuildSchedulePlan } = await import("@src/manager/ingest/schedule")

type Body = Record<string, unknown>
const ME = { uid: TEST_USER_UID, role: "user" }
const OTHER = { uid: OTHER_USER_UID, role: "user" }
const ADMIN = { uid: ADMIN_USER_UID, role: "admin" }
type Who = typeof ME

const call = async (who: Who, method: string, routePath: string[], data?: Body) => {
    const res = await RunService((Services as any).scenarios[method], { path: routePath, queryString: {}, data },
        { userInfo: { user: { uid: who.uid, role: who.role, pgRole: null } } })
    const body = res.body as any
    return res.statusCode && ![200, 201].includes(res.statusCode)
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.detail ? { detail: body.detail } : {}) }
        : { status: res.statusCode ?? 200, value: method === "get_user" && routePath.length === 0 ? body?.rows : body?.rows?.[0] }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

const uids: string[] = []
const mask = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x) => {
    if (typeof x !== "string") { return x }
    let s = x
    uids.forEach((u, i) => { s = s.split(u).join(`<scenario${i + 1}>`) })
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { return "<time>" }
    return s.trim().replace(TEST_USER_UID, "<me>").replace(OTHER_USER_UID, "<other>").replace(ADMIN_USER_UID, "<admin>")
}))
const remember = (r: any) => {
    const uid = r.value?.uid
    if (typeof uid === "string" && !uids.includes(uid)) { uids.push(uid) }
    return r
}
const count = async (sql: string) => Number((await admin.query(sql)).rows[0].count)

const USERS = [
    { uid: TEST_USER_UID, name: "Me Tester", role: "user" },
    { uid: OTHER_USER_UID, name: "Other Person", role: "user" },
    { uid: ADMIN_USER_UID, name: "Admin Boss", role: "admin" },
]

// An import Plan (CSV, lat/lon, column types and aliases, code table, transform). The source of "keep as a scenario".
const IMPORT_PLAN = {
    version: 1, kind: "table",
    source: { type: "upload", filename: "shops.csv" },
    target: { schema: "public", table: "shops", if_exists: "replace" },
    format: "csv", encoding: "shift_jis", header_rows: 1,
    columns: [
        { source: "Shop name", name: "name", type: "text" },
        { source: "Type", name: "kind", type: "text" },
        { source: "Opened on", name: "opened", type: "date", date_format: { patterns: ["yyyy/M/d"] } },
        { source: "Longitude", name: "lon", type: "double precision" },
        { source: "Latitude", name: "lat", type: "double precision" },
    ],
    lookups: [{ source: "Type", name: "kind_name", values: { "1": "Diner", "2": "Cafe" } }],
    geometry: { type: "xy", x: "Longitude", y: "Latitude", srid: 4326 },
    transform: { sql: "SELECT * FROM source WHERE \"Shop name\" IS NOT NULL" },
    estimated: { encoding: true },
}

try {
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.import_scenarios, ${SYSTEM_SCHEMA}.users`)
    for (const u of USERS) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role)
            VALUES ($1, 'password', $2, $3, $4, $5)`, [u.uid, u.uid, `${u.uid}@example.com`, u.name, u.role])
    }

    // ---- 1. Import Plan -> the scenario's plan ----
    const parsed = ParseImportPlan(IMPORT_PLAN)
    if (!parsed.ok || parsed.plan.kind !== "table") { throw new Error(`plan: ${JSON.stringify(parsed)}`) }
    const scenarioPlan = ScenarioPlanOf(parsed.plan)
    result["01 conversion from a Plan (file, destination and guess flags removed; the default table name is the destination)"] = scenarioPlan

    // ---- 2. Create ----
    const created = remember(await call(ME, "post_user", [], { title: "  Shop list  ", hint: "Monthly CSV", plan: scenarioPlan }))
    const uid = created.value.uid
    result["02 create"] = {
        "response (whitespace around the title is trimmed)": mask(created),
        "OTHER sees it in the list too (editable is false)": mask((await call(OTHER, "get_user", [])).value.map((r: any) => ({ uid: r.uid, title: r.title, editable: r.editable, created_user_name: r.created_user_name }))),
        "OTHER can open a single record too": mask(await call(OTHER, "get_user", [uid]).then((r: any) => ({ status: r.status, editable: r.value.editable }))),
        "admin is editable": (await call(ADMIN, "get_user", [uid])).value.editable,
        "nonexistent uid -> 404": await call(ME, "get_user", ["ZZZZZZZZZZZZZZZZZZZ"]),
    }

    // ---- 3. Validation ----
    const { join: _j, ...noJoin } = scenarioPlan as any
    result["03 validation"] = {
        "no title": mask(await call(ME, "post_user", [], { title: " ", plan: scenarioPlan })),
        "wrong plan shape (no geometry)": mask(await call(ME, "post_user", [], { title: "x", plan: { format: "csv", defaultTable: "t", fileImportable: true } })),
        "unknown field": mask(await call(ME, "post_user", [], { title: "x", plan: { ...noJoin, foo: 1 } })),
        "join is not allowed": mask(await call(ME, "post_user", [], { title: "x", plan: { ...noJoin, join: { keys: ["name"], columns: ["lon"] } } })),
        "fails Plan validation (overlapping column names)": mask(await call(ME, "post_user", [], {
            title: "x", plan: { ...noJoin, columns: [{ source: "a", name: "dup", type: "text" }, { source: "b", name: "dup", type: "text" }] },
        })),
        "table name too long": mask(await call(ME, "post_user", [], { title: "x", plan: { ...noJoin, defaultTable: "t".repeat(64) } })),
        "unknown body field": mask(await call(ME, "post_user", [], { title: "x", plan: scenarioPlan, owner: OTHER_USER_UID })),
        "saved with defaults filled in (column include, normalize, etc.)": mask(await call(ME, "post_user", [], {
            title: "Minimal", plan: { format: "geojson", geometry: { type: "native", column: "geom", srid: null }, defaultTable: "pts", fileImportable: true },
        }).then((r: any) => { remember(r); return r.value?.plan })),
    }

    // ---- 4. Edit ----
    result["04 update"] = {
        "OTHER cannot update (403)": await call(OTHER, "put_user", [uid], { title: "Takeover" }),
        "the owner can update only the title": mask(await call(ME, "put_user", [uid], { title: "Shop list (monthly)" }).then((r: any) => ({ status: r.status, title: r.value.title, hint: r.value.hint }))),
        "clearing the description (empty string becomes null)": (await call(ME, "put_user", [uid], { hint: "" })).value.hint,
        "overwriting the content (saving again) is validated too": mask(await call(ME, "put_user", [uid], { plan: { ...noJoin, join: { keys: ["a"], columns: ["b"] } } })),
        "admin can update (the creator stays the owner, the latest version's author is admin)": mask(await call(ADMIN, "put_user", [uid], { plan: { ...scenarioPlan, defaultTable: "shops_monthly" } })
            .then((r: any) => ({ status: r.status, defaultTable: r.value.plan.defaultTable, created_user_uid: r.value.created_user_uid, updated_user_uid: r.value.updated_user_uid }))),
        "number of versions": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.import_scenarios WHERE uid = '${uid}'`),
    }

    // ---- 5. Export ----
    const record = (await call(ME, "get_user", [uid])).value
    const exported = ExportUserScenario(record, "ja")
    const checked = ScenarioSchema.safeParse(exported)
    result["05 export (pack definition; missing fields stay empty)"] = {
        "exported definition": exported,
        "passes the pack schema once the blanks are filled in": ScenarioSchema.safeParse({
            ...exported, id: "my.shops", group: "my", publisher: { ja: "自分" }, version: "2026-11", licenseClass: "public_domain", license: "-", attribution: "-", homepage: "https://example.com",
        }).success,
        "does not pass with blank fields (fields)": checked.success ? [] : [...new Set(checked.error.issues.map(i => i.path.join(".")))].sort(),
    }

    // ---- 6. Delete ----
    result["06 delete"] = {
        "OTHER cannot delete (403)": await call(OTHER, "delete_user", [uid]),
        "the owner can delete": mask(await call(ME, "delete_user", [uid])),
        "404 after deletion": await call(OTHER, "get_user", [uid]),
        "disappears from the list (only Minimal remains)": mask((await call(OTHER, "get_user", [])).value.map((r: any) => r.title)),
        "the record (version) remains": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.import_scenarios WHERE uid = '${uid}'`),
    }

    // ---- 7. Applying to a file and the Plan's mark ----
    const { transform: _transform, ...plain } = scenarioPlan
    const files = ["Shop name", "Type", "Opened on", "Longitude", "Latitude"]
    result["07 how a scenario is applied to a file"] = {
        "same format and all columns present": MatchesUserScenario(plain, { format: "csv", columns: files }),
        "the file may have more columns": MatchesUserScenario(plain, { format: "csv", columns: [...files, "Notes"] }),
        "one column missing (latitude)": MatchesUserScenario(plain, { format: "csv", columns: files.filter(c => c !== "Latitude") }),
        "different format (xlsx)": MatchesUserScenario(plain, { format: "xlsx", columns: files }),
        "only the position column is missing (a column not in the column settings)": MatchesUserScenario({ ...plain, columns: plain.columns!.filter(c => c.source !== "Longitude") }, { format: "csv", columns: files.filter(c => c !== "Longitude") }),
        "a scenario without columns is not applied": MatchesUserScenario({ ...plain, columns: undefined }, { format: "csv", columns: files }),
        "a scenario with a transform SQL is not applied": MatchesUserScenario(scenarioPlan, { format: "csv", columns: files }),
    }
    const marked = ParseImportPlan(UserScenarioImportPlan(scenarioPlan, { type: "upload", filename: "shops.csv" }, { schema: "public", table: "shops" }, { uid: "SCENARIO-UID", version: "2026-11-25T00:00:00.000Z" }))
    result["07 scenario flag of a Plan (user_scenario)"] = {
        "passes validation": marked.ok,
        "flag": marked.ok && marked.plan.kind === "table" ? marked.plan.user_scenario : null,
        "removed when saved as a scenario": marked.ok && marked.plan.kind === "table" ? "user_scenario" in ScenarioPlanOf(marked.plan) : null,
        "a flag of the wrong shape is rejected": ParseImportPlan({ ...IMPORT_PLAN, user_scenario: { uid: "X", version: "v", extra: 1 } }).ok,
    }

    // ---- 8. Grouping rules are for whole scenarios only ----
    const RULES = { version: 1, fold: "folder", exclude: ["*.pdf"], groups: [{ match_re: "P05-\\d+_(.*)\\.shp", series: "p05_{1}" }, { match: "readme.*", series: null }] }
    const filled = { id: "my.shops", group: "my", publisher: { ja: "自分" }, version: "2026-11", licenseClass: "public_domain", license: "-", attribution: "-", homepage: "https://example.com" }
    const plainUid = remember(await call(ME, "post_user", [], { title: "1 table", plan: scenarioPlan })).value.uid
    result["08 series rules (not attached to a single table)"] = {
        "creating a 1-table scenario with rules -> 400": mask(await call(ME, "post_user", [], { title: "x", plan: scenarioPlan, series_rules: RULES })),
        "adding only rules to a 1-table scenario -> 400": mask(await call(ME, "put_user", [plainUid], { series_rules: RULES })),
        "sending null is fine (the rules stay absent)": (await call(ME, "put_user", [plainUid], { series_rules: null })).value.series_rules,
        "a 1-table scenario has tables null": created.value.tables,
        "rules of the wrong shape -> 400 (version)": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: null, match: { format: "csv", columns: ["Shop name"] }, plan: scenarioPlan }], series_rules: { version: 2 } })),
        "a rule that is not a valid regular expression -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: 0, match: null, plan: scenarioPlan }], series_rules: { version: 1, groups: [{ match_re: "(", series: "x" }] } })),
        "a regular expression with a repetition inside a repetition -> 400 (ReDoS)": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: 0, match: null, plan: scenarioPlan }], series_rules: { version: 1, groups: [{ match_re: "(a+)+\\.shp", series: "x" }] } })),
        "the pack schema rejects rules of the wrong shape": ScenarioSchema.safeParse({ ...exported, ...filled, plan: undefined, tables: [{ rule: null, match: { format: "csv", columns: ["Shop name"] }, plan: scenarioPlan }], seriesRules: { version: 1, foo: 1 } }).success,
    }
    await call(ME, "delete_user", [plainUid])

    // ---- 9. Whole scenarios (tables) ----
    const ZIP_RULES = { version: 1, groups: [{ match_re: "shops_(\\d{4})_\\d+\\.csv", series: "shops_{1}" }, { match: "readme.*", series: null }] }
    const { transform: _t2, ...shopsPlan } = scenarioPlan
    const otherPlan = { format: "geojson", geometry: { type: "native", column: "geom", srid: null }, defaultTable: "other", fileImportable: true }
    const TABLES = [
        { rule: 0, match: null, plan: { ...shopsPlan, defaultTable: "shops_2024" } },
        { rule: null, match: { format: "geojson", columns: ["name", "kind"] }, plan: otherPlan },
    ]
    const whole = remember(await call(ME, "post_user", [], { title: "Shop zip", tables: TABLES, series_rules: ZIP_RULES }))
    const wuid = whole.value.uid
    const wholeChecks = {
        "both plan and tables -> 400": mask(await call(ME, "post_user", [], { title: "x", plan: scenarioPlan, tables: TABLES, series_rules: ZIP_RULES })),
        "neither -> 400": mask(await call(ME, "post_user", [], { title: "x" })),
        "empty tables -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [] })),
        "both rule and match -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: 0, match: { format: "csv", columns: ["Shop name"] }, plan: shopsPlan }], series_rules: ZIP_RULES })),
        "neither rule nor match -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: null, match: null, plan: shopsPlan }], series_rules: ZIP_RULES })),
        "rule outside the range of the rules -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: 2, match: null, plan: shopsPlan }], series_rules: ZIP_RULES })),
        "rule without rules -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: 0, match: null, plan: shopsPlan }] })),
        "the same rule twice -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: 0, match: null, plan: shopsPlan }, { rule: 0, match: null, plan: shopsPlan }], series_rules: ZIP_RULES })),
        "match format different from the plan -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: null, match: { format: "xlsx", columns: ["Shop name"] }, plan: shopsPlan }] })),
        "empty match columns -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: null, match: { format: "csv", columns: [] }, plan: shopsPlan }] })),
        "each plan is also validated as a Plan (overlapping column names)": mask(await call(ME, "post_user", [], {
            title: "x", tables: [{ rule: null, match: { format: "csv", columns: ["a"] }, plan: { ...shopsPlan, columns: [{ source: "a", name: "dup", type: "text" }, { source: "b", name: "dup", type: "text" }] } }],
        })),
        "no plan can have a join": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: null, match: { format: "csv", columns: ["a"] }, plan: { ...shopsPlan, join: { keys: ["a"], columns: ["b"] } } }] })),
        "unknown field -> 400": mask(await call(ME, "post_user", [], { title: "x", tables: [{ rule: null, match: { format: "csv", columns: ["a"] }, plan: shopsPlan, foo: 1 }] })),
    }
    result["09 whole scenario (tables)"] = {
        "create (plan is null, plan with defaults filled in, rules)": mask({ status: whole.status, plan: whole.value.plan, tables: whole.value.tables, series_rules: whole.value.series_rules }),
        "validation": wholeChecks,
        "changing only the rules re-checks the range of rule (400 if it falls outside)": mask(await call(ME, "put_user", [wuid], { series_rules: { version: 1, groups: [{ match: "x", series: "x" }] } })
            .then((r: any) => r.status === 200 ? { status: r.status, series_rules: r.value.series_rules } : r)),
        "removing the rules makes a table with rule 400": mask(await call(ME, "put_user", [wuid], { series_rules: null })),
        "updating only the title does not change the content": mask(await call(ME, "put_user", [wuid], { title: "Shop zip (monthly)" }).then((r: any) => ({ status: r.status, title: r.value.title, tables: r.value.tables.length, series_rules: !!r.value.series_rules }))),
        "export gives tables and seriesRules (no plan)": (() => { const e = ExportUserScenario({ ...whole.value, title: "Shop zip" }, "ja"); return { keys: Object.keys(e), tables: e.tables?.length, seriesRules: e.seriesRules } })(),
        "passes the pack schema once the blanks are filled in": ScenarioSchema.safeParse({ ...ExportUserScenario((await call(ME, "get_user", [wuid])).value, "ja"), ...filled }).success,
        "cannot be used for a scheduled import of one table": mask(await BuildSchedulePlan({ scenario: { uid: wuid }, source: { type: "url", url: "https://example.com/shops.zip" }, target: { schema: "public", table: "shops" } } as any, null)),
        "sending plan goes back to a 1-table scenario (tables and rules are removed)": mask(await call(ME, "put_user", [wuid], { plan: scenarioPlan }).then((r: any) => ({ status: r.status, plan: !!r.value.plan, tables: r.value.tables, series_rules: r.value.series_rules }))),
        "sending tables makes it a whole scenario (the rules are sent together)": mask(await call(ME, "put_user", [wuid], { tables: TABLES, series_rules: ZIP_RULES }).then((r: any) => ({ status: r.status, plan: r.value.plan, tables: r.value.tables.length, series_rules: !!r.value.series_rules }))),
        "whole scenario without rules (match only)": mask(await call(ME, "put_user", [wuid], { tables: [TABLES[1]], series_rules: null }).then((r: any) => ({ status: r.status, tables: r.value.tables.length, series_rules: r.value.series_rules }))),
        "DB CHECK: both plan and tables": await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.import_scenarios (title, plan, tables) VALUES ('x', '{}', '[]')`).then(() => "inserted", (e: any) => e.constraint),
        "DB CHECK: rules on a 1-table scenario": await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.import_scenarios (title, plan, series_rules) VALUES ('x', '{}', '{}')`).then(() => "inserted", (e: any) => e.constraint),
    }
    await call(ME, "delete_user", [wuid])

    compareGolden(GOLDEN_PATH, result)
} finally {
    await admin.end()
    await Close()
}
