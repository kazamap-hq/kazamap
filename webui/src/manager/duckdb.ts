import * as duckdb from "@duckdb/duckdb-wasm"
import ehWasm from "@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url"
import ehWorker from "@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url"

// DuckDB in the browser (used for the import preview).
// - Runs in a Worker. Started once on first use and reused across screens (startup plus extension loading takes about a second).
// - Extensions (spatial / excel / parquet / json) are the ones the web UI serves itself (public/duckdb-extensions, bin/fetch_duckdb_extensions.mjs).
//   Nothing is fetched from extensions.duckdb.org, so it also works on closed networks.
// - Only the eh bundle (WebAssembly exception handling) is used, and only eh extensions are served. Unsupported browsers get an error.
// Only the user's own files are handled here (everything stays in the browser and is not sent to the server). The import itself runs on the server (api manager/ingest).

export type DuckDBExtension = "spatial" | "excel" | "parquet" | "json"

interface DuckDBHandle {
    db: duckdb.AsyncDuckDB
    conn: duckdb.AsyncDuckDBConnection
}

let opening: Promise<DuckDBHandle> | null = null
const loaded = new Map<DuckDBExtension, Promise<void>>()

/** Thrown when the browser lacks WebAssembly exceptions, which the eh bundle needs. */
export class DuckDBUnsupportedError extends Error {}

const open = async (): Promise<DuckDBHandle> => {
    const features = await duckdb.getPlatformFeatures()
    if (!features.wasmExceptions) {
        throw new DuckDBUnsupportedError("WebAssembly exceptions are not supported")
    }
    const worker = new Worker(ehWorker)
    const db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING), worker)
    try {
        await db.instantiate(ehWasm)
        const conn = await db.connect()
        // Embedded as a string literal, so double any ' (an origin should never contain one, but just in case)
        const repository = `${window.location.origin}/duckdb-extensions`.replaceAll("'", "''")
        await conn.query(`SET custom_extension_repository = '${repository}'`)
        // Memory limit (2GB, same as the api's default import.memory_limit). Even if pack macros or expressions are combined to build huge strings,
        // DuckDB stops with an error before the whole tab crashes.
        // (A browser that rejects the value must not break the preview, so failure is only logged.)
        await conn.query("SET memory_limit = '2GB'").catch(e => console.warn("[duckdb] could not set memory_limit", e))
        return { db, conn }
    } catch (e) {
        await db.terminate().catch(() => undefined)
        throw e
    }
}

/** Starts DuckDB (returns the running one if started). After a failure, the next call tries again. */
export const GetDuckDB = (): Promise<DuckDBHandle> => {
    if (!opening) {
        opening = open().catch(e => {
            opening = null
            throw e
        })
    }
    return opening
}

/** Loads an extension (only once per name). */
export const LoadDuckDBExtension = async (name: DuckDBExtension): Promise<void> => {
    const { conn } = await GetDuckDB()
    let p = loaded.get(name)
    if (!p) {
        p = conn.query(`INSTALL ${name}; LOAD ${name};`).then(() => undefined).catch(e => {
            loaded.delete(name)
            throw e
        })
        loaded.set(name, p)
    }
    return p
}

/**
 * Runs SQL and returns rows as an array of objects. BIGINT becomes number (for preview display; values above 2^53 lose precision).
 * Callers must turn values into literals themselves when embedding them in SQL (DuckDBLiteral).
 */
export const DuckDBRows = async <T = Record<string, unknown>>(sql: string): Promise<T[]> => {
    const { conn } = await GetDuckDB()
    const table = await conn.query(sql)
    return table.toArray().map(r => {
        const o = r.toJSON() as Record<string, unknown>
        for (const [k, v] of Object.entries(o)) {
            if (typeof v === "bigint") { o[k] = Number(v) }
        }
        return o as T
    })
}

/** Runs a query with one string parameter and returns the first column of the first row as a string (the value is bound, not embedded in SQL). */
export const DuckDBScalar = async (sql: string, param: string): Promise<string> => {
    const { conn } = await GetDuckDB()
    const stmt = await conn.prepare(sql)
    try {
        const v = (await stmt.query(param)).getChildAt(0)?.get(0)
        return v === null || v === undefined ? "" : String(v)
    } finally {
        await stmt.close()
    }
}

/** DuckDB string literal (doubles ' as in standard SQL; NUL is not allowed). */
export const DuckDBLiteral = (s: string) => {
    if (s.includes("\0")) { throw new Error("NUL in literal") }
    return `'${s.replaceAll("'", "''")}'`
}

/** DuckDB quoted identifier (doubles "; NUL is not allowed). */
export const DuckDBIdent = (s: string) => {
    if (s.includes("\0")) { throw new Error("NUL in identifier") }
    return `"${s.replaceAll("\"", "\"\"")}"`
}

/** Registers a file in DuckDB's virtual file system (callers must choose a name that does not collide). */
export const RegisterDuckDBFile = async (name: string, data: Uint8Array | File) => {
    const { db } = await GetDuckDB()
    if (data instanceof File) {
        // Do not load the whole content; let DuckDB read only the parts it needs
        await db.registerFileHandle(name, data, duckdb.DuckDBDataProtocol.BROWSER_FILEREADER, true)
    } else {
        await db.registerFileBuffer(name, data)
    }
}

/** Drops registered files (does nothing if DuckDB is not running). */
export const DropDuckDBFiles = async (names: string[]) => {
    if (!opening || names.length === 0) { return }
    const { db } = await GetDuckDB()
    await db.dropFiles(names).catch(e => console.warn("DUCKDB_DROP_FILES", e))
}
