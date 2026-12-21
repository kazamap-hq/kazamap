// Installs the server-side DuckDB extensions (spatial / excel) into <api>/duckdb_extensions so that they are self-distributed.
// Called from bin/build.sh (also works in the Docker builder). At run time src/manager/ingest/duckdb.ts looks only in this directory and
// LOADs from it, so a closed network never needs to download extensions.
//
// Layout: <dir>/<DuckDB version>/<platform>/<name>.duckdb_extension. The DuckDB version is that of @duckdb/node-api pinned in package.json;
// the platform is that of the build machine (= the image), as decided by DuckDB itself.
//
//   node bin/install_duckdb_extensions.mjs [output dir (default duckdb_extensions)]

import path from "node:path"
import { fileURLToPath } from "node:url"
import { DuckDBInstance } from "@duckdb/node-api"

const EXTENSIONS = ["spatial", "excel"]

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dir = path.resolve(ROOT, process.argv[2] ?? "duckdb_extensions")

const instance = await DuckDBInstance.create(":memory:", { extension_directory: dir })
const connection = await instance.connect()
for (const name of EXTENSIONS) {
    await connection.run(`INSTALL ${name}`)
    await connection.run(`LOAD ${name}`)
}
const rows = (await connection.runAndReadAll(`
    SELECT version() AS duckdb, (SELECT platform FROM pragma_platform()) AS platform,
           extension_name, extension_version, install_path
    FROM duckdb_extensions()
    WHERE extension_name IN (${EXTENSIONS.map(e => `'${e}'`).join(", ")})
    ORDER BY extension_name
`)).getRowObjectsJson()
for (const r of rows) {
    console.info("[duckdb-extensions]", r.duckdb, r.platform, r.extension_name, r.extension_version, r.install_path)
}
connection.closeSync()
instance.closeSync()
