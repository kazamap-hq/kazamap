import { closeSync, openSync, write as fsWrite } from "node:fs"
import { createHash } from "node:crypto"
import { endianness } from "node:os"
import { promisify } from "node:util"
import { gzip, gzipSync } from "node:zlib"
import { serializeDir, zxyToTileID, type Entry } from "s2-pmtiles"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { PMTILES_BOUNDS_OFFSET, PmtilesBoundsBytes } from "./pmtiles"

/**
 * PMTiles v3 writer for basemaps. Unlike the Writer of s2-pmtiles (used for layer exports):
 * - Tiles with identical contents are stored once (tiles entirely inside a polygon have the same contents for the same polygon. us z0-14 has about 5 million tiles,
 *   of which tippecanoe finds about 1.05 million with distinct contents).
 *   Only tiles of DEDUPE_MAX_BYTES or less are merged (large tiles rarely match, and the lookup table would grow).
 * - The directory is held in typed arrays (not one object per tile: 12 bytes per tile, 12 bytes per content, plus about 110 bytes per entry of the duplicate table).
 * - Tiles built in parallel can be added in the order they finish (the directory is sorted when writing ends; clustered is false).
 * Layout: [127-byte header and root directory (up to ROOT_SIZE)][tiles][metadata][leaf directories]. Space for the root directory is reserved first and tiles are appended
 * while writing (same as s2-pmtiles; readers follow the offsets in the header). Directories, metadata and tiles are gzip.
 */

const HEADER_BYTES = 127
/** 16 KiB for the header plus root directory (spec: a reader must reach the root within the first 16 KiB). */
const ROOT_SIZE = 16384
/** Upper size of tiles that are merged (before gzip). */
const DEDUPE_MAX_BYTES = 4096
/** Starting number of entries per leaf directory (doubled while the root does not fit; same as go-pmtiles and s2-pmtiles). */
const LEAF_SIZE_START = 4096

const writeAt = promisify(fsWrite)
const gzipAsync = promisify(gzip)

/** Slots per chunk of a directory column (2^16; 512 KiB as Float64). */
const CHUNK_BITS = 16
const CHUNK_SIZE = 1 << CHUNK_BITS
const CHUNK_MASK = CHUNK_SIZE - 1

/**
 * Growable typed array (one column of the directory). Grows by adding fixed-size chunks: doubling would allocate up to twice the count,
 * and the moment of growing needs the old array as well (for about 5 million tiles of us_blank, 3 columns take about 170 MB, and about 250 MB while growing).
 */
class Column<T extends Float64Array | Uint32Array> {
    readonly #chunks: T[] = []
    length = 0
    constructor(private readonly make: (n: number) => T) {}
    push(v: number): void {
        const at = this.length & CHUNK_MASK
        if (at === 0) { this.#chunks.push(this.make(CHUNK_SIZE)) }
        this.#chunks[this.length >>> CHUNK_BITS][at] = v
        this.length++
    }
    get(i: number): number { return this.#chunks[i >>> CHUNK_BITS][i & CHUNK_MASK] }
    /** Increments the last slot (runLength). */
    incrementLast(): void { this.#chunks[(this.length - 1) >>> CHUNK_BITS][(this.length - 1) & CHUNK_MASK]++ }
    /** Releases the contents (memory after writing ends). */
    clear(): void {
        this.#chunks.length = 0
        this.length = 0
    }
}

export interface BasemapPmtilesStats {
    /** Tiles written (empty tiles are not written). */
    tiles: number
    /** Number of contents (after merging). */
    contents: number
    /** File size. */
    bytes: number
}

/** Writes a basemap PMTiles file: add tiles with add(), then call finish() once (or close() to abandon). */
export class BasemapPmtilesWriter {
    readonly #fd: number
    #closed = false
    /** Next write position in the tile area (from the start of the tile area). */
    #tail = 0
    /**
     * Duplicate table of contents (sha256 -> content number; a Promise of the number while still being written). Keeping the value as a Promise of { offset, length }
     * costs about 200 bytes per entry, versus about 110 with a number (about 1.19 million contents of us_blank: about 230 MB versus 130 MB).
     */
    readonly #seen = new Map<string, number | Promise<number>>()
    /** Offset and length per content (numbered in the order written). */
    readonly #contentOffsets = new Column(n => new Float64Array(n))
    readonly #contentLengths = new Column(n => new Uint32Array(n))
    /** tileID and content number per tile (12 bytes per tile). */
    readonly #tileIds = new Column(n => new Float64Array(n))
    readonly #tileContents = new Column(n => new Uint32Array(n))
    #minZoom = Infinity
    #maxZoom = -Infinity

    constructor(file: string) {
        this.#fd = openSync(file, "w+")
    }

    /** Adds the tile z/x/y (MVT, before gzip). Do not add empty tiles (the caller skips them). May be called concurrently. */
    async add(z: number, x: number, y: number, mvt: Buffer): Promise<void> {
        const key = mvt.length <= DEDUPE_MAX_BYTES ? createHash("sha256").update(mvt).digest("binary") : null
        let placed = key ? this.#seen.get(key) : undefined
        if (placed === undefined) {
            // Replaced by the plain number once written (on failure the Promise stays, so identical contents receive the failure again)
            placed = key ? this.#append(mvt).then(c => { this.#seen.set(key, c); return c }) : this.#append(mvt)
            if (key) { this.#seen.set(key, placed) }
        }
        const content = await placed
        this.#tileIds.push(zxyToTileID(z, x, y))
        this.#tileContents.push(content)
        this.#minZoom = Math.min(this.#minZoom, z)
        this.#maxZoom = Math.max(this.#maxZoom, z)
    }

    /** Writes the contents and returns their number. */
    async #append(mvt: Buffer): Promise<number> {
        const data = await gzipAsync(mvt)
        // Offset and number are taken synchronously after gzip (concurrent calls do not overlap)
        const offset = this.#tail
        this.#tail += data.length
        const content = this.#contentOffsets.length
        this.#contentOffsets.push(offset)
        this.#contentLengths.push(data.length)
        await writeAt(this.#fd, data, 0, data.length, ROOT_SIZE + offset)
        return content
    }

    /** Number of tiles written. */
    get tiles(): number { return this.#tileIds.length }

    /**
     * Writes the directories, metadata and header, then closes. metadata has the TileJSON shape (vector_layers etc.). bounds is the extent (header bounds and center).
     * Throws when there are no tiles (the caller checks first).
     */
    async finish(metadata: object, bounds: LonLatBoxes): Promise<BasemapPmtilesStats> {
        const n = this.#tileIds.length
        if (n === 0) { throw new Error("no tiles to write") }
        // The duplicate table is no longer used (released before sorting)
        this.#seen.clear()
        // Sort by tileID, and merge runs of consecutive tileIDs with the same contents into runLength.
        // Sorting uses 64-bit integers (upper 32 bits: tileID, lower 32 bits: the order added) with no comparator (sorted in place,
        // without the 16-byte-per-tile work array a sort with a comparator would create). Written through a 32-bit view (no BigInt created; little-endian).
        // tileID is below 2^32 up to z15 (basemaps go up to z14).
        if (endianness() !== "LE") { throw new Error("the basemap writer needs a little-endian CPU") }
        const keys = new BigUint64Array(n)
        const halves = new Uint32Array(keys.buffer)
        for (let i = 0; i < n; i++) {
            const id = this.#tileIds.get(i)
            if (id >= 2 ** 32) { throw new Error(`tile id ${id} is too large to sort`) }
            halves[2 * i] = i
            halves[2 * i + 1] = id
        }
        keys.sort()
        const merged = { ids: new Column(k => new Float64Array(k)), contents: new Column(k => new Uint32Array(k)), runs: new Column(k => new Uint32Array(k)) }
        for (let k = 0; k < n; k++) {
            const id = halves[2 * k + 1]
            const content = this.#tileContents.get(halves[2 * k])
            const last = merged.ids.length - 1
            if (last >= 0 && merged.contents.get(last) === content && merged.ids.get(last) + merged.runs.get(last) === id) {
                merged.runs.incrementLast()
                continue
            }
            merged.ids.push(id)
            merged.contents.push(content)
            merged.runs.push(1)
        }
        this.#tileIds.clear()
        this.#tileContents.clear()
        const entries = (from: number, to: number): Entry[] => {
            const out: Entry[] = []
            for (let i = from; i < to; i++) {
                const c = merged.contents.get(i)
                out.push({ tileID: merged.ids.get(i), offset: this.#contentOffsets.get(c), length: this.#contentLengths.get(c), runLength: merged.runs.get(i) })
            }
            return out
        }
        const { root, leaves } = buildDirectories(merged.ids.length, entries)

        const metadataBytes = gzipSync(Buffer.from(JSON.stringify(metadata)))
        const metadataOffset = ROOT_SIZE + this.#tail
        const leavesOffset = metadataOffset + metadataBytes.length
        await writeAt(this.#fd, metadataBytes, 0, metadataBytes.length, metadataOffset)
        if (leaves.length > 0) { await writeAt(this.#fd, leaves, 0, leaves.length, leavesOffset) }

        const header = Buffer.alloc(HEADER_BYTES)
        header.write("PMTiles", 0, "ascii")
        header.writeUInt8(3, 7)
        const u64 = (v: number, at: number) => header.writeBigUInt64LE(BigInt(v), at)
        u64(HEADER_BYTES, 8)
        u64(root.length, 16)
        u64(metadataOffset, 24)
        u64(metadataBytes.length, 32)
        u64(leavesOffset, 40)
        u64(leaves.length, 48)
        u64(ROOT_SIZE, 56)
        u64(this.#tail, 64)
        u64(n, 72)
        u64(merged.ids.length, 80)
        u64(this.#contentOffsets.length, 88)
        header.writeUInt8(0, 96) // clustered: false, because tiles are in the order they were finished
        header.writeUInt8(2, 97) // directories and metadata: gzip
        header.writeUInt8(2, 98) // tiles: gzip
        header.writeUInt8(1, 99) // MVT
        header.writeUInt8(this.#minZoom, 100)
        header.writeUInt8(this.#maxZoom, 101)
        PmtilesBoundsBytes(bounds, this.#minZoom, this.#maxZoom).copy(header, PMTILES_BOUNDS_OFFSET)
        await writeAt(this.#fd, header, 0, HEADER_BYTES, 0)
        await writeAt(this.#fd, root, 0, root.length, HEADER_BYTES)
        this.close()
        return { tiles: n, contents: this.#contentOffsets.length, bytes: leavesOffset + leaves.length }
    }

    close(): void {
        if (this.#closed) { return }
        this.#closed = true
        closeSync(this.#fd)
    }
}

/**
 * Builds the root directory and leaf directories (the spec requires the root to fit in 16 KiB minus the header). If everything fits in the root, only the root is made; otherwise
 * entries are split into leaf directories of leafSize each, and the root lists rows pointing at the leaves (runLength 0). leafSize doubles until the root fits (same as go-pmtiles).
 */
const buildDirectories = (count: number, entries: (from: number, to: number) => Entry[]): { root: Buffer, leaves: Buffer } => {
    const limit = ROOT_SIZE - HEADER_BYTES
    // Putting everything in the root is only tried up to limit rows, since a row is never smaller than 1 byte
    if (count <= limit) {
        const root = gzipSync(serializeDir(entries(0, count)))
        if (root.length <= limit) { return { root, leaves: Buffer.alloc(0) } }
    }
    for (let leafSize = LEAF_SIZE_START; ; leafSize *= 2) {
        const leaves: Buffer[] = []
        const rootEntries: Entry[] = []
        let offset = 0
        for (let from = 0; from < count; from += leafSize) {
            const chunk = entries(from, Math.min(count, from + leafSize))
            const bytes = gzipSync(serializeDir(chunk))
            rootEntries.push({ tileID: chunk[0].tileID, offset, length: bytes.length, runLength: 0 })
            leaves.push(bytes)
            offset += bytes.length
        }
        const root = gzipSync(serializeDir(rootEntries))
        if (root.length <= limit) { return { root, leaves: Buffer.concat(leaves) } }
    }
}
