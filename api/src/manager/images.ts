import { createHash } from "node:crypto"
import type pg from "pg"
import type { ResponseData } from "@src/manager/api_gateway"
import { First, Query } from "kazamap-shared/helpers/db"
import { COVER_MAX_BYTES, COVER_MAX_SIDE } from "kazamap-shared/types/shares"

/**
 * Cover images, stored in kazamap_meta images (one row per SHA-256, so identical images are shared) and referenced from
 * cover_sha256 of maps and map_layers. S3, output destinations and files are not used. Only WebP is accepted (within 256px per side and 64 KiB).
 * The image is user input (captured by the web UI from the map), so the api checks the shape (RIFF/WebP header) and size and stores nothing else.
 */

/** Days from when an image is no longer referenced until it is deleted. */
export const IMAGE_KEEP_DAYS = 14

export type CoverParsed = { bytes: Buffer, width: number, height: number }
export type CoverParseError = { error: "invalid_image" | "image_too_large" }

/** Reads the image (base64) in the body as WebP. Malformed, broken or oversized images are returned as an error. */
export const ParseCoverImage = (image: unknown): CoverParsed | CoverParseError => {
    if (typeof image !== "string" || !image || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) { return { error: "invalid_image" } }
    // Cut by the base64 length first (do not decode into a large buffer)
    if (image.length > Math.ceil(COVER_MAX_BYTES / 3) * 4) { return { error: "image_too_large" } }
    const bytes = Buffer.from(image, "base64")
    if (bytes.length > COVER_MAX_BYTES) { return { error: "image_too_large" } }
    const size = WebpSizeOf(bytes)
    if (!size || size.width < 1 || size.height < 1 || size.width > COVER_MAX_SIDE || size.height > COVER_MAX_SIDE) { return { error: "invalid_image" } }
    return { bytes, ...size }
}

/** Reads width and height from the WebP header (lossy VP8, lossless VP8L, extended VP8X; null for other formats or too-short data). The RIFF length must also match. */
export const WebpSizeOf = (b: Buffer): { width: number, height: number } | null => {
    if (b.length < 30 || b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") { return null }
    if (b.readUInt32LE(4) + 8 !== b.length) { return null }
    const chunk = b.toString("ascii", 12, 16)
    if (chunk === "VP8 ") {
        // 14-bit width and height after the frame start code 9d 01 2a
        if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) { return null }
        return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
    }
    if (chunk === "VP8L") {
        if (b[20] !== 0x2f) { return null }
        const bits = b.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (chunk === "VP8X") {
        return { width: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1, height: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1 }
    }
    return null
}

/** Stores an image and returns its SHA-256 (if it already exists, only the reference is restored). Call within the same transaction (client) that adds the version. */
export const StoreImage = async (image: CoverParsed, userUid: string | undefined, client: pg.PoolClient): Promise<string> => {
    const sha256 = createHash("sha256").update(image.bytes).digest("hex")
    await Query({
        text: `INSERT INTO $T{images} (sha256, mime, bytes, width, height, created_user_uid) VALUES ($1, 'image/webp', $2, $3, $4, $5)
               ON CONFLICT (sha256) DO UPDATE SET unreferenced_since = NULL`,
        values: [sha256, image.bytes, image.width, image.height, userUid ?? null],
    }, client)
    return sha256
}

/** Looks up an image by SHA-256 (the caller has already checked privileges on the map or layer that has this image as its cover). */
export const ReadImage = async (sha256: string | null | undefined): Promise<{ mime: string, bytes: Buffer } | null> => {
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) { return null }
    return await First<{ mime: string, bytes: Buffer }>(`SELECT mime, bytes FROM $T{images} WHERE sha256 = $1`, [sha256]) ?? null
}

/**
 * Cleanup: marks images not referenced by any latest version (maps_live, map_layers_live) and deletes those marked for IMAGE_KEEP_DAYS days
 * (the mark is removed if referenced again). Returns the number deleted. References from old versions are not counted (versions accumulate, so counting them would never delete).
 */
export const CleanupImages = async (): Promise<number> => {
    const referenced = `SELECT cover_sha256 FROM $T{maps_live} WHERE cover_sha256 IS NOT NULL
                        UNION SELECT cover_sha256 FROM $T{map_layers_live} WHERE cover_sha256 IS NOT NULL`
    await Query({ text: `UPDATE $T{images} SET unreferenced_since = NULL WHERE unreferenced_since IS NOT NULL AND sha256 IN (${referenced})` })
    await Query({ text: `UPDATE $T{images} SET unreferenced_since = clock_timestamp() WHERE unreferenced_since IS NULL AND sha256 NOT IN (${referenced})` })
    const deleted = await Query({
        text: `DELETE FROM $T{images} WHERE unreferenced_since < clock_timestamp() - make_interval(days => $1) RETURNING uid`,
        values: [IMAGE_KEEP_DAYS],
    })
    return Array.isArray(deleted) ? deleted.length : 0
}

/**
 * Image response. ExpressResponse applies Buffer.from to body when isBase64Encoded, so pass the bytes as they are, not a base64 string
 * (ResponseBinary takes a base64 string, so it is not used here). The caller decides cacheControl.
 */
export const ImageResponse = (image: { mime: string, bytes: Buffer }, cacheControl: string): ResponseData => ({
    statusCode: 200,
    headers: { "Content-Type": image.mime, "Cache-Control": cacheControl, "X-Content-Type-Options": "nosniff" },
    body: image.bytes,
    isBase64Encoded: true,
})
