// Downloads the DuckDB-WASM extensions (spatial / excel / parquet / json) into public/duckdb-extensions so the app can serve them itself.
//
// DuckDB-WASM fetches extensions from extensions.duckdb.org on every INSTALL, which does not work on closed networks
// (e.g. government intranets). So they are fetched at build time, served from the web UI (nginx / vite),
// and custom_extension_repository is pointed there:
//   SET custom_extension_repository = '<origin>/duckdb-extensions';
//   INSTALL spatial; LOAD spatial;
// DuckDB requests <repository>/<DuckDB version>/<platform>/<name>.duckdb_extension.wasm.
// The files are the official signed ones, so allow_unsigned_extensions is not needed.
//
// The version is read by starting the installed @duckdb/duckdb-wasm in node and calling version() (the package.json
// version and the DuckDB core version are different numbers, so writing it by hand would drift). The package is pinned in package.json.
//
//   node bin/fetch_duckdb_extensions.mjs        download (skips files that already exist)
//   node bin/fetch_duckdb_extensions.mjs --force  download again

import { createRequire } from "node:module"
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// parquet: Parquet / GeoParquet preview, and the server preview (the first rows of a FileGDB come back as GeoParquet).
// json: validation of transform SQL (json_serialize_sql); runs the same check in the browser as on the server. 0.8 MB.
const EXTENSIONS = ["spatial", "excel", "parquet", "json"]
// Only eh (WebAssembly exception handling) is served: selectBundle picks eh on supported browsers (Chrome 95+ / Firefox 100+ / Safari 15.2+).
// mvp is not served because spatial alone adds 23 MB (add it if it becomes necessary).
const PLATFORMS = ["wasm_eh"]
const UPSTREAM = process.env.DUCKDB_EXTENSION_UPSTREAM ?? "https://extensions.duckdb.org"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const OUT_DIR = path.join(ROOT, "public", "duckdb-extensions")
const force = process.argv.includes("--force")

const duckdbVersion = async () => {
    const require = createRequire(import.meta.url)
    const dist = path.dirname(require.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs"))
    const duckdb = require("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs")
    const db = await duckdb.createDuckDB({
        mvp: { mainModule: path.join(dist, "duckdb-mvp.wasm"), mainWorker: "" },
        eh: { mainModule: path.join(dist, "duckdb-eh.wasm"), mainWorker: "" },
    }, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME)
    await db.instantiate()
    return db.getVersion()
}

const version = await duckdbVersion()
if (!/^v\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`unexpected DuckDB version: ${version}`)
}

for (const platform of PLATFORMS) {
    for (const name of EXTENSIONS) {
        const rel = `${version}/${platform}/${name}.duckdb_extension.wasm`
        const out = path.join(OUT_DIR, rel)
        if (existsSync(out) && !force) {
            console.info("[duckdb-extensions]", "exists", rel)
            continue
        }
        const res = await fetch(`${UPSTREAM}/${rel}`)
        if (!res.ok) {
            throw new Error(`fetch failed: ${UPSTREAM}/${rel} ${res.status}`)
        }
        const body = Buffer.from(await res.arrayBuffer())
        mkdirSync(path.dirname(out), { recursive: true })
        // Write to a temp name and rename, so an interrupted download never leaves a broken file.
        writeFileSync(`${out}.part`, body)
        renameSync(`${out}.part`, out)
        console.info("[duckdb-extensions]", "fetched", rel, `${(body.length / 1024 / 1024).toFixed(1)} MB`)
    }
}
