import { fork } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { getBaseDir } from "kazamap-shared/node-util"
import { CurrentRegions } from "kazamap-shared/plugin/registry"
import { ImportColumnType, ImportErrorReason, ImportProgress, ImportTablePlan } from "kazamap-shared/types/import"
import { IngestError } from "./error"
import { ReadCodeJoin, ReadColumn, ReadGeocode, ReadGeometry } from "./read"
import type { ChildUploadInputsInput, ChildUploadInputsResult, SourceFile } from "./source"
import type { ChildGridRasterInput, ChildGridRasterResult } from "./grid_raster"
import type { ChildHintsInput, ChildHintsResult } from "./hints"
import type { ChildPreviewInput, ChildPreviewResult } from "./server_preview"
import type { ChildSeriesPrereadInput, ChildSeriesPrereadResult, SeriesPrereadProgress } from "./series_preread"
import type { ChildExportInput, ChildExportResult } from "@src/manager/data_export/convert"

// Runs the import read (preprocessing, DuckDB / GDAL) in a child process.
// DuckDB spatial (GDAL) is native code and a broken input or a non-existent layer name can kill the whole process (SIGBUS etc.).
// So each import forks its own child, and the api (parent) survives a crash.
// The child only reads and writes the COPY-format file; it never touches the DB, Redis or settings. The parent (write.ts) writes to PG.
// The boundary (input = Plan and files, output = COPY file and column info) can be kept if this is split into a separate ingestor later.

/** Parent -> child (import read; for the server preview see ChildPreviewInput in server_preview.ts) */
export interface ChildReadInput {
    type?: "read"
    plan: ImportTablePlan
    /** Files to import (can be several, like a zip per prefecture in a scenario; columns are aligned and UNIONed) */
    sources: SourceFile[]
    workDir: string
    copyFile: string
    /** Size limit of the imported file (setting). The unzip limit is 20x the actual size and never exceeds 20x this (UnzipLimit in source.ts) */
    maxExtractBytes: number
    /** created_user_uid for append */
    userUid: string | null
    /** Column types of the existing table (imported column name -> type). Used for columns without a type in the Plan on re-import */
    columnTypes?: Partial<Record<string, ImportColumnType>>
    /** Multi geometry columns of the existing table (re-import). Single-part Multi geometries are not reduced to the single type for these columns (read.ts) */
    keepMultiColumns?: string[]
    /** The destination is an external table. The file's kz_uid is not used as the row kz_uid; it is read as the src_kz_uid column */
    externalTarget?: boolean
    /** DuckDB memory_limit (import.memory_limit in app.yaml; the format is validated in store.ts) */
    memoryLimit?: string
}

/** Child -> parent: the result of the read */
export interface ChildReadResult {
    columns: ReadColumn[]
    geometry: ReadGeometry | null
    /** code_join: the last column of the COPY file is the original value (the parent joins in PG to build the geometry) */
    codeJoin: ReadCodeJoin | null
    /** geocode: the last column of the COPY file is the address (the parent builds point, accuracy and address columns in PG) */
    geocode: ReadGeocode | null
    rowCount: number
    nullGeometryRows: number
    /** The kz_uid in the COPY file is the file's own (the parent matches rows with it) */
    sourceUid: boolean
    /** Number of rows cut at +-180 for the antimeridian (ReadResult.antimeridianCut in read.ts; the parent counts the ones split in PG) */
    antimeridianCut: number
    transcodedFrom: string | null
    truncatedValues: number
}

export type ChildInput = ChildReadInput | ChildPreviewInput | ChildGridRasterInput | ChildHintsInput | ChildUploadInputsInput | ChildExportInput | ChildSeriesPrereadInput

/**
 * What is sent to the child. The child does not read settings, so the parent's active regions are passed along
 * (so the charset default, word dictionaries and normalization use the same region packs as the parent). null means all packs in the build
 */
export type ChildEnvelope = ChildInput & { regions: string[] | null }

/** P is the shape of progress (ImportProgress for imports, SeriesPrereadProgress for the server preread) */
export type ChildMessage<R = ChildReadResult, P = ImportProgress> =
    | { type: "progress", progress: P }
    | { type: "done", result: R }
    | { type: "error", reason: ImportErrorReason, message?: string }

/**
 * Entry file of the child process.
 * - esbuild production build: dist/worker/ingest_child.js (entry of bin/build.sh). import.meta is empty in the bundle, so it looks from cwd
 * - dev and golden tests (tsx): src/worker/ingest_child.ts. fork inherits the parent's execArgv (the tsx loader), so .ts runs as is
 * Can be overridden with INGEST_CHILD_PATH
 */
export const IngestChildPath = (): string => {
    if (process.env.INGEST_CHILD_PATH) { return process.env.INGEST_CHILD_PATH }
    const base = getBaseDir(import.meta.dirname ?? process.cwd())
    const candidates = [path.join(base, "worker", "ingest_child.js"), path.join(base, "src", "worker", "ingest_child.ts")]
    const found = candidates.find(existsSync)
    if (!found) { throw new Error(`ingest child not found: ${candidates.join(", ")}`) }
    return found
}

/**
 * Environment variables passed to the child. The child never touches the DB, Redis or settings, so the parent's variables
 * (AI keys, SMTP password, DATABASE_URL, ...) are not passed. This keeps secrets from being read from the environment
 * even if native code (GDAL etc.) is taken over by a broken input.
 * NODE_OPTIONS and TSX_ are for the tsx loader in dev and golden tests. GDAL_ settings are not passed either (so the way files are read cannot be changed from outside)
 */
const CHILD_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "TZ", "TIMEZONE", "LANG", "LC_ALL", "NODE_ENV", "NODE_OPTIONS", "DUCKDB_EXTENSION_DIRECTORY"]

const childEnv = (): NodeJS.ProcessEnv =>
    Object.fromEntries(Object.entries(process.env).filter(([k]) => CHILD_ENV_KEYS.includes(k) || k.startsWith("TSX_")))

/**
 * Runs input in a child process. On cancel the child gets SIGKILL (it stops even in the middle of DuckDB).
 * If it does not finish within timeoutMs, the child gets SIGKILL and the result is timeout (so GDAL stuck on a broken file does not hang forever).
 * If the child ends without returning a result, the result is read_crashed (native crash, killed for out of memory, etc.)
 */
const runInChild = <R, P = ImportProgress>(input: ChildInput, signal: AbortSignal, onProgress: (p: P) => void, timeoutMs?: number): Promise<R> =>
    new Promise((resolve, reject) => {
        signal.throwIfAborted()
        const child = fork(IngestChildPath(), [], { stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced", env: childEnv() })
        let settled = false
        const timer = timeoutMs ? setTimeout(() => {
            child.kill("SIGKILL")
            settle(() => reject(new IngestError("timeout", `reading took longer than ${Math.round(timeoutMs / 1000)} seconds`)))
        }, timeoutMs) : null
        const settle = (fn: () => void) => {
            if (settled) { return }
            settled = true
            if (timer) { clearTimeout(timer) }
            signal.removeEventListener("abort", abort)
            fn()
        }
        const abort = () => {
            child.kill("SIGKILL")
            settle(() => reject(signal.reason))
        }
        signal.addEventListener("abort", abort, { once: true })
        child.on("message", (msg: ChildMessage<R, P>) => {
            if (msg.type === "progress") { onProgress(msg.progress) }
            else if (msg.type === "done") { settle(() => resolve(msg.result)) }
            else if (msg.type === "error") { settle(() => reject(new IngestError(msg.reason, msg.message))) }
        })
        child.on("error", e => settle(() => reject(e)))
        child.on("exit", (code, sig) => {
            settle(() => reject(new IngestError("read_crashed", sig ? `signal ${sig}` : `exit code ${code}`)))
        })
        child.send({ ...input, regions: CurrentRegions() } satisfies ChildEnvelope)
    })

/** Runs the import read in a child process (preprocessing -> DuckDB -> COPY file) */
export const RunReadInChild = (input: ChildReadInput, signal: AbortSignal, onProgress: (p: ImportProgress) => void, timeoutMs?: number): Promise<ChildReadResult> =>
    runInChild<ChildReadResult>(input, signal, onProgress, timeoutMs)

/** Runs the server preview in a child process (server_preview.ts) */
export const RunPreviewInChild = (input: ChildPreviewInput, signal: AbortSignal, timeoutMs?: number): Promise<ChildPreviewResult> =>
    runInChild<ChildPreviewResult>(input, signal, () => undefined, timeoutMs)

/**
 * Prereads the fetched files in a child process to build the material for sorting them out (series_preread.ts).
 * onProgress receives the number of data inputs read so far (the reading stage k / N of a whole-scenario scheduled run)
 */
export const RunSeriesPrereadInChild = (
    input: ChildSeriesPrereadInput, signal: AbortSignal, onProgress: (p: SeriesPrereadProgress) => void, timeoutMs?: number,
): Promise<ChildSeriesPrereadResult> => runInChild<ChildSeriesPrereadResult, SeriesPrereadProgress>(input, signal, onProgress, timeoutMs)

/** Reads the hints of uploaded files in a child process (hints.ts) */
export const RunHintsInChild = (input: ChildHintsInput, signal: AbortSignal, timeoutMs?: number): Promise<ChildHintsResult> =>
    runInChild<ChildHintsResult>(input, signal, () => undefined, timeoutMs)

/** Checks in a child process whether a zip among several uploaded files holds the Plan's input (at upload; UploadSourceInputs in source.ts) */
export const RunUploadInputsInChild = (input: ChildUploadInputsInput, signal: AbortSignal, timeoutMs?: number): Promise<ChildUploadInputsResult> =>
    runInChild<ChildUploadInputsResult>(input, signal, () => undefined, timeoutMs)

/** Lays out the meshes of a region pack raster reader (Basic Map Information (Kiban Chizu Joho) DEM) as EHdr in a child process (grid_raster.ts) */
export const RunGridRasterInChild = (input: ChildGridRasterInput, signal: AbortSignal, timeoutMs?: number): Promise<ChildGridRasterResult> =>
    runInChild<ChildGridRasterResult>(input, signal, () => undefined, timeoutMs)

/**
 * Runs the data export conversion in a child process (CSV read from PG -> DuckDB -> format; manager/data_export/convert.ts).
 * No time limit is set (only the job's cancel = signal stops it)
 */
export const RunExportInChild = (input: ChildExportInput, signal: AbortSignal): Promise<ChildExportResult> =>
    runInChild<ChildExportResult>(input, signal, () => undefined)
