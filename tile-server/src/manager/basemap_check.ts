import { createHash } from "node:crypto"
import { type FileHandle, open } from "node:fs/promises"
import { promisify } from "node:util"
import { gunzip } from "node:zlib"
import { bytesToHeader, HEADER_SIZE_BYTES, ROOT_SIZE } from "s2-pmtiles"
import type { BasemapPackage } from "kazamap-shared/types/basemap_package"

/**
 * Checks a ready-made basemap PMTiles against its description before it is served.
 * SECURITY (basemap packages): the file comes from outside and is served without authentication on the web UI's origin.
 * - Size and sha256 are compared with the description, and everything is read through one file handle.
 * - Only what BasemapPmtilesWriter writes is accepted: PMTiles v3, MVT, gzip, sections inside the file, and metadata with no other keys.
 *   In particular attribution must stay out: map libraries take it from the metadata and show it as HTML.
 * - gunzip has an output limit. Directories are not parsed (their entry count is not bounded by their size).
 */

const gunzipAsync = promisify(gunzip)
const METADATA_MAX_BYTES = 1024 * 1024
/** Header codes: gzip, and MVT */
const GZIP = 2
const MVT = 1
const METADATA_KEYS = ["name", "format", "vector_layers"]
const VECTOR_LAYER_KEYS = ["id", "minzoom", "maxzoom", "fields"]

export type BasemapPmtilesExpected = Pick<BasemapPackage, "basemap_id" | "sha256" | "bytes" | "tile_count" | "min_zoom" | "max_zoom" | "layers">

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const extraKey = (o: Record<string, unknown>, keys: string[]): string | undefined => Object.keys(o).find(k => !keys.includes(k))

const readAt = async (file: FileHandle, length: number, position: number): Promise<Buffer> => {
    const buf = Buffer.alloc(length)
    let done = 0
    while (done < length) {
        const { bytesRead } = await file.read(buf, done, length - done, position + done)
        if (bytesRead === 0) { throw new Error("unexpected end of file") }
        done += bytesRead
    }
    return buf
}

const checkMetadata = (raw: unknown, expected: BasemapPmtilesExpected): string | null => {
    if (!isObject(raw)) { return "metadata: not an object" }
    const extra = extraKey(raw, METADATA_KEYS)
    if (extra !== undefined) { return `metadata: unknown key "${extra}"` }
    if (raw.name !== expected.basemap_id) { return "metadata: name is not the basemap id" }
    if (raw.format !== "pbf") { return "metadata: format must be pbf" }
    if (!Array.isArray(raw.vector_layers)) { return "metadata: vector_layers must be an array" }
    const ids: unknown[] = []
    for (const l of raw.vector_layers) {
        if (!isObject(l)) { return "metadata: vector_layers has an entry that is not an object" }
        const key = extraKey(l, VECTOR_LAYER_KEYS)
        if (key !== undefined) { return `metadata: unknown key "${key}" in vector_layers` }
        ids.push(l.id)
    }
    const same = ids.length === expected.layers.length && new Set(ids).size === ids.length && expected.layers.every(id => ids.includes(id))
    return same ? null : "metadata: vector_layers differ from the layers of the description"
}

const sha256Of = async (file: FileHandle): Promise<string> => {
    const hash = createHash("sha256")
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) { hash.update(chunk as Buffer) }
    return hash.digest("hex")
}

/** What a description needs to know about a PMTiles written by BasemapPmtilesWriter. The zooms are the ones that have tiles. */
export const DescribeBasemapPmtiles = async (filePath: string): Promise<Pick<BasemapPackage, "sha256" | "bytes" | "tile_count" | "min_zoom" | "max_zoom">> => {
    const file = await open(filePath, "r")
    try {
        const h = bytesToHeader(await readAt(file, HEADER_SIZE_BYTES, 0))
        const { size } = await file.stat()
        return { sha256: await sha256Of(file), bytes: size, tile_count: h.numAddressedTiles, min_zoom: h.minZoom, max_zoom: h.maxZoom }
    } finally {
        await file.close()
    }
}

/** Returns the first reason the file cannot be used, or null. Throws only for I/O errors. */
export const CheckBasemapPmtiles = async (filePath: string, expected: BasemapPmtilesExpected): Promise<string | null> => {
    const file = await open(filePath, "r")
    try {
        const { size } = await file.stat()
        if (size !== expected.bytes) { return `size: ${size} bytes, expected ${expected.bytes}` }
        if (await sha256Of(file) !== expected.sha256) { return "sha256: differs from the description" }

        if (size < HEADER_SIZE_BYTES) { return "header: too short" }
        const bytes = await readAt(file, HEADER_SIZE_BYTES, 0)
        if (bytes.toString("latin1", 0, 7) !== "PMTiles" || bytes[7] !== 3) { return "header: not PMTiles v3" }
        const h = bytesToHeader(bytes)
        if (Number(h.tileType) !== MVT || Number(h.tileCompression) !== GZIP || Number(h.internalCompression) !== GZIP) { return "header: tiles must be MVT with gzip" }
        if (h.minZoom !== expected.min_zoom || h.maxZoom !== expected.max_zoom) { return `header: zoom ${h.minZoom}-${h.maxZoom}, expected ${expected.min_zoom}-${expected.max_zoom}` }
        if (h.numAddressedTiles !== expected.tile_count) { return `header: ${h.numAddressedTiles} tiles, expected ${expected.tile_count}` }
        const sections: [string, number, number][] = [
            ["root directory", h.rootDirectoryOffset, h.rootDirectoryLength],
            ["metadata", h.jsonMetadataOffset, h.jsonMetadataLength],
            ["leaf directories", h.leafDirectoryOffset, h.leafDirectoryLength ?? 0],
            ["tiles", h.tileDataOffset, h.tileDataLength ?? 0],
        ]
        const outside = sections.find(([, offset, length]) => offset < HEADER_SIZE_BYTES || length < 0 || offset + length > size)
        if (outside) { return `header: ${outside[0]} outside the file` }
        if (h.rootDirectoryLength === 0 || h.rootDirectoryOffset + h.rootDirectoryLength > ROOT_SIZE) { return "header: the root directory must be in the first 16 KiB" }
        if (h.jsonMetadataLength > METADATA_MAX_BYTES) { return "metadata: too large" }

        const compressed = await readAt(file, h.jsonMetadataLength, h.jsonMetadataOffset)
        let metadata: unknown
        try {
            metadata = JSON.parse((await gunzipAsync(compressed, { maxOutputLength: METADATA_MAX_BYTES })).toString("utf8"))
        } catch {
            return "metadata: not gzip JSON"
        }
        return checkMetadata(metadata, expected)
    } finally {
        await file.close()
    }
}
