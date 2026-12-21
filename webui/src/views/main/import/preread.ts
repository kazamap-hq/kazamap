// Preread for imports (step 1): reads dropped files (every file inside a zip) before the file selection step (step 2).
// - Format, columns, row count, geometry type, extent, encoding candidate scores, guessed position columns, and CRS (.prj, crs; scored with sample points when missing)
// - What the header and head reveal is read in parallel by Workers (preread.worker.ts). Things that need counting (CSV, GeoJSON, KML) are counted while expanding the whole file.
// - Things that need DuckDB (SRID of .prj by opening a header-only Shapefile, converting points to 4326, CRS scoring) go to the sequential queue of ImportPreview.
// - No extra DuckDB instances are created, and libraries such as SQLite are not added.
// The result is a PrereadInput per input. Progress is reported by passing the whole snapshot again to onUpdate (the screen shows "12 / 40 files checked" and the state of each file).

import { PreviewEncodings } from "kazamap-shared/ingest/encoding"
import type { GeometryGuess } from "kazamap-shared/ingest/geometry_guess"
import { BBoxOfPoints, DbfFieldNames, ParseDelimited, type PrereadShape } from "kazamap-shared/ingest/preread"
import {
    PREREAD_BBOX_POINTS, PREREAD_FORMATS, PREREAD_SAMPLE_ROWS, PrereadCoreOf, type PrereadCoreResult, type PrereadEncoding, PrereadTaskOf,
} from "kazamap-shared/ingest/preread_facts"
import { CountSubdivisions, LooksLikeAddress, MergeSridHints, SridHintsFromText, type SridRanking } from "kazamap-shared/ingest/srid"
import type { ImportTableFormat, ImportUploadHint } from "kazamap-shared/types/import"
import { ClassifyZipInputs, ReadZipDirectoryAt, ZipEntryDataStart, type ZipEntry, type ZipInput } from "kazamap-shared/ingest/zip"
import _ from "ansuko"
import { type ImportPreview, WarmSridTransforms } from "./preview"
import type { PrereadEntry, PrereadRequest, PrereadResponse, PrereadTask, PrereadTaskResult } from "./preread.types"
import PrereadWorker from "./preread.worker?worker"
import { BoxesOfPoints, FitBoundsOf } from "kazamap-shared/helpers/lonlat_box"

/** Number of rows read from the head (value sample and position column guess; same as GUESS_ROWS of the current preview) */
const SAMPLE_ROWS = PREREAD_SAMPLE_ROWS
/** Interval at which the screen is notified (milliseconds) */
const UPDATE_INTERVAL = 100
/** Maximum number of Workers running at once (File.slice reads and expansion; too many would jam the DuckDB Worker and the screen) */
const MAX_WORKERS = 4

export type PrereadStatus = "waiting" | "reading" | "done" | "failed"

export { PREREAD_FORMATS, type PrereadEncoding }

/** CRS. source: .prj (read by GDAL), crs of GeoJSON, decided by the format (KML), or scoring of sample points */
export interface PrereadSrid {
    srid: number | null
    source: "prj" | "crs" | "format" | "scored" | null
    /** Scoring with sample points (only when the srid is unknown; with ranking.ambiguous it is confirmed in step 3) */
    ranking: SridRanking | null
}

/** What preread found out about one input */
export interface PrereadFacts {
    shape: PrereadShape | null
    /** Count (for CSV and TSV, an estimate from counting newlines) */
    rows: number | null
    /** Columns (name and type; Shapefile uses DuckDB types, CSV uses the first values, GeoJSON uses the value types) */
    columns: { name: string, type: string }[]
    /** Overall extent (source coordinates; Shapefile header. Others use the extent of the first points) */
    bbox: [number, number, number, number] | null
    /** Extent of the first points in 4326 (when the CRS is known; when decided by scoring, converted with the top candidate) */
    wgs84: [number, number, number, number] | null
    encoding: PrereadEncoding | null
    srid: PrereadSrid
    prjText: string | null
    /** Guessed position columns (for CSV and others where the file has no geometry) */
    geometry: GeometryGuess | null
    /** First rows (strings for display, in the order of columns; material for the step 3 grid and for guesses) */
    sample: (string | null)[][]
    /** Reason the header could be read but the input could not be opened (that input is failed) */
    problem: string | null
    /** Hints that the server read through the whole file were applied (count, extent and scoring points are for the whole file) */
    hinted?: true
}

export interface PrereadInput extends ZipInput {
    status: PrereadStatus
    facts: PrereadFacts | null
    /** Reason when it could not be read (for developers; the screen only says "cannot read") */
    error: string | null
}

export interface PrereadSnapshot {
    inputs: PrereadInput[]
    /** Number of data inputs that finished reading (done, failed), and the number of data inputs */
    done: number
    total: number
    /** reading: reading files / scoring: scoring inputs whose CRS is unknown / loading: loading first rows into DuckDB / done: finished */
    phase: "reading" | "scoring" | "loading" | "done"
    /** Number of inputs whose scoring finished, and the number to score (only when phase is scoring) */
    scoring?: { done: number, total: number }
    /** Number of inputs loaded into DuckDB, and the number to load (only when phase is loading) */
    loading?: { done: number, total: number }
    /** Scoring finished (phase is done) */
    finished: boolean
    /** Time preread took (milliseconds; only when finished) */
    elapsed: number | null
}

/** Fits the extent of lon/lat points into one box (the narrower arc of longitude; if it crosses the antimeridian, east gets +360; FitBoundsOf) */
const degreesFrame = (points: { x: number, y: number }[]) => FitBoundsOf(BoxesOfPoints(points.map(p => [p.x, p.y] as const)))

const extOf = (name: string) => /\.([^./]*)$/.exec(name)?.[1]?.toLowerCase() ?? ""

// ---------------------------------------------------------------- Worker pool

class PrereadPool {
    private readonly idle: Worker[] = []
    private readonly waiting: (() => void)[] = []
    /** The read each Worker is currently asked to do (when a Worker dies, that read is failed) */
    private readonly calls = new Map<Worker, { resolve: (r: PrereadTaskResult) => void, reject: (e: Error) => void }>()
    private readonly workers = new Set<Worker>()
    private closed = false

    constructor(size: number) {
        for (let i = 0; i < size; i++) { this.spawn() }
    }

    private spawn() {
        const w = new PrereadWorker()
        w.onmessage = (e: MessageEvent<PrereadResponse>) => {
            const call = this.calls.get(w)
            this.calls.delete(w)
            if ("error" in e.data) { call?.reject(new Error(e.data.error)) } else { call?.resolve(e.data.result) }
            this.release(w)
        }
        // A Worker died (out of memory, etc.) or the result cannot be received: fail that read and rebuild the Worker (do not wait forever)
        const crash = (e: Event) => {
            const call = this.calls.get(w)
            this.calls.delete(w)
            this.workers.delete(w)
            w.terminate()
            call?.reject(new Error((e as ErrorEvent).message || "preread worker crashed"))
            if (!this.closed) { this.release(this.spawn()) }
        }
        w.onerror = crash
        w.onmessageerror = crash
        this.workers.add(w)
        this.idle.push(w)
        return w
    }

    private release(w: Worker) {
        if (!this.idle.includes(w)) { this.idle.push(w) }
        this.waiting.shift()?.()
    }

    async run(file: File, task: PrereadTask): Promise<PrereadTaskResult> {
        while (this.idle.length === 0 && !this.closed) { await new Promise<void>(r => this.waiting.push(r)) }
        if (this.closed) { throw new Error("aborted") }
        const w = this.idle.pop()!
        return new Promise((resolve, reject) => {
            this.calls.set(w, { resolve, reject })
            w.postMessage({ id: 0, file, task } satisfies PrereadRequest)
        })
    }

    close() {
        this.closed = true
        this.workers.forEach(w => w.terminate())
        this.calls.forEach(c => c.reject(new Error("aborted")))
        this.calls.clear()
        // Also wake reads that are waiting for a free Worker and end them with aborted
        this.waiting.splice(0).forEach(r => r())
    }
}

// ---------------------------------------------------------------- Preread

/** Input of a single non-zip file (the format is the one decided by the import screen) */
const singleInput = (file: File, format: ImportTableFormat): ZipInput => ({ input: file.name, kind: "data", format, entries: [file.name] })

/** Encoding candidates (UTF-8, those of region packs, and the default) */
const encodingCandidates = (extra: (string | null)[] = []) => _.uniq([...PreviewEncodings(), ...extra.filter((e): e is string => !!e)])

/**
 * Prereads files. For a zip, every file inside (data inputs of ClassifyZipInputs); otherwise one input.
 * onUpdate is called every time the state of an input changes (passing the whole snapshot again). Stopped with signal (Workers too).
 */
export const PrereadFile = async (
    preview: ImportPreview, format: ImportTableFormat, onUpdate: (s: PrereadSnapshot) => void, signal: AbortSignal,
): Promise<PrereadSnapshot> => {
    const started = performance.now()
    const file = preview.file
    const zip = extOf(file.name) === "zip"
    const readAt = async (position: number, length: number) => new Uint8Array(await file.slice(position, position + length).arrayBuffer())
    let zipEntries: (ZipEntry & { path: string })[] = []
    let inputs: PrereadInput[]
    if (zip) {
        try {
            zipEntries = (await ReadZipDirectoryAt(readAt, file.size)).flatMap(e => e.path === null ? [] : [{ ...e, path: e.path }])
        } catch (e) {
            const failed: PrereadSnapshot = { inputs: [{ ...singleInput(file, format), status: "failed", facts: null, error: String(e) }], done: 1, total: 1, phase: "done", finished: true, elapsed: performance.now() - started }
            onUpdate(failed)
            return failed
        }
        inputs = ClassifyZipInputs(zipEntries.map(e => e.path)).map(i => ({ ...i, status: i.kind === "data" ? "waiting" : "done", facts: null, error: null }))
    } else {
        inputs = [{ ...singleInput(file, format), status: "waiting", facts: null, error: null }]
    }
    let phase: PrereadSnapshot["phase"] = "reading"
    let scoring: PrereadSnapshot["scoring"]
    let loading: PrereadSnapshot["loading"]
    const snapshot = (): PrereadSnapshot => {
        const data = inputs.filter(i => i.kind === "data")
        const done = data.filter(i => ["done", "failed"].includes(i.status)).length
        return {
            inputs: [...inputs], done, total: data.length, phase,
            ...(phase === "scoring" && scoring ? { scoring: { ...scoring } } : {}),
            ...(phase === "loading" && loading ? { loading: { ...loading } } : {}),
            finished: phase === "done", elapsed: phase === "done" ? performance.now() - started : null,
        }
    }
    // Notifications to the screen are batched per UPDATE_INTERVAL (for a zip with many inputs, avoid copying everything and redrawing on every state change)
    let timer: ReturnType<typeof setTimeout> | null = null
    const flush = () => {
        if (timer !== null) { clearTimeout(timer); timer = null }
        if (!signal.aborted) { onUpdate(snapshot()) }
    }
    const update = (index: number, patch: Partial<PrereadInput>) => {
        inputs[index] = { ...inputs[index], ...patch }
        timer ??= setTimeout(flush, UPDATE_INTERVAL)
    }
    flush()

    const byPath = new Map(zipEntries.map(e => [e.path, e]))
    const entryOf = async (path: string | undefined): Promise<PrereadEntry | null> => {
        const e = path ? byPath.get(path) : undefined
        if (!e) { return null }
        return { start: await ZipEntryDataStart(readAt, e), compressedSize: e.compressedSize, size: e.size, method: e.method }
    }
    const pool = new PrereadPool(Math.max(1, Math.min(MAX_WORKERS, (navigator.hardwareConcurrency || 2) - 1)))
    signal.addEventListener("abort", () => pool.close(), { once: true })
    try {
        // Stage 1: Workers read the header and head, and anything needing DuckDB (SRID of .prj, converting points) goes to the sequential queue
        await Promise.all(inputs.map(async (input, index) => {
            if (input.kind !== "data") { return }
            if (!input.format || !PREREAD_FORMATS.includes(input.format as ImportTableFormat)) {
                // Formats read by the server or opened with DuckDB are not read here (the current preview reads them in steps 3 and 4)
                update(index, { status: "done" })
                return
            }
            update(index, { status: "reading" })
            try {
                const task = await PrereadTaskOf(input, zip, entryOf, encodingCandidates())
                if (signal.aborted) { return }
                const result = await pool.run(file, task)
                if (signal.aborted) { return }
                const facts = await factsOf(preview, input, result)
                if (signal.aborted) { return }
                // A .txt that is not table text (readme, etc.) turned out so after trying to read, so it is treated as non-GIS
                if (!facts) { update(index, { kind: "not_gis", format: null, status: "done" }); return }
                // The header could be read but opening failed (a .shp that DuckDB cannot open, etc.): keep what is known and mark it failed
                update(index, { status: facts.problem ? "failed" : "done", facts, error: facts.problem })
            } catch (e) {
                if (signal.aborted) { return }
                console.warn("IMPORT_PREREAD", input.input, e)
                update(index, { status: "failed", error: (e as Error)?.message ?? String(e) })
            }
        }))
        // Stage 2: score inputs whose CRS is unknown with sample points (the extents of other inputs with a known CRS are used as nearby)
        const toScore = inputs.flatMap((input, index) => {
            const facts = input.facts
            if (!facts || facts.srid.srid !== null || facts.srid.source === "format") { return [] }
            const points = pointsOf(facts)
            return points.length ? [{ index, input, facts, points }] : []
        })
        phase = "scoring"
        scoring = { done: 0, total: toScore.length }
        flush()
        // If the conversion setup is being warmed up in the background, wait for it to finish (do not do the same setup twice)
        if (toScore.length) { await WarmSridTransforms() }
        const nearby = inputs.flatMap(i => i.facts?.wgs84 ? [i.facts.wgs84] : [])
        for (const { index, input, facts, points } of toScore) {
            if (signal.aborted) { break }
            const ranking = await scoreFacts(preview, file.name, input.input, facts, points, nearby)
            // The 4326 extent is converted with the top candidate of scoring (for the map's "view all" and "nearby" of other files)
            const scored = { ...facts, srid: { srid: null, source: ranking ? "scored" as const : null, ranking }, wgs84: facts.wgs84 ?? FitBoundsOf(ranking?.ranked[0]?.bbox) }
            inherit(facts, scored)
            scoring.done++
            update(index, { facts: scored })
        }
        // Stage 3: load the first rows (PREVIEW_ROW_LIMIT rows, same as the current preview) of each input into DuckDB (for the detail table, map and whole-table grid;
        // done together with preread). They are read with the defaults for opening (encoding auto). Beyond the limit, the rest is read when opened.
        const toLoad = inputs.filter(i => i.kind === "data" && i.status === "done" && !!i.facts && i.format === format)
        phase = "loading"
        loading = { done: 0, total: toLoad.length }
        flush()
        for (const input of toLoad) {
            if (signal.aborted) { break }
            const loaded = await preview.preload({ format, encoding: null, ...(zip ? { entry: input.input } : {}) })
            if (loaded === "full") { break }
            loading.done++
            timer ??= setTimeout(flush, UPDATE_INTERVAL)
        }
        phase = "done"
    } finally {
        pool.close()
    }
    flush()
    return snapshot()
}

/** Scores the SRID with sample points (file name, input name, hints from .prj text, kinds of address-like columns, extents of other inputs with a known CRS) */
const scoreFacts = (
    preview: ImportPreview, fileName: string, input: string, facts: PrereadFacts, points: { x: number, y: number }[], nearby: [number, number, number, number][],
) => preview.scoreSridPoints(points, {
    hints: MergeSridHints(...[fileName, input, facts.prjText].map(SridHintsFromText)),
    subdivisions: subdivisionsOf(facts),
    namedLonLat: facts.geometry?.type === "xy" && facts.geometry.by === "name" && facts.geometry.lonlat,
    nearby,
    fixedAxes: facts.geometry?.type !== "xy",
})

/**
 * Applies the hints the server read through the whole file (POST /imports/uploads/:id/hints) to the preread result. Input name -> hints.
 * - Count and extent become those of the whole file (the CSV count was an estimate from newlines, and the CSV and GeoJSON extents were of the first points)
 * - If the CRS is known, the 4326 extent is rebuilt from the whole extent and scattered points (the map's "view all" in step 3). Inputs decided by scoring use the top candidate.
 * - Inputs whose CRS was decided by scoring are scored again with the scattered points (the first points can be skewed to one place). Values decided by the user (confirmed in step 3, the row's SRID) are not changed.
 * Inputs without hints and inputs that could not be read (error) stay as they are. If no input changed, the snapshot is returned as is.
 */
export const ApplyPrereadHints = async (
    preview: ImportPreview, snapshot: PrereadSnapshot, fileName: string, hints: ReadonlyMap<string, ImportUploadHint>,
): Promise<PrereadSnapshot> => {
    const targets = snapshot.inputs.flatMap((input, index) => {
        const hint = hints.get(input.input)
        return input.facts && input.status === "done" && hint && !hint.error ? [{ index, facts: input.facts, hint }] : []
    })
    if (targets.length === 0) { return snapshot }
    const rescored = (f: PrereadFacts, points: unknown[]) => f.srid.srid === null && f.srid.source !== "format" && points.length > 0
    if (targets.some(t => rescored(t.facts, t.hint.points))) { await WarmSridTransforms() }
    const nearby = snapshot.inputs.flatMap(i => i.facts?.wgs84 ? [i.facts.wgs84] : [])
    const inputs = [...snapshot.inputs]
    for (const { index, facts, hint } of targets) {
        const points = hint.points.map(([x, y]) => ({ x, y }))
        // A hint's extent is 1 or 2 boxes in the source CRS (2 if it crosses the antimeridian in degrees). The preread value is one box (east gets +360 when crossing; FitBoundsOf).
        const hintBox = hint.bbox ? (hint.bbox.length === 1 ? hint.bbox[0] : FitBoundsOf(hint.bbox)) : null
        const next: PrereadFacts = { ...facts, rows: hint.rows ?? facts.rows, bbox: hintBox ?? facts.bbox, hinted: true }
        const srid = facts.srid.srid
        if (srid && hintBox) {
            const [x0, y0, x1, y1] = hintBox
            const corners = [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x0, y: y1 }, { x: x1, y: y1 }]
            next.wgs84 = srid === 4326 ? hintBox : await preview.pointsBBox([...corners, ...points], srid) ?? facts.wgs84
        }
        if (rescored(facts, points)) {
            const ranking = await scoreFacts(preview, fileName, inputs[index].input, facts, points, nearby)
            if (ranking) {
                next.srid = { srid: null, source: "scored", ranking }
                // The 4326 extent is converted with the top candidate of scoring (the extent of the scattered points)
                next.wgs84 = FitBoundsOf(ranking.ranked[0]?.bbox) ?? next.wgs84
            }
        }
        inherit(facts, next)
        if (points.length > 0) { pointsCache.set(next, points) }
        inputs[index] = { ...inputs[index], facts: next }
    }
    return { ...snapshot, inputs }
}

/** Points for scoring (the first points read by preread; for CSV, the values of the position columns) */
const pointsCache = new WeakMap<PrereadFacts, { x: number, y: number }[]>()
const pointsOf = (facts: PrereadFacts) => pointsCache.get(facts) ?? []

/** First rows read with another encoding (for the encoding check grid in step 3). columns are headers and rows are values. */
export interface PrereadSample {
    columns: string[]
    rows: (string | null)[][]
}
/** Function that re-reads the bytes read by preread with another encoding (Shapefile: the .dbf header and first values; CSV: the first part) */
const rawSamples = new WeakMap<PrereadFacts, (encoding: string, rows: number) => PrereadSample>()
/** Carries the points and the re-reader over to the re-scored facts too */
const inherit = (from: PrereadFacts, to: PrereadFacts) => {
    pointsCache.set(to, pointsOf(from))
    const raw = rawSamples.get(from)
    if (raw) { rawSamples.set(to, raw) }
}
/** The first part re-read in the step 3 grid (CSV; the header and a few first rows are enough) */
const SAMPLE_HEAD_BYTES = 64 * 1024

/**
 * Re-reads the first rows read by preread with another encoding (when a candidate chip in step 3 is pressed; not re-read with DuckDB).
 * null for formats preread did not read, formats without an encoding, and encodings the browser does not know.
 */
export const PrereadSampleOf = (facts: PrereadFacts, encoding: string, rows: number): PrereadSample | null => {
    const raw = rawSamples.get(facts)
    if (!raw) { return null }
    try {
        return raw(encoding, rows)
    } catch {
        return null
    }
}

/** Number of kinds of address-like columns (prefecture, etc.; a hint for SRID scoring) */
const subdivisionsOf = (facts: PrereadFacts): Map<string, number> => {
    const counts = new Map<string, number>()
    facts.columns.forEach((c, j) => {
        if (c.type !== "VARCHAR") { return }
        const values = facts.sample.map(r => r[j] ?? null)
        if (!LooksLikeAddress(values)) { return }
        for (const [k, n] of CountSubdivisions(values)) { counts.set(k, (counts.get(k) ?? 0) + n) }
    })
    return counts
}

const decodeValue = (decoder: TextDecoder, b: Uint8Array) => b.length === 0 ? null : decoder.decode(b)

/**
 * Builds what is known about an input from a Worker result. Shape, columns, CRS and encoding use PrereadCoreOf of shared (decided the same way as the API server's preread);
 * here only what the screen uses (4326 extent, first rows, scoring points, re-reading) is added. null if it is not table text.
 */
const factsOf = async (preview: ImportPreview, input: ZipInput, result: PrereadTaskResult): Promise<PrereadFacts | null> => {
    const core = await PrereadCoreOf(input, result, preview)
    if (!core) { return null }
    switch (core.kind) {
        case "shp":
            return shapefileFacts(preview, core)
        case "text":
            return textFacts(core)
        case "geojson": {
            const { head, degrees } = core
            const srid = core.core.srid.srid
            const inDegrees = srid !== 4326 || degrees
            const facts: PrereadFacts = {
                ...core.core,
                srid: { ...core.core.srid, ranking: null },
                rows: result.kind === "geojson" ? result.features : null,
                bbox: BBoxOfPoints(head.points),
                wgs84: srid === null || !inDegrees ? null : srid === 4326 ? degreesFrame(head.points.slice(0, PREREAD_BBOX_POINTS)) : await preview.pointsBBox(head.points, srid),
                prjText: null,
                geometry: null,
                sample: head.rows.slice(0, SAMPLE_ROWS),
            }
            pointsCache.set(facts, head.points)
            return facts
        }
        case "kml": {
            const r = result.kind === "kml" ? result : null
            return {
                ...core.core,
                srid: { ...core.core.srid, ranking: null },
                rows: r?.placemarks ?? null,
                bbox: BBoxOfPoints(r?.head.points ?? []),
                wgs84: degreesFrame(r?.head.points ?? []),
                prjText: null,
                geometry: null,
                sample: [],
            }
        }
    }
}

const shapefileFacts = async (preview: ImportPreview, c: Extract<PrereadCoreResult, { kind: "shp" }>): Promise<PrereadFacts> => {
    const { result: r, schema, names, encoding: enc } = c
    const columns = c.core.columns
    const srid = c.core.srid.srid
    const decoder = new TextDecoder(enc)
    // Values follow the order of the .dbf fields, so align them to the columns (OGC_FID and geometry columns are null). Names should be the same, because shapefileSchema restores
    // the temporary names given when the .dbf was rebuilt, but to be safe use the order if the number of attribute columns matches, and the names if not.
    const attrs = schema?.columns.flatMap((col, k) => !col.geometry && col.name !== "OGC_FID" ? [k] : []) ?? columns.map((_c, k) => k)
    const fieldIndex = new Map(attrs.length === names.length ? attrs.map((k, j) => [columns[k].name, j]) : names.map((n, j) => [n, j]))
    const facts: PrereadFacts = {
        ...c.core,
        srid: { ...c.core.srid, ranking: null },
        rows: r.dbf?.records ?? r.shxRecords,
        bbox: r.header!.bbox,
        wgs84: srid ? await preview.pointsBBox(r.points, srid) : null,
        prjText: r.prjText,
        geometry: null,
        sample: r.values.slice(0, SAMPLE_ROWS).map(row => columns.map(col => (j => j === undefined || !row[j] ? null : decodeValue(decoder, row[j]))(fieldIndex.get(col.name)))),
    }
    pointsCache.set(facts, r.points)
    const dbf = r.dbf
    if (dbf) {
        const head = r.values.slice(0, SAMPLE_ROWS)
        rawSamples.set(facts, (encoding, n) => {
            const d = new TextDecoder(encoding)
            return { columns: DbfFieldNames(dbf, encoding), rows: head.slice(0, n).map(row => row.map(b => decodeValue(d, b))) }
        })
    }
    return facts
}

const textFacts = (c: Extract<PrereadCoreResult, { kind: "text" }>): PrereadFacts => {
    const { result: r, delimiter, sample, geometry } = c
    const columns = c.core.columns
    const headBytes = r.head.slice(0, SAMPLE_HEAD_BYTES)
    const facts: PrereadFacts = {
        ...c.core,
        srid: { ...c.core.srid, ranking: null },
        rows: r.lines === null ? null : Math.max(0, r.lines - 1),
        bbox: null,
        wgs84: null,
        prjText: null,
        geometry,
        sample,
    }
    if (geometry?.type === "xy") {
        const xi = columns.findIndex(col => col.name === geometry.x)
        const yi = columns.findIndex(col => col.name === geometry.y)
        const points = sample.flatMap(row => {
            const x = Number(row[xi])
            const y = Number(row[yi])
            return row[xi] !== null && row[yi] !== null && Number.isFinite(x) && Number.isFinite(y) ? [{ x, y }] : []
        })
        facts.bbox = BBoxOfPoints(points)
        pointsCache.set(facts, points)
    }
    // The delimiter is ASCII, so use what was decided with the recommended encoding as is (the header is treated as one row)
    rawSamples.set(facts, (enc, n) => {
        const [head = [], ...rest] = ParseDelimited(new TextDecoder(enc).decode(headBytes), delimiter, n + 1)
        return { columns: head, rows: rest.map(row => head.map((_h, j) => row[j] === undefined || row[j] === "" ? null : row[j])) }
    })
    return facts
}
