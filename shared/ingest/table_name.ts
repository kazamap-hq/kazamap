import { PG_IDENTIFIER_MAX_BYTES, RenameReservedImportColumn } from "../types/import"

// Names derived from file names, routing names and column names. The web UI import screen (ToSnakeName and AsciiTableName in import/plan.ts
// point here) and the whole-scenario scheduled import (which names new series tables on the server) use the same rules.

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length

/** Clips to at most max bytes of UTF-8 (never in the middle of a character) */
export const ClipUtf8Bytes = (s: string, max: number) => {
    let out = ""
    for (const ch of s) {
        if (utf8Bytes(out + ch) > max) { break }
        out += ch
    }
    return out
}

/**
 * Turns a column or table name into snake_case (ASCII letters to lowercase, separators and symbols to _; Japanese and the like are kept).
 * Names starting with kz_ (reserved by kazamap) get src_. An empty result becomes fallback.
 */
export const SnakeTableName = (name: string, fallback: string): string => {
    const s = name
        .normalize("NFKC")
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "_")
        .replace(/^_+|_+$/g, "")
    return ClipUtf8Bytes(RenameReservedImportColumn(s || fallback), PG_IDENTIFIER_MAX_BYTES)
}

/**
 * Table name derived from a name: characters other than lowercase letters, digits and _ (Japanese and the like) are removed.
 * If only digits remain, t_ is prepended. Returns null if nothing remains.
 */
export const AsciiTableNameOf = (name: string): string | null => {
    const s = SnakeTableName(name, "").replace(/[^a-z0-9_]+/g, "_").replace(/_{2,}/g, "_").replace(/^_+|_+$/g, "")
    return /[a-z]/.test(s) ? s : /[0-9]/.test(s) ? `t_${s}` : null
}

/**
 * A name that taken does not match (name, name_2, name_3, ... same as the collision handling of GroupImportSeries). The original name is
 * clipped first so that the numbered name still fits the PG identifier length. taken compares in lowercase.
 */
export const FreeTableName = (name: string, taken: (lower: string) => boolean): string => {
    if (!taken(name.toLowerCase())) { return name }
    for (let k = 2; ; k++) {
        const suffix = `_${k}`
        const n = ClipUtf8Bytes(name, PG_IDENTIFIER_MAX_BYTES - suffix.length) + suffix
        if (!taken(n.toLowerCase())) { return n }
    }
}
