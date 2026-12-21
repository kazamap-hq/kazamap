// Golden test for the glossary attached to the import AI assist (POST /imports/glossary), the part that queries the DB:
// collects only the display names of columns the effective role can SELECT (per-column GRANT) in tables it can see. Geometry columns are not included.
// How entries are chosen and ordered (BuildImportGlossary) is case 04 of import_aliases; 403 and 400 are case 08 of import_assist.
//
// Creates and scans schema golden_g in the verification DB (kazamap_golden). Display names start with a fixed Japanese prefix (\u8a9eG) so they do not mix with the display names of other golden tests.
//
//   cd api && npx tsx test/golden/import_glossary.ts

import "ansuko/plugins/prototype"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "import_glossary.golden.json")
process.env.KZ_ENV_GOLDEN_AI_KEY = "sk-golden-glossary"

// The glossary can be queried only when the AI assist is usable (nothing is sent to base_url)
setupConfig({ ai: { provider: "anthropic", api_key: "${KZ_ENV_GOLDEN_AI_KEY}", base_url: "http://127.0.0.1:9", access: "user" } })

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")

const ROLES = ["golden_reader", "golden_owner"]
const MEMBERSHIP = ["golden_reader"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_g CASCADE;
DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[${MEMBERSHIP.map(r => `'${r}'`).join(",")}] LOOP
        IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                   WHERE g.rolname = r AND u.rolname = 'kazamap_app') THEN
            EXECUTE format('REVOKE %I FROM kazamap_app', r);
        END IF;
    END LOOP;
END $$;
`

const SETUP_SQL = `
CREATE SCHEMA golden_g AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_g TO kazamap_app, golden_reader;
SET ROLE golden_owner;

-- golden_reader loses access to owner_name after the scan (per-column GRANT; AFTER_SCAN_SQL)
CREATE TABLE golden_g.trees (id int PRIMARY KEY, tree_height numeric, owner_name text, geom geometry(Point, 4326));
COMMENT ON COLUMN golden_g.trees.tree_height IS 'kz[語G樹高]';
COMMENT ON COLUMN golden_g.trees.owner_name IS 'kz[語G所有者]';
COMMENT ON COLUMN golden_g.trees.geom IS 'kz[語G位置]';
-- golden_reader cannot read the whole table
CREATE TABLE golden_g.hidden (id int PRIMARY KEY, secret_code text);
COMMENT ON COLUMN golden_g.hidden.secret_code IS 'kz[語G秘密]';

GRANT SELECT ON ALL TABLES IN SCHEMA golden_g TO kazamap_app;
GRANT SELECT ON golden_g.trees TO golden_reader;
RESET ROLE;
GRANT ${MEMBERSHIP.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
`

// With per-column GRANT alone the table is not visible at scan time (read_roles), so the role is switched after the scan (same as colgrant in tables_preview)
const AFTER_SCAN_SQL = `
REVOKE SELECT ON golden_g.trees FROM golden_reader;
GRANT SELECT (id, tree_height, geom) ON golden_g.trees TO golden_reader;
`

const NAMES = ["語G樹高", "語G所有者", "語G秘密", "語G位置"]

const glossary = async (pgRole: string | null) => {
    const def = Services.imports.post_glossary as [Function, unknown]
    const res = await def[0]({ data: { names: NAMES, schema: "golden_g" } }, { userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200 ? { status: res.statusCode, reason: body?.reason ?? null } : body.rows[0].glossary
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    const scan = await (Services.tables.post_scan as [Function, unknown])[0]({ path: [], queryString: {} }, { userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole: null } } })
    if (scan.statusCode && scan.statusCode !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan.body)}`) }
    await admin.query(AFTER_SCAN_SQL)

    result["01 column privileges"] = {
        "kazamap_app (all columns; geometry columns are not included)": await glossary(null),
        "golden_reader (display names of unreadable columns and tables are not included)": await glossary("golden_reader"),
    }

    // Columns made unreadable further (tables_info stays as at scan time): looked up in the current catalog
    await admin.query("REVOKE SELECT (tree_height) ON golden_g.trees FROM golden_reader")
    result["02 REVOKE after the scan"] = { "golden_reader": await glossary("golden_reader") }

    compareGolden(GOLDEN_PATH, result)
} finally {
    await admin.query(CLEANUP_SQL).catch(() => undefined)
    await admin.end()
    await Close()
}
process.exit(0)
