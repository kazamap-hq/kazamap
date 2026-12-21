// Value normalization: full-width to half-width, hyphen-like characters, and number notation (full-width digits, digit grouping,
// the full-width minus U+FF0D and the minus signs of region packs).
// How values are read (such as jp.date_ja for the Japanese calendar) is the NormalizerDef of a region pack. It is exclusive with number.
// Each column chooses with normalize in columns[] of the Plan: setting a type alone never makes reading implicitly tolerant.
//
// Execution is DuckDB SQL macros (INGEST_MACROS_SQL; the same SQL in the server read.ts and the web UI preview), applied before the type cast.
// The JS version of the same rules (HalfWidth, NormalizeHyphen, NormalizeNumber and the pack apply) is used for guessing and sample display in the web UI
// and for golden tests. Must not depend on Node APIs.
//
// Hyphen-like characters: the ansuko haifun table also replaces U+4E00 (kanji for one), U+30FC (long-vowel mark), U+FF70 and U+4EA0,
// which would break words such as "one-chome" and "center". So only dashes, minus signs and box-drawing lines of the ansuko table are used here.
// The long-vowel marks (U+30FC, U+FF70) become "-" only between digits ("1-2-3" written with long-vowel marks becomes "1-2-3").
// Characters that are used as letters (U+4E00, U+30FC, U+4EA0, U+2F00, Hangul, Balinese, ...) are not replaced.

import _ from "ansuko"
import "ansuko/plugins/ja"
import type { ImportColumnNormalizer, ImportColumnType } from "../types/import"
import { Normalizers, RegionWordsOf } from "../plugin/registry"
import { ApplySqlTemplate, type NormalizerDef } from "../plugin/types"
import { IsPresetCodeColumn } from "./column_presets"

/** DuckDB string literal (as in standard SQL, \ is not special) */
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`

// ------------------------------------------------------------------ Full-width to half-width (same as ansuko toHalfWidth: U+FF01..FF5E to ASCII, U+3000 to a space)

const FULL_WIDTH = Array.from({ length: 94 }, (_v, i) => String.fromCharCode(0xff01 + i)).join("") + "　"
const HALF_WIDTH = Array.from({ length: 94 }, (_v, i) => String.fromCharCode(0x21 + i)).join("") + " "

export const HalfWidth = (s: string): string => _.toHalfWidth(s) ?? s

// ------------------------------------------------------------------ Hyphen-like characters

/**
 * Dashes, minus signs and box-drawing lines that become "-" (the ansuko haifun table minus the characters that can be used as letters).
 * Removed: U+1173, U+1B78, U+2F00, U+30FC (long-vowel mark), U+3127, U+3161, U+3192, U+31D0, U+4E00 (kanji for one), U+4EA0,
 * U+FF70 (half-width long-vowel mark), U+FFDA, U+10110, U+10191 and U+1680 (Ogham space mark).
 */
export const HYPHEN_CHARS = [
    "˗", "‐", "‑", "‒", "–", "—", "―", "⁃", "⁻", "−",
    "▬", "─", "━", "╴", "╶", "╼", "╺", "╾", "➖", "﹘", "﹣", "－",
]
const DIGIT = "0-9０-９"
const HYPHEN_RE = new RegExp(`[${HYPHEN_CHARS.join("")}]`, "gu")
/**
 * Source of the regular expression for characters that become "-" only between digits (words.digitDashes of the language pack; for ja_jp the
 * long-vowel marks). null if the pack has none (nothing is applied).
 */
const digitDashReSrc = (): string | null => {
    const dashes = RegionWordsOf().digitDashes
    return dashes.length ? `([${DIGIT}])[${dashes.map(c => c.replace(/[\]\\^-]/g, "\\$&")).join("")}]([${DIGIT}])` : null
}

/** Regular expression for those characters between digits (not rebuilt while the source string is the same; it is called per value for the sample table) */
let digitDashRe: { src: string | null, re: RegExp | null } = { src: null, re: null }
const digitDashReOf = (src: string | null): RegExp | null => {
    if (digitDashRe.src !== src) { digitDashRe = { src, re: src ? new RegExp(src, "gu") : null } }
    return digitDashRe.re
}

export const NormalizeHyphen = (s: string): string => {
    // Applied twice to catch overlapping matches (the 2 in 1-2-3; SQL does the same). u: a surrogate-pair character (such as an emoji) counts as one character
    const re = digitDashReOf(digitDashReSrc())
    const p = re ? s.replace(re, "$1-$2").replace(re, "$1-$2") : s
    return p.replace(HYPHEN_RE, "-")
}

// ------------------------------------------------------------------ Number notation

/** Characters read as a leading minus sign (the full-width minus becomes "-" in half_width). Region pack words (the Japanese triangle marks) are added */
const CORE_MINUS_SIGNS = "−‐‑‒–—―"
/** Escape for placing a string inside a character class */
const escapeClass = (s: string) => s.replace(/[\]\\^-]/g, "\\$&")
const minusSigns = () => CORE_MINUS_SIGNS + escapeClass(RegionWordsOf().minusSigns.join(""))
const NUMBER_RE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/

/**
 * Number text with its notation unified (full-width to half-width, whitespace and the "," digit separator removed, a leading minus sign to "-"). null if empty.
 * It does not check that the result is a number (if it is not, the type cast fails with invalid_value).
 */
export const NormalizeNumber = (s: string): string | null => {
    const t = HalfWidth(s).replace(/,/g, "").replace(/\s/g, "").replace(new RegExp(`^[${minusSigns()}]`), "-")
    return t === "" ? null : t
}

/** Reads as a number (after NormalizeNumber). null if it cannot be read */
export const ParseNumber = (s: string | null): number | null => {
    if (s === null) { return null }
    const t = NormalizeNumber(s)
    if (t === null || !NUMBER_RE.test(t)) { return null }
    const n = Number(t)
    return Number.isFinite(n) ? n : null
}

// ------------------------------------------------------------------ How values are read (region packs, such as jp.date_ja)

/**
 * The value reader of a region pack among normalizers (exclusive with number: nothing is applied when number is present).
 * If there are several, the first in registration order wins (the ID may be an alias).
 */
const valueReaderOf = (normalizers: readonly ImportColumnNormalizer[]): NormalizerDef | null =>
    Normalizers().find(d => normalizers.some(n => n === d.id || d.aliases?.includes(n))) ?? null

// ------------------------------------------------------------------ Applying to one value in JS (guess samples, golden tests)

/** Applies normalizers to a value (same order and meaning as NormalizeExpr in SQL) */
export const ApplyNormalizers = (value: string | null, normalizers: readonly ImportColumnNormalizer[]): string | null => {
    if (value === null) { return null }
    let s = value
    if (normalizers.includes("half_width")) { s = HalfWidth(s) }
    if (normalizers.includes("hyphen")) { s = NormalizeHyphen(s) }
    if (normalizers.includes("number")) { return NormalizeNumber(s) }
    const reader = valueReaderOf(normalizers)
    return reader ? reader.apply(s) : s
}

// ------------------------------------------------------------------ DuckDB macros

/** DuckDB macros for normalization (TEMP; run once per connection; included in IngestMacrosSql): the core ones plus those of region packs */
export const NormalizeMacrosSql = (): string[] => {
    const dash = digitDashReSrc()
    const dashed = dash ? `regexp_replace(regexp_replace(s, ${lit(dash)}, '\\1-\\2', 'g'), ${lit(dash)}, '\\1-\\2', 'g')` : "s"
    return [
        `CREATE OR REPLACE TEMP MACRO kz_half_width(s) AS translate(s, ${lit(FULL_WIDTH)}, ${lit(HALF_WIDTH)})`,
        `CREATE OR REPLACE TEMP MACRO kz_hyphen(s) AS translate(
            ${dashed},
            ${lit(HYPHEN_CHARS.join(""))}, ${lit("-".repeat(HYPHEN_CHARS.length))})`,
        `CREATE OR REPLACE TEMP MACRO kz_number(s) AS nullif(regexp_replace(
            regexp_replace(replace(kz_half_width(s), ',', ''), '\\s', '', 'g'), ${lit(`^[${minusSigns()}]`)}, '-'), '')`,
        ...Normalizers().flatMap(d => d.macros),
    ]
}

/**
 * Expression that applies normalization to the column expression e (already quoted as an identifier); the result is VARCHAR. null if normalizers is empty (nothing is applied).
 * The result is a string, so the type cast starts from VARCHAR.
 */
export const NormalizeExpr = (e: string, normalizers: readonly ImportColumnNormalizer[] | undefined): string | null => {
    if (!normalizers?.length) { return null }
    let s = `CAST(${e} AS VARCHAR)`
    if (normalizers.includes("half_width")) { s = `kz_half_width(${s})` }
    if (normalizers.includes("hyphen")) { s = `kz_hyphen(${s})` }
    if (normalizers.includes("number")) { return `kz_number(${s})` }
    const reader = valueReaderOf(normalizers)
    return reader ? ApplySqlTemplate(reader.sql, s) : s
}

// ------------------------------------------------------------------ Guessing (the web UI uses it as the default of the column settings)

/** Words of a column name (NFKC, lowercase; split at alphanumeric breaks, camelCase and the boundary between Latin letters and Japanese) */
const nameTokens = (name: string) => name
    .normalize("NFKC")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+|(?<=[a-z0-9])(?=[^\x00-\x7f])|(?<=[^\x00-\x7f])(?=[a-z0-9])/u)
    .filter(Boolean)

/** Words of code-like column names (English). Words of region packs (jis, mesh, the Japanese words for code and number, ...) are added */
const CODE_TOKENS = ["code", "cd", "id", "no", "zip", "postal", "keycode"]

/**
 * Whether the column is a code column (not turned into a number even if the values are digits: local government codes, postal codes and grid square codes
 * are kept as text). Decided by the column name (code, cd, id, no, zip, and the words of region packs) or by a column preset of a region pack
 * (National Land Numerical Information (Kokudo Suchi Joho)) that marks the column as a code or as having a code table.
 */
export const LooksLikeCodeColumn = (name: string) => {
    const tokens = nameTokens(name)
    const n = name.normalize("NFKC")
    const words = RegionWordsOf().codeColumn
    return tokens.some(t => CODE_TOKENS.includes(t) || words.tokens.includes(t))
        || words.substrings.some(c => n.includes(c.normalize("NFKC")))
        || IsPresetCodeColumn(name)
}

/** Integer types (DuckDB). A code column becomes text */
const INTEGER_DUCK_TYPES = ["TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT"]

export interface ValueGuess {
    type: ImportColumnType
    normalize: ImportColumnNormalizer[]
}

const INT32_MAX = 2 ** 31 - 1

/**
 * Guesses, from the values of a string column, how to read them as numbers or dates. The first few hundred rows are enough.
 * - Value readers of region packs (the Japanese calendar and year-month-day of jp.date_ja): all non-empty values have that shape -> that type and that normalization
 * - Numbers: all non-empty values read as numbers -> integer / bigint / double precision. If a value has full-width digits, a digit separator,
 *   a minus-sign symbol or surrounding whitespace, number normalization is added (plain number notation needs none; plain numeric strings become numbers too).
 *   A value with a leading 0 such as "01101" is taken as a code and not guessed.
 * Nothing is guessed if even one value does not fit (the server converts everything, so an unfit value would fail the import with invalid_value).
 * A code column (LooksLikeCodeColumn) with digit values becomes text (so the leading 0 of "01101" is kept). A column DuckDB read as an integer also becomes text
 * only with fromText (CSV, TSV: columns with a given type are read as strings, so the original notation survives). Integer columns of typed formats
 * such as FileGDB and GPKG have no leading 0 to protect, so they stay integers (OBJECTID and FID are not turned into text).
 */
export const GuessValueNormalize = (name: string, duckType: string, values: (string | null)[], options: { fromText?: boolean } = {}): ValueGuess | null => {
    const filled = values.filter((v): v is string => v !== null && v.trim() !== "")
    if (filled.length === 0) { return null }
    const fromText = options.fromText ?? true
    if (LooksLikeCodeColumn(name) && ((fromText && INTEGER_DUCK_TYPES.includes(duckType)) || (duckType === "VARCHAR" && filled.every(v => /^\s*\d+\s*$/.test(HalfWidth(v)))))) {
        return { type: "text", normalize: [] }
    }
    if (duckType !== "VARCHAR") { return null }
    const reader = Normalizers().find(d => filled.every(d.looksLike))
    if (reader) {
        // If a value read as a date has a time (13:30 on 2026-03-02 becomes 2026-03-02 13:30:00), the type is timestamp, not date (the time is kept)
        const withTime = reader.guessType === "date" && reader.types.includes("timestamp") && filled.some(v => /\d:\d{2}/.test(reader.apply(v) ?? ""))
        return { type: withTime ? "timestamp" : reader.guessType, normalize: [reader.id] }
    }
    const normalized = filled.map(NormalizeNumber)
    const nums = filled.map(ParseNumber)
    if (nums.some(n => n === null)) { return null }
    if (normalized.some(t => t !== null && /^[-+]?0\d/.test(t))) { return null }
    const integral = normalized.every(t => t !== null && /^[-+]?\d+$/.test(t))
    const type: ImportColumnType = !integral ? "double precision"
        : (nums as number[]).every(n => Math.abs(n) <= INT32_MAX) ? "integer" : "bigint"
    // Plain number notation (DuckDB CAST reads it as is) needs no normalization
    const plain = filled.every(v => NUMBER_RE.test(v))
    return { type, normalize: plain ? [] : ["number"] }
}
