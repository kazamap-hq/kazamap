// Prepares the golden test DB (default kazamap_golden). If missing: CREATE DATABASE -> postgis / schema kazamap -> the api's Migrate({ client }).
// If present: only Migrate (applied versions are skipped). Used in CI and when kazamap_golden is gone after rebuilding the dev DB.
// Also creates kazamap_app (resetSql): some tests connect as that role without calling resetSql themselves, and would fail on a fresh server.
// The other verification roles are created by each test's resetSql.
//
//   cd api && npm run golden:bootstrap
//   GOLDEN_SUPERUSER_URL changes the target (common.ts)

import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, resetSql, setupConfig } from "./common"

// Migrate reads the system schema name from db.yaml (CONFIG_DIR)
setupConfig({})

const target = new URL(SUPERUSER_URL)
const database = decodeURIComponent(target.pathname.slice(1))
const maintenance = new URL(SUPERUSER_URL)
maintenance.pathname = "/postgres"

const admin = new pg.Client({ connectionString: maintenance.toString() })
await admin.connect()
if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database])).rowCount === 0) {
    await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(database)}`)
    console.info("[GOLDEN]", `created database ${database}`)
}
await admin.end()

const client = new pg.Client({ connectionString: SUPERUSER_URL })
await client.connect()
// Creating the schema is setup's job (super user); the migrate SQL does not create it
await client.query(`CREATE EXTENSION IF NOT EXISTS postgis; CREATE SCHEMA IF NOT EXISTS ${pg.escapeIdentifier(SYSTEM_SCHEMA)}`)
const { Migrate } = await import("../../src/migrate")
await Migrate({ client, onProgress: m => console.info("[GOLDEN]", m) })
await client.query(resetSql([]))
await client.end()
