import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api"
import { getBaseDir } from "kazamap-shared/node-util"

// Server-side DuckDB. Used only to read and convert for imports; writes to PG go through node-pg COPY.
//
// The extensions (spatial / excel) are bundled in the image (bin/install_duckdb_extensions.mjs puts them in <api>/duckdb_extensions at build time).
// By default DuckDB fetches from extensions.duckdb.org on every INSTALL / autoload, which does not work on closed networks
// (such as LGWAN of municipalities). So extension_directory points at the bundled directory, auto-install is off and only LOAD runs.
// Only when the bundled directory is missing (a dev environment without a local npm run build) does it warn and INSTALL.

export const INGEST_DUCKDB_EXTENSIONS = ["spatial", "excel"] as const

/**
 * Maximum bytes of one CSV line (hex WKB of a big geometry; the read_csv default of 2MB cannot read even CSVs written by kazamap).
 * buffer_size gets the same value (the default 16x buffer exceeds the memory limit; confirmed on dev)
 */
const CSV_MAX_LINE_BYTES = 256 * 1024 * 1024
/** Options added to read_csv (shared by import and export) */
export const CSV_LINE_OPTIONS = [`max_line_size = ${CSV_MAX_LINE_BYTES}`, `buffer_size = ${CSV_MAX_LINE_BYTES}`] as const

/** Default maximum bytes of one read_csv line (the same 2MB as DuckDB's max_line_size default) */
const CSV_MIN_LINE_BYTES = 2 * 1024 * 1024

/**
 * read_csv options per file: lowers the line limit and buffer to the file size (a line cannot be longer than the file).
 * A 256MB buffer is allocated per read, so a UNION of 47 prefecture files exceeded memory_limit.
 * Compressed files, or when the size is unknown, keep CSV_LINE_OPTIONS
 */
export const CsvLineOptionsFor = (file: string): readonly string[] => {
    if (/\.(gz|zst|bz2|xz)$/i.test(file)) { return CSV_LINE_OPTIONS }
    const size = (() => { try { return statSync(file).size } catch { return null } })()
    if (size === null) { return CSV_LINE_OPTIONS }
    const bytes = Math.min(CSV_MAX_LINE_BYTES, Math.max(CSV_MIN_LINE_BYTES, size + 1))
    return [`max_line_size = ${bytes}`, `buffer_size = ${bytes}`]
}

/**
 * The bundled extension directory (override with DUCKDB_EXTENSION_DIRECTORY).
 * In the esbuild CJS bundle (dist/app.js) import.meta is {}, so it looks from cwd (/app = the contents of dist in the Dockerfile)
 */
export const DuckDBExtensionDirectory = () =>
    process.env.DUCKDB_EXTENSION_DIRECTORY
    || path.resolve(getBaseDir(import.meta.dirname ?? process.cwd()), "duckdb_extensions")

/** A DuckDB string literal */
const literal = (s: string) => `'${s.replaceAll("'", "''")}'`

/**
 * Opens an in-memory DuckDB for one import and returns a connection with the extensions loaded. Use WithIngestDuckDB, which also decides when to close it.
 * Temp files (big sorts etc.) go to tempDir (pass a directory inside the import's temp directory).
 *
 * SECURITY (DuckDB sandbox): with allowedDirectories, after loading the extensions, allowed_directories is set to only those directories,
 * and enable_external_access = false and lock_configuration = true are set. From then on, files outside those directories, HTTP(S),
 * GDAL /vsicurl/ and the like, and ATTACH are unavailable, and the settings cannot be reverted (confirmed with @duckdb/node-api 1.5.6).
 * So even if the SQL built in read.ts is wrong, only the import's temp directory can be read or written.
 * When changing: keep the lock after the extensions are loaded, and never loosen allowed_directories
 */
export const OpenIngestDuckDB = async (options: { tempDir?: string, memoryLimit?: string, allowedDirectories?: string[] } = {}): Promise<{ instance: DuckDBInstance, connection: DuckDBConnection }> => {
    const extensionDir = DuckDBExtensionDirectory()
    const bundled = existsSync(extensionDir)
    const instance = await DuckDBInstance.create(":memory:", {
        ...(bundled ? {
            extension_directory: extensionDir,
            autoinstall_known_extensions: "false",
        } : {}),
        // No community extensions (nor unsigned ones; the default is kept)
        allow_community_extensions: "false",
        ...(options.tempDir ? { temp_directory: options.tempDir } : {}),
        ...(options.memoryLimit ? { memory_limit: options.memoryLimit } : {}),
    })
    const connection = await instance.connect()
    try {
        if (!bundled) {
            console.warn("[DuckDB]", `extension directory not found (${extensionDir}). installing from the default repository`)
            for (const name of INGEST_DUCKDB_EXTENSIONS) {
                await connection.run(`INSTALL ${name}`)
            }
        }
        for (const name of INGEST_DUCKDB_EXTENSIONS) {
            await connection.run(`LOAD ${name}`)
        }
        if (options.allowedDirectories) {
            // The trailing / means "inside" (so /a/b does not match /a/bc)
            const dirs = options.allowedDirectories.map(d => literal(d.endsWith(path.sep) ? d : d + path.sep))
            await connection.run(`SET allowed_directories = [${dirs.join(", ")}]`)
            await connection.run("SET enable_external_access = false")
            await connection.run("SET lock_configuration = true")
        }
    } catch (e) {
        connection.closeSync()
        instance.closeSync()
        throw e
    }
    return { instance, connection }
}

/**
 * Opens a DuckDB (OpenIngestDuckDB), runs fn and closes it. Only for the child process (worker/ingest_child.ts).
 * After a failure it is not closed: DuckDB 1.5.6 can crash (SIGSEGV) or never let the process exit when it is closed right after a failed
 * read_csv. The child process exits soon after an error, which frees it.
 */
export const WithIngestDuckDB = async <T>(options: Parameters<typeof OpenIngestDuckDB>[0], fn: (connection: DuckDBConnection) => Promise<T>): Promise<T> => {
    const { instance, connection } = await OpenIngestDuckDB(options)
    const result = await fn(connection)
    connection.closeSync()
    instance.closeSync()
    return result
}
