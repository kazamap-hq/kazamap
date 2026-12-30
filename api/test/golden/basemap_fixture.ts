// A small basemap PMTiles made by hand (one tile), for basemap_package.ts and basemap_import.ts.

import { gzipSync } from "node:zlib"

export interface Parts { magic?: string, version?: number, type?: number, compression?: number, minZoom?: number, maxZoom?: number, tiles?: number, metadata?: Buffer, metadataOffset?: number, rootLength?: number }
export const META = { name: "zz_blank", format: "pbf", vector_layers: [{ id: "state", minzoom: 0, maxzoom: 14, fields: { code: "String" } }, { id: "label", minzoom: 0, maxzoom: 14, fields: {} }] }
export const gz = (v: unknown) => gzipSync(Buffer.from(JSON.stringify(v)))
/** [header][root directory][tile][metadata]. The header values and the metadata can be replaced to break the file. */
export const pmtiles = (p: Parts = {}): Buffer => {
    const root = gzipSync(Buffer.from([1, 0, 1, 4, 1]))
    const tile = Buffer.from("tile")
    const metadata = p.metadata ?? gz(META)
    const h = Buffer.alloc(127)
    h.write(p.magic ?? "PMTiles", 0, "latin1")
    h[7] = p.version ?? 3
    const u64 = (v: number, at: number) => h.writeBigUInt64LE(BigInt(v), at)
    u64(127, 8); u64(p.rootLength ?? root.length, 16)
    u64(p.metadataOffset ?? 127 + root.length + tile.length, 24); u64(metadata.length, 32)
    u64(127 + root.length + tile.length + metadata.length, 40); u64(0, 48)
    u64(127 + root.length, 56); u64(tile.length, 64)
    u64(p.tiles ?? 1, 72); u64(1, 80); u64(1, 88)
    h[97] = 2; h[98] = p.compression ?? 2; h[99] = p.type ?? 1; h[100] = p.minZoom ?? 0; h[101] = p.maxZoom ?? 14
    return Buffer.concat([h, root, tile, metadata])
}
