import { randomBytes } from "node:crypto"
import path from "node:path"
import { promises as fsp } from "node:fs"
import _ from "ansuko"
import { LRUCache } from "lru-cache"
import { TenantCacheMark, TenantCachePathSegments } from "./tenant_scope"

/**
 * LocalFS cache of tile bodies (the hot tile cache layer).
 * The key `tile:{layer_id}:{param_hash}/{z}/{x}/{y}` maps directly to a directory structure.
 * Contents are gzipped MVT (an empty tile stays 0 bytes; generateAndCacheTile in tile.ts compresses).
 * File names end in `.pbf.gz` so they do not mix with the raw `.pbf` files of the past (old `.pbf` files are never read and fall out via LRU).
 * Tiles of an old generation or cache_buster are not deleted (a changed param_hash simply stops referencing them).
 * Only layer deletion/GC (PurgeCachedLayer) and a database switchover (PurgeAllCachedTiles) delete; otherwise, once `LOCAL_CACHE_MAX_BYTES` is exceeded,
 * an LRU deletes least recently used tiles down to 90%. Reads also update mtime with `utimes`, so the order of use mostly survives a restart scan.
 * With `MEMORY_CACHE_MAX_BYTES` set, an in-process LRU sits in front of LocalFS (default 0 = disabled).
 * Tiles of a non-default tenant (servers.yaml) live under an `@<tenant>/` segment; default is unchanged (see tenant_scope.ts). Deletions also cover only the current tenant.
 * The capacity limit (LRU) is shared by all tenants.
 */
export interface TileCacheKey {
    layerId: string
    paramHash: string
    z: number
    x: number
    y: number
    /**
     * Raster variant (RasterVariantName in raster.ts, e.g. `@2x-c64-s<style hash>.png`). Absent means MVT (`.pbf.gz`).
     * Rasters live under the same param_hash as MVT and are deleted per layer and per param_hash. A name with EMPTY_RASTER_MARK_SUFFIX appended is a transparency mark
     */
    variant?: string
}

/** Mark for a fully transparent image (see raster.ts; `...png.empty`, `...webp.empty`; the content is the image hash) */
export const EMPTY_RASTER_MARK_SUFFIX = ".empty"

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024

const cacheDir = (): string => process.env.LOCAL_CACHE_DIR || path.join(process.cwd(), "cache")
const maxBytes = (): number => _.toNumber(process.env.LOCAL_CACHE_MAX_BYTES) || DEFAULT_MAX_BYTES

// layer_id is user-specified (POST /layers `layer_id`) and may contain path separators, so it must always be sanitized
// before becoming a filesystem path (path traversal protection).
const sanitizeSegment = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_")

/** Location segment of the current tenant (none for default) */
const scopeDir = (): string => path.join(cacheDir(), ...TenantCachePathSegments())

/** Key of a layer's index (path relative to the location; `{layer}` for default, `@<tenant>/{layer}` for tenants) */
const layerKeyOf = (layerId: string): string => path.join(...TenantCachePathSegments(), sanitizeSegment(layerId))

/** Whether the key belongs to the current tenant's index (default: not starting with `@`; tenant: starting with `@<tenant>/`) */
const inScope = (): ((layerKey: string) => boolean) => {
    const mark = TenantCacheMark()
    return mark ? (k => k.startsWith(mark + path.sep)) : (k => !k.startsWith("@"))
}

const pathFor = (key: TileCacheKey): string =>
    path.join(scopeDir(), sanitizeSegment(key.layerId), sanitizeSegment(key.paramHash), String(key.z), String(key.x),
        key.variant ? `${key.y}${key.variant.replace(/[^A-Za-z0-9@._-]/g, "_")}` : `${key.y}.pbf.gz`)

/** File path -> layer index key (two segments when there is a tenant segment) */
const layerOfPath = (filePath: string): string => {
    const [first, second] = path.relative(cacheDir(), filePath).split(path.sep, 2)
    return first.startsWith("@") ? path.join(first, second ?? "") : first
}

/**
 * Layer (first segment under the location = sanitizeSegment(layerId); for tenants two segments with `@<tenant>/` added; see layerOfPath) -> index of paths below it. Lets PurgeCachedLayer
 * remove just that layer without scanning the whole LocalFS index and memory cache (previously every deletion scanned everything).
 */
const pathsByLayer = () => {
    const layers = new Map<string, Set<string>>()
    const layerOf = layerOfPath
    return {
        add: (filePath: string): void => {
            const layer = layerOf(filePath)
            const paths = layers.get(layer)
            if (paths) { paths.add(filePath) } else { layers.set(layer, new Set([filePath])) }
        },
        delete: (filePath: string): void => {
            const layer = layerOf(filePath)
            const paths = layers.get(layer)
            if (paths?.delete(filePath) && paths.size === 0) { layers.delete(layer) }
        },
        /** Removes the layer's paths from the index and returns them */
        take: (layer: string): Set<string> => {
            const paths = layers.get(layer) ?? new Set<string>()
            layers.delete(layer)
            return paths
        },
        /** Removes all paths of matching layers from the index and returns them (deletes the current tenant's; PurgeAllCachedTiles) */
        takeWhere: (match: (layer: string) => boolean): string[] => {
            const taken: string[] = []
            for (const [layer, paths] of [...layers]) {
                if (!match(layer)) { continue }
                layers.delete(layer)
                taken.push(...paths)
            }
            return taken
        },
        clear: (): void => { layers.clear() },
    }
}
const memoryPaths = pathsByLayer()
const diskPaths = pathsByLayer()

// In-memory cache in front of LocalFS. A hit does no disk read or utimes. The key is the same as the LocalFS path, a
// content-addressable form, so no cleanup of stale entries is needed (unreferenced ones are pushed out by LRU).
// The limit is read when the env is first used. 0 (default) stores nothing.
const memoryMaxBytes = (): number => _.toNumber(process.env.MEMORY_CACHE_MAX_BYTES) || 0
let memory: LRUCache<string, Buffer> | null | undefined

const memoryCache = (): LRUCache<string, Buffer> | null => {
    if (memory === undefined) {
        const max = memoryMaxBytes()
        // Empty tiles (0 bytes) are stored too, so size is counted as at least 1 (lru-cache does not accept 0)
        // On eviction or deletion also remove from the index (re-setting the same key, "set", stays)
        memory = max > 0
            ? new LRUCache<string, Buffer>({ maxSize: max, sizeCalculation: b => b.length || 1, dispose: (_b, k, reason) => { if (reason !== "set") { memoryPaths.delete(k) } } })
            : null
    }
    return memory
}

const memorySet = (filePath: string, buffer: Buffer): void => {
    const mem = memoryCache()
    if (!mem) { return }
    mem.set(filePath, buffer)
    // A tile larger than MEMORY_CACHE_MAX_BYTES is not admitted by the LRU, so it is not added to the index either
    if (mem.has(filePath)) { memoryPaths.add(filePath) }
}

export interface TilePurgeMark {
    global: number
    layer: number
}

/**
 * Purge counters: global (PurgeAllCachedTiles, database switchover) and per layer (PurgeCachedLayer, deletion/GC). PutCachedTile remembers the counters from when tile
 * generation started and, if they changed by the time writing ends (a purge happened meanwhile), discards what it wrote (otherwise a tile finishing during or after rm
 * survived as content of a deleted layer or the previous DB). GetCachedTile also remembers the counters before reading and, if changed, does not put the result back into the index or memory.
 * A single combined counter would, since it is watched during the whole tile SQL, stop unrelated layers' tiles from being stored whenever another layer was deleted,
 * so counters are per layer. layerPurges grows by one entry per purged layer (about 100 bytes each; emptied when everything is purged; accepted as is).
 * The global counter is per tenant (keyed by the tenant marker; "" for default); per-layer counter keys are index keys (layerKeyOf, with the tenant segment).
 */
const globalPurges = new Map<string, number>()
const layerPurges = new Map<string, number>()

const purgeMark = (layerId: string): TilePurgeMark => ({
    global: globalPurges.get(TenantCacheMark() ?? "") ?? 0,
    layer: layerPurges.get(layerKeyOf(layerId)) ?? 0,
})

const isMarkSame = (a: TilePurgeMark, b: TilePurgeMark): boolean =>
    a.global === b.global && a.layer === b.layer

/** Current purge counters (global + target layer). Taken before tile generation starts and passed to PutCachedTile */
export const TileCachePurgeMark = (layerId: string): TilePurgeMark => purgeMark(layerId)

/** Directory removal (may hit ENOTEMPTY when overlapping a write, so retried a few times; never throws if something remains. Callers remove index and memory first) */
const removeDir = async (dir: string): Promise<void> => {
    try {
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch (e) {
        console.warn(`[local_cache] failed to remove ${dir}`, (e as Error)?.message)
    }
}

// In-process index (path -> bytes). A Map's insertion order is the LRU order (oldest first).
// Reads move an entry to the end with delete then set, so eviction takes from the front without sorting (previously every write sorted everything once over the limit).
const index = new Map<string, number>()
let totalBytes = 0

// Startup scan: runs in the background so the first request is not made to wait. Meanwhile tiles are served by looking at the disk directly when not in the index.
// Only the capacity check (evict) waits until the scan ends. Found entries accumulate in scanned; when done they are sorted by mtime
// and placed before the entries read or written during the scan (index).
let scanned: { path: string, size: number, mtimeMs: number }[] | null = null
/** Suffix of PutCachedTile's in-progress temp files (the startup scan removes leftovers) */
const TMP_SUFFIX = ".tmp"
/** Temp files older than this are treated as leftovers of a crashed process and removed */
const TMP_STALE_MS = 10 * 60_000

let scanStarted = false
let scanDone = false

const walk = async (dir: string): Promise<void> => {
    let entries: import("node:fs").Dirent[]
    try {
        entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            await walk(full)
        } else if (entry.isFile()) {
            // Remove in-progress temp files (the process crashed mid PutCachedTile) and raw .pbf files from the past (they are never referenced,
            // so they stayed until the limit and kept using disk)
            if (entry.name.endsWith(".pbf")) {
                await _.swallow(() => fsp.unlink(full))
                continue
            }
            const stat = await _.swallow(() => fsp.stat(full))
            if (entry.name.endsWith(TMP_SUFFIX)) {
                // The scan runs alongside writes (other processes may use the same location), so files being written are not removed
                if (stat && Date.now() - stat.mtimeMs > TMP_STALE_MS) { await _.swallow(() => fsp.unlink(full)) }
                continue
            }
            if (!stat) { continue }
            scanned!.push({ path: full, size: stat.size, mtimeMs: stat.mtimeMs })
        }
    }
}

const finishScan = async (): Promise<void> => {
    // The scan result is sorted once at startup. Entries read or written during the scan are newer, so they stay at the end
    const found = scanned!.sort((a, b) => a.mtimeMs - b.mtimeMs)
    scanned = null
    const live = Array.from(index.entries())
    index.clear()
    totalBytes = 0
    for (const f of found) {
        index.set(f.path, f.size)
        totalBytes += f.size
    }
    for (const [filePath, size] of live) {
        totalBytes += size - (index.get(filePath) ?? 0)
        index.delete(filePath)
        index.set(filePath, size)
    }
    diskPaths.clear()
    for (const filePath of index.keys()) { diskPaths.add(filePath) }
    scanDone = true
    await evictIfNeeded()
}

const startScan = (): void => {
    if (scanStarted) { return }
    scanStarted = true
    scanned = []
    void (async () => {
        await _.swallow(() => fsp.mkdir(cacheDir(), { recursive: true }))
        await walk(cacheDir())
        await finishScan()
    })().catch(e => console.error("[local_cache] scan failed", e))
}

// Put at the end of the index (newest)
const touch = (filePath: string, size: number): void => {
    totalBytes += size - (index.get(filePath) ?? 0)
    index.delete(filePath)
    index.set(filePath, size)
    diskPaths.add(filePath)
}

// Once over the limit, delete down to 90% in one go (deleting a little each time would run evict on every write)
const EVICT_TARGET_RATIO = 0.9
let evicting = false

const evictIfNeeded = async (): Promise<void> => {
    const cap = maxBytes()
    if (!scanDone || evicting || totalBytes <= cap) { return }
    // Do not run concurrently (concurrent writes each used to evict and subtracted the same file twice)
    evicting = true
    try {
        const target = cap * EVICT_TARGET_RATIO
        while (totalBytes > target) {
            const head = index.entries().next()
            if (head.done) { break }
            const [filePath, size] = head.value
            // Remove from the index first: a read or write while waiting on unlink re-enters at the end
            index.delete(filePath)
            diskPaths.delete(filePath)
            totalBytes -= size
            try {
                await fsp.unlink(filePath)
            } catch (e) {
                // ENOENT (already gone) means the index was stale. Anything else (permissions etc.) leaves the file on disk, but remove it from the index
                // so it does not sit at the front and stop the loop (the limit may be exceeded by that uncounted amount)
                if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
                    console.warn(`[local_cache] unlink failed: ${filePath}`, e)
                }
            }
        }
    } finally {
        evicting = false
    }
}

/**
 * LocalFS usage (for estimating seed capacity). files and bytes are null until the scan ends (no per-tile average yet).
 * evictTargetBytes is the amount removed when over the limit (baking more than this at once pushes out what was just baked).
 */
export interface LocalCacheStats {
    maxBytes: number
    evictTargetBytes: number
    files: number | null
    bytes: number | null
}

export const GetLocalCacheStats = (): LocalCacheStats => {
    startScan()
    const cap = maxBytes()
    return {
        maxBytes: cap,
        evictTargetBytes: cap * EVICT_TARGET_RATIO,
        files: scanDone ? index.size : null,
        bytes: scanDone ? totalBytes : null,
    }
}

/** Count and size of raster images in LocalFS (per resolution) */
export interface LocalRasterStats {
    byRatio: Map<number, { files: number, bytes: number }>
    files: number
    bytes: number
}

/**
 * Count and size of raster images (`.png`, `.webp`) in LocalFS (for estimating raster seed capacity). null until the scan ends.
 * It walks the index once, so call it only when a seed is requested.
 */
export const GetLocalRasterStats = (): LocalRasterStats | null => {
    startScan()
    if (!scanDone) { return null }
    const out: LocalRasterStats = { byRatio: new Map(), files: 0, bytes: 0 }
    for (const [filePath, size] of index) {
        // Transparency marks are left out of the image average, but are not counted on the MVT side either (the caller subtracts from the total to get the MVT average)
        if (/\.(png|webp)\.empty$/.test(filePath)) {
            out.files++
            out.bytes += size
            continue
        }
        if (!/\.(png|webp)$/.test(filePath)) { continue }
        const ratio = Number(/@(\d+)x/.exec(path.basename(filePath))?.[1] ?? 1)
        const one = out.byRatio.get(ratio) ?? { files: 0, bytes: 0 }
        one.files++
        one.bytes += size
        out.byRatio.set(ratio, one)
        out.files++
        out.bytes += size
    }
    return out
}

export const GetCachedTile = async (key: TileCacheKey): Promise<Buffer | null> => {
    const filePath = pathFor(key)
    const inMemory = memoryCache()?.get(filePath)
    if (inMemory) { return inMemory }
    startScan()
    const mark = purgeMark(key.layerId)
    try {
        const buffer = await fsp.readFile(filePath)
        const now = new Date()
        await _.swallow(() => fsp.utimes(filePath, now, now))
        // If purged while reading (PurgeCachedLayer, PurgeAllCachedTiles), return what was read but do not put it back into the index or memory
        if (!isMarkSame(purgeMark(key.layerId), mark)) { return buffer }
        // The size is known from the content read, so files the scan has not seen yet also enter the index here
        touch(filePath, buffer.length)
        memorySet(filePath, buffer)
        return buffer
    } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") { return null }
        throw e
    }
}

/**
 * Stores a tile: writes to a temp file then swaps it in with rename. writeFile truncates the file first, so reading the same tile mid-write
 * returned 0 bytes (a 204 kept for a year with `?v`) or a partial file (gzip cannot be decompressed), and a crash mid-write left a truncated file for good.
 */
export const PutCachedTile = async (key: TileCacheKey, buffer: Buffer, startedMark?: TilePurgeMark): Promise<void> => {
    startScan()
    const filePath = pathFor(key)
    // startedMark is the counters from when tile generation started (taking them at write start missed purges during the tile SQL: when the DB was switched,
    // tiles built on the previous DB's connection were stored after everything was purged, which "discard writes from an old generation" did not catch).
    const mark = startedMark ?? purgeMark(key.layerId)
    if (!isMarkSame(purgeMark(key.layerId), mark)) { return }
    memorySet(filePath, buffer)
    await fsp.mkdir(path.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}${TMP_SUFFIX}`
    try {
        await fsp.writeFile(tmp, buffer, { flag: "wx" })
        await fsp.rename(tmp, filePath)
    } catch (e) {
        await _.swallow(() => fsp.unlink(tmp))
        throw e
    }
    // If purged while writing (PurgeCachedLayer, PurgeAllCachedTiles), discard what was written
    if (!isMarkSame(purgeMark(key.layerId), mark)) {
        memoryCache()?.delete(filePath)
        await _.swallow(() => fsp.unlink(filePath))
        return
    }
    touch(filePath, buffer.length)
    await evictIfNeeded()
}

/**
 * Removes all tiles of the current tenant from this process's LocalFS and memory (when the database connection target changes). The location directory itself stays
 * (it may be a mount point). Other processes' LocalFS and memory stay until their own limits evict them in LRU order.
 * Other tenants' tiles stay (default is the segments not starting with `@`; tenants live only under `@<tenant>/`).
 */
export const PurgeAllCachedTiles = async (): Promise<void> => {
    startScan()
    const mark = TenantCacheMark()
    const match = inScope()
    // Remove from the index and memory first (synchronously): waiting for rm first meant a failed rm left memory tiles in place,
    // and after the database switch they served the previous DB's content
    globalPurges.set(mark ?? "", (globalPurges.get(mark ?? "") ?? 0) + 1)
    for (const k of [...layerPurges.keys()]) { if (match(k)) { layerPurges.delete(k) } }
    const mem = memoryCache()
    for (const k of memoryPaths.takeWhere(match)) { mem?.delete(k) }
    for (const filePath of diskPaths.takeWhere(match)) {
        totalBytes -= index.get(filePath) ?? 0
        index.delete(filePath)
    }
    // If a scan is in progress, also drop what the scan already picked up
    if (scanned) { scanned = scanned.filter(f => !match(layerOfPath(f.path))) }
    if (mark) {
        await removeDir(scopeDir())
        return
    }
    const dir = cacheDir()
    const entries = (await _.swallow(() => fsp.readdir(dir))) ?? []
    await Promise.all(entries.filter(name => !name.startsWith("@")).map(name => removeDir(path.join(dir, name))))
}

/**
 * Removes a layer's tiles from this process's LocalFS (after deletion/GC). param_hash includes the epoch, so a recreated layer with the same layer_id never reads the old tiles,
 * but tiles of the deleted layer should not stay on disk. Other processes' LocalFS stays until their own limits (LOCAL_CACHE_MAX_BYTES)
 * evict it in LRU order (it is never read).
 */
export const PurgeCachedLayer = async (layerId: string): Promise<void> => {
    startScan()
    const layer = layerKeyOf(layerId)
    const dir = path.join(cacheDir(), layer)
    // Remove from the index and memory first (synchronously), then delete (same as PurgeAllCachedTiles)
    layerPurges.set(layer, (layerPurges.get(layer) ?? 0) + 1)
    const prefix = dir + path.sep
    const mem = memoryCache()
    for (const k of memoryPaths.take(layer)) { mem?.delete(k) }
    for (const filePath of diskPaths.take(layer)) {
        totalBytes -= index.get(filePath) ?? 0
        index.delete(filePath)
    }
    // If a scan is in progress, also drop what the scan already picked up (do not keep counting deleted files)
    if (scanned) { scanned = scanned.filter(f => !f.path.startsWith(prefix)) }
    await removeDir(dir)
}
