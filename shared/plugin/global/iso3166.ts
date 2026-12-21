// Country code key (ISO 3166-1) for world-wide layers: a country statistics table (a country code column) -> country polygons (code_join).
// The join runs inside PG, so the expression that normalizes values to keys is PG SQL (an expression only; no function is created). A JS version of the same rules also exists (for guessing; golden tests check they agree).
//
// The key is alpha-2 (JP), the same form as the reference data (global.country = iso_a2 of Natural Earth).
// - Accepts alpha-2 (JP, jp), alpha-3 (JPN) and numeric (392; 36 with its leading 0 dropped becomes 036; the ".0" of a DuckDB decimal such as "392.0" is removed).
// - Codes not in the list (countries.ts) are not keys. The reserved exceptional codes UK (-> GB) and EL (-> GR, the EU statistics convention) are accepted.
// - Surrounding half-width spaces are removed. Letters are upper-cased only when they are 2 to 3 ASCII letters (avoids differences between JS and PG upper-casing rules).
// Country names (Japan and so on) are not joined on (spellings vary); name columns are not matched even in guessing.
//
// SECURITY (SQL expression): Iso3166KeySql is only a template that wraps the expression of the user's value column (what core puts in {value}); it never embeds values into SQL.
// The only things it embeds are the fixed table of this file (codes from countries.ts, alphanumeric only).
import { type CodeKeyDef, SQL_VALUE } from "../types"
import { COUNTRIES } from "./countries"

/** Exceptional ISO reserved codes that often appear in data -> alpha-2 */
const EXCEPTIONAL: Record<string, string> = { UK: "GB", EL: "GR" }

const ALPHA2 = new Set(COUNTRIES.map(c => c[0]))
const ALPHA3 = new Map(COUNTRIES.map(c => [c[1], c[0]]))
const NUMERIC = new Map(COUNTRIES.filter(c => c[2] !== "").map(c => [c[2], c[0]]))

/** Value -> string before keying (removes surrounding half-width spaces and a trailing ".0", and upper-cases 2 to 3 letters) */
const cleanJs = (value: string | number | null | undefined): string | null => {
    if (value === null || value === undefined) { return null }
    const s = String(value).replace(/^ +| +$/g, "").replace(/\.0+$/, "")
    if (s === "") { return null }
    return /^[A-Za-z]{2,3}$/.test(s) ? s.toUpperCase() : s
}

/** Value -> alpha-2 key. Null if it cannot be a key. */
export const NormalizeIso3166 = (value: string | number | null | undefined): string | null => {
    const s = cleanJs(value)
    if (s === null) { return null }
    if (ALPHA2.has(s)) { return s }
    if (EXCEPTIONAL[s]) { return EXCEPTIONAL[s] }
    if (ALPHA3.has(s)) { return ALPHA3.get(s)! }
    return /^[0-9]{1,3}$/.test(s) ? NUMERIC.get(s.padStart(3, "0")) ?? null : null
}

// ------------------------------------------------------------------ PG SQL (key expression)

const list = (values: Iterable<string>) => [...values].map(v => `'${v}'`).join(", ")
const cases = (map: Iterable<[string, string]>) => [...map].map(([from, to]) => `WHEN '${from}' THEN '${to}'`).join(" ")

/** Template of the key expression (PG; same rules as NormalizeIso3166). A subquery computes the value once. */
export const Iso3166KeySql = `(SELECT CASE
    WHEN s IN (${list(ALPHA2)}) THEN s
    WHEN s ~ '^[A-Z]{2}$' THEN CASE s ${cases(Object.entries(EXCEPTIONAL))} END
    WHEN s ~ '^[A-Z]{3}$' THEN CASE s ${cases(ALPHA3)} END
    WHEN s ~ '^[0-9]{1,3}$' THEN CASE lpad(s, 3, '0') ${cases(NUMERIC)} END
END FROM (SELECT CASE WHEN t ~ '^[A-Za-z]{2,3}$' THEN upper(t) ELSE t END AS s
    FROM (SELECT NULLIF(regexp_replace(btrim(${SQL_VALUE}), '\\.0+$', ''), '') AS t) AS kz_t) AS kz_s)`

// ------------------------------------------------------------------ Column guessing

/** Column name -> words (lower-cased, split on non-alphanumerics: ISO_A2, iso3166-1, country_code) */
const tokensOf = (name: string) => name.normalize("NFKC").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
/** Words of column names that look like a country code column (iso_a2 -> iso and a2; country_code -> country and code) */
const NAME_TOKENS = ["iso", "iso2", "iso3", "isoa2", "isoa3", "iso3166", "alpha2", "alpha3", "country", "countries", "cntry", "ctry", "cc", "nation", "adm0", "adm0a3"]
/** A column counts when at least this share of values can be keys */
const KEY_RATIO_MIN = 0.9

/**
 * Whether a column looks like a country code column: its name has a country or ISO word and 90% or more of values can be keys (a numeric-only column could be population, so the name decides).
 * Even without such a word, it is guessed when all values are 3 letters and 90% or more are alpha-3 (a run of JPN, USA, and so on does not line up by chance).
 */
const looksLike = (name: string, values: (string | null)[]): boolean => {
    const filled = values.filter((v): v is string => v !== null && v.trim() !== "")
    if (filled.length === 0) { return false }
    const keys = filled.filter(v => NormalizeIso3166(v) !== null).length
    if (keys < filled.length * KEY_RATIO_MIN) { return false }
    if (tokensOf(name).some(t => NAME_TOKENS.includes(t))) { return true }
    return filled.length >= 3 && filled.every(v => /^\s*[A-Z]{3}\s*$/.test(v))
}

export const ISO3166_CODE_KEY: CodeKeyDef = {
    id: "global.iso3166_1",
    label: { en_US: "country code (ISO 3166-1)" },
    normalize: NormalizeIso3166,
    keySql: Iso3166KeySql,
    looksLike,
    reference: { boundary: "global.country" },
    ai: "\"global.iso3166_1\" for ISO 3166-1 country codes (alpha-2 JP, alpha-3 JPN or numeric 392)",
}
