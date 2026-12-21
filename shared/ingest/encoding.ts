// Character encodings for imports. Shared by the API and the web UI, so it must not depend on Node APIs.
// Conversion uses the WHATWG TextDecoder (same tables in browsers and Node). Shift_JIS behaves like CP932: 0x817C becomes U+FF0D (full-width minus).
// Node's TextDecoder handles Shift_JIS and the like only in full-icu builds (the official Node builds are full-icu by default).

import { RegionEncodings } from "../plugin/registry"

/** Names that are not TextDecoder labels, or are digits only (often written in .cpg files or the Plan encoding), to TextDecoder labels */
const ALIASES: Record<string, string> = {
    "cp932": "shift_jis",
    "windows-932": "shift_jis",
    "932": "shift_jis",
    "65001": "utf-8",
    "utf8": "utf-8",
    "cp1252": "windows-1252",
    "1252": "windows-1252",
    "936": "gbk",
    "949": "euc-kr",
    "950": "big5",
    "20932": "euc-jp",
    "51932": "euc-jp",
}

/**
 * Turns an encoding name into the canonical TextDecoder name ("utf-8", "shift_jis", ...). Returns null if it is not supported.
 * A name of digits only is taken as a Windows code page (such as "932" in a .cpg).
 */
export const NormalizeEncoding = (label: string | null | undefined): string | null => {
    const key = (label ?? "").trim().toLowerCase()
    if (!key) { return null }
    const candidates = [ALIASES[key] ?? key, ...(/^\d+$/.test(key) ? [`windows-${key}`] : [])]
    for (const c of candidates) {
        try {
            return new TextDecoder(c).encoding
        } catch {
            // Try the next candidate
        }
    }
    return null
}

/** Whether the name is UTF-8 (after normalization) */
export const IsUtf8 = (encoding: string | null | undefined) => NormalizeEncoding(encoding) === "utf-8"

/**
 * Encoding chosen when the bytes are not valid UTF-8 (Shapefile without .cpg, CSV preview): the first encoding of the region packs
 * (Shift_JIS for Japan), or Windows-1252 (old Western files) when there is no pack.
 */
export const FallbackEncoding = (): string => RegionEncodings()[0] ?? "windows-1252"

/** Encodings selectable in the preview: UTF-8, those of the region packs, and the default for non-UTF-8 */
export const PreviewEncodings = (): string[] => [...new Set(["utf-8", ...RegionEncodings(), FallbackEncoding()])]

/** Number of leading bytes inspected to detect the encoding (same for the import preview and the API CSV / TSV) */
export const ENCODING_DETECT_BYTES = 256 * 1024

/** Returns utf-8 if the leading bytes read as UTF-8 (a character cut at the end is allowed). Otherwise the region pack default (Shift_JIS for Japan; the most common trap) */
export const DetectEncoding = (bytes: Uint8Array): string => {
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true })
        return "utf-8"
    } catch {
        return FallbackEncoding()
    }
}
