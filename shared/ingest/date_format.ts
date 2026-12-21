// Date and time format patterns: reads a value with the date_format of a column (a subset of LDML plus era symbols g and e)
// and turns it into YYYY-MM-DD[ HH:MM:SS[.f][+HH:MM]].
//
// Execution is DuckDB SQL (the same SQL in the server read.ts and the web UI preview). The JS version is used for sample display,
// match checks and golden tests. Both are built from the same regular expression strings (written to mean the same in RE2 and JS)
// and the same rules for broken values (same construction as ja_jp.date_ja).
//
// - Symbols: yyyy, yy, M, MM, d, dd, H, HH, h, hh, m, mm (minutes), s, ss, S... (fraction), a (AM/PM and the words of the language pack),
//   X, XX, XXX (time zone), g, gg, ggg (era), e (era year, including the first year), E... (weekday). Other letters are rejected.
//   Literal letters are quoted as '...' ('' is one ' character).
// - * matches zero or more non-digit characters (kazamap's own extension). It also absorbs the whitespace next to it in the pattern.
//   A literal * is written '*'.
// - The value and the pattern are first normalized: full-width to half-width, hyphen-like characters unified. A long-vowel mark in the pattern
//   is read as - only when it sits between digit symbols.
// - Matching starts at the beginning of the value and ignores trailing characters. But if the character right after the last digit symbol
//   is a digit, it is a mismatch.
// - Digits: yyyy is 4 digits and yy is 2. A 2-letter symbol next to another digit symbol without a separator takes exactly 2 digits,
//   otherwise 1 to 2 digits.
// - Whitespace: zero or more between a symbol and a separator, one or more for a space in the pattern, none between adjacent digit symbols.
//   Repeats of adjacent whitespace are never generated (ReDoS).
// - Broken values: month/day/hour/minute/second out of range, a day not in the calendar, outside the era range, a weekday that disagrees
//   with the date. A broken value is a mismatch.
// - Multiple patterns: among those that read without being broken, the one matching the longest part of the value wins. Ties go to the pattern written first.
// - Unmatched values: error (the original value is kept, so the type cast fails), null, today (midnight of the base date), now (the time of the run), or a fixed value.
//
// The era table (eras) and the words for AM/PM, weekdays and months come from the language pack (DateFormatPackContext). Compilation takes them as arguments.
// Must not depend on Node APIs.

import type { ImportColumnType } from "../plugin/types"
import { RegionDateFormats, RegionEras, RegionWordsOf } from "../plugin/registry"
import { HalfWidth, NormalizeHyphen } from "./normalize"

/** DuckDB string literal (as in standard SQL, \ is not special) */
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`

// ------------------------------------------------------------------ Types

/** What to do with a value that does not match */
export type DateFormatUnmatched = "error" | "null" | "today" | "now" | { value: string }

/** The date_format of a column */
export interface DateFormatSpec {
    /** Patterns (1 to 8) */
    patterns: string[]
    /** Year used when the pattern has no year (a number, or "import" for the year of the base date) */
    year?: number | "import"
    /** Handling of unmatched values (default "error") */
    unmatched?: DateFormatUnmatched
}

/** An era. names are in the order of g, gg, ggg (for Reiwa: the Latin initial, one character, the full name). start is the first day (YYYY-MM-DD) */
export interface DateEra {
    names: [string, string, string]
    start: string
}

/** Base date. today is YYYY-MM-DD and now is YYYY-MM-DD HH:MM:SS (both wall clock of the base time zone) */
export interface DateFormatBase {
    today: string
    now: string
}

export interface DateFormatContext {
    base: DateFormatBase
    /** Era table (language pack). Without it g and e cannot be used */
    eras?: readonly DateEra[]
    /** Words for a (AM/PM of the language pack). AM and PM (any case) are always read */
    ampm?: { am: readonly string[], pm: readonly string[] }
    /** Words for E (weekdays of the language pack, 7 from Sunday). English weekdays (Sun, Sunday, ...) are always read */
    weekdays?: readonly (readonly string[])[]
    /** Words for MMM and MMMM (month names of the language pack, 12 from January). English months (Jan, January, ...) are always read */
    months?: readonly (readonly string[])[]
    /** Words read as year 1 by e (the first-year word of the language pack; for ja_jp the gannen word). Numeric years are always read */
    eraFirstYear?: readonly string[]
}

export const DATE_FORMAT_MAX_PATTERNS = 8

/** A pattern error. pattern is the index in patterns */
export interface DateFormatIssue {
    code:
        | "no_patterns" | "too_many_patterns"
        | "unknown_symbol" | "bad_count" | "unclosed_quote" | "duplicate_symbol" | "conflict_symbol"
        | "era_needs_both" | "ampm_needs_hour" | "no_symbol" | "eras_required" | "year_required"
        | "time_needs_hour" | "today_on_time" | "weekday_needs_day"
    pattern?: number
    symbol?: string
}

// ------------------------------------------------------------------ Pattern parsing

/** Symbols (one letter each) and the counts allowed */
const SYMBOL_COUNTS: Record<string, readonly number[]> = {
    y: [2, 4], M: [1, 2, 3, 4], d: [1, 2], H: [1, 2], h: [1, 2], m: [1, 2], s: [1, 2],
    S: [1, 2, 3, 4, 5, 6, 7, 8, 9], a: [1], X: [1, 2, 3], g: [1, 2, 3], e: [1], E: [1, 2, 3, 4],
}
/** Symbols that read digits (only these take part in the digit-count and trailing-digit checks. M with MMM or MMMM is a word, so isNumericField checks the count) */
const NUMERIC_SYMBOLS = ["y", "M", "d", "H", "h", "m", "s", "S", "e"]

export type DateFormatToken =
    | { kind: "field", symbol: string, count: number }
    | { kind: "literal", text: string }
    /** * (zero or more non-digit characters) */
    | { kind: "skip" }

/** What the pattern tells (used for warnings and validation on the screen) */
export interface DateFormatInfo {
    /** The year is known (yyyy, yy, era) */
    hasYear: boolean
    /** Has a date symbol (year, month, day, era) */
    hasDate: boolean
    /** Has an hour symbol (H, h) */
    hasHour: boolean
    /** Has a time symbol (hour, minute, second, fraction) */
    hasTime: boolean
    hasTimeZone: boolean
    hasEra: boolean
}

export type ParsedDateFormat =
    | { ok: true, tokens: DateFormatToken[], info: DateFormatInfo }
    | { ok: false, issue: DateFormatIssue }

const isLetter = (c: string) => /^[A-Za-z]$/.test(c)
/** MMM and MMMM are month names */
const isMonthName = (t: DateFormatToken | undefined) => t?.kind === "field" && t.symbol === "M" && t.count >= 3
const isNumericField = (t: DateFormatToken | undefined) => t?.kind === "field" && NUMERIC_SYMBOLS.includes(t.symbol) && !isMonthName(t)

/** Pattern preprocessing: full-width to half-width, hyphen-like characters (same table as for values), surrounding whitespace */
const normalizePattern = (pattern: string) => NormalizeHyphen(HalfWidth(pattern)).trim()

/** Splits a pattern into symbols and literal characters. Returns an issue if it is wrong */
export const ParseDateFormat = (pattern: string): ParsedDateFormat => {
    const f = normalizePattern(pattern)
    const tokens: DateFormatToken[] = []
    const pushLiteral = (text: string) => {
        const last = tokens[tokens.length - 1]
        if (last?.kind === "literal") { last.text += text } else { tokens.push({ kind: "literal", text }) }
    }
    let i = 0
    while (i < f.length) {
        const c = f[i]
        if (c === "'") {
            // '' is one ' character. The inside of '...' is matched as is
            if (f[i + 1] === "'") { pushLiteral("'"); i += 2; continue }
            let text = ""
            let j = i + 1
            for (; j < f.length; j++) {
                if (f[j] === "'") {
                    if (f[j + 1] === "'") { text += "'"; j++; continue }
                    break
                }
                text += f[j]
            }
            if (j >= f.length) { return { ok: false, issue: { code: "unclosed_quote" } } }
            if (text) { pushLiteral(text) }
            i = j + 1
            continue
        }
        if (c === "*") {
            // Consecutive ** count as one
            if (tokens[tokens.length - 1]?.kind !== "skip") { tokens.push({ kind: "skip" }) }
            i++
            continue
        }
        if (isLetter(c)) {
            let j = i
            while (f[j] === c) { j++ }
            const count = j - i
            const counts = SYMBOL_COUNTS[c]
            if (!counts) { return { ok: false, issue: { code: "unknown_symbol", symbol: c } } }
            if (!counts.includes(count)) { return { ok: false, issue: { code: "bad_count", symbol: c.repeat(count) } } }
            tokens.push({ kind: "field", symbol: c, count })
            i = j
            continue
        }
        pushLiteral(c)
        i++
    }
    // Whitespace next to * is absorbed by * (so that repeats of whitespace never sit side by side). Whitespace-only literals are removed and adjacent * become one
    for (let k = 0; k < tokens.length; k++) {
        const t = tokens[k]
        if (t.kind !== "literal") { continue }
        if (tokens[k - 1]?.kind === "skip") { t.text = t.text.replace(/^[\t\n\v\f\r ]+/, "") }
        if (tokens[k + 1]?.kind === "skip") { t.text = t.text.replace(/[\t\n\v\f\r ]+$/, "") }
        if (!t.text) { tokens.splice(k, 1); k -= 2; if (k < -1) { k = -1 } }
    }
    for (let k = tokens.length - 1; k > 0; k--) {
        if (tokens[k].kind === "skip" && tokens[k - 1].kind === "skip") { tokens.splice(k, 1) }
    }
    // Characters the language pack reads as - only between digits (ja_jp: the long-vowel mark) become - only between digit symbols.
    // On the value side, NormalizeHyphen does the same for characters between digits.
    const digitDashes = RegionWordsOf().digitDashes
    tokens.forEach((t, k) => {
        if (t.kind === "literal" && digitDashes.includes(t.text) && isNumericField(tokens[k - 1]) && isNumericField(tokens[k + 1])) { t.text = "-" }
    })

    const symbols = tokens.flatMap(t => t.kind === "field" ? [t.symbol] : [])
    const dup = symbols.find((s, k) => symbols.indexOf(s) !== k)
    if (dup) { return { ok: false, issue: { code: "duplicate_symbol", symbol: dup } } }
    const has = (s: string) => symbols.includes(s)
    if (has("H") && has("h")) { return { ok: false, issue: { code: "conflict_symbol", symbol: "h" } } }
    if (has("y") && (has("g") || has("e"))) { return { ok: false, issue: { code: "conflict_symbol", symbol: "g" } } }
    if (has("g") !== has("e")) { return { ok: false, issue: { code: "era_needs_both", symbol: has("g") ? "e" : "g" } } }
    if (has("a") && !has("H") && !has("h")) { return { ok: false, issue: { code: "ampm_needs_hour", symbol: "a" } } }
    if (has("E") && !(has("M") && has("d"))) { return { ok: false, issue: { code: "weekday_needs_day", symbol: "E" } } }
    if (!symbols.some(s => NUMERIC_SYMBOLS.includes(s))) { return { ok: false, issue: { code: "no_symbol" } } }
    const hasHour = has("H") || has("h")
    return {
        ok: true,
        tokens,
        info: {
            hasYear: has("y") || has("e"),
            hasDate: ["y", "M", "d", "e"].some(has),
            hasHour,
            hasTime: hasHour || ["m", "s", "S"].some(has),
            hasTimeZone: has("X"),
            hasEra: has("e"),
        },
    }
}

/** Decides the column type from the patterns (when applied to a column that is not a date or time). Used by the dialog, the AI assist and try_date_format */
export const DateFormatTypeOf = (infos: DateFormatInfo[]): ImportColumnType => {
    const date = infos.some(i => i.hasDate)
    const time = infos.some(i => i.hasTime)
    return date && time ? (infos.some(i => i.hasTimeZone) ? "timestamptz" : "timestamp") : date ? "date" : "time"
}

/**
 * Errors of a column's date_format (used by validation). eras tells whether an era table exists, and type is the column type (checked for time columns).
 * Type warnings (a time in a date column, a time zone in a column other than timestamptz) are left to the screen (info of ParseDateFormat).
 */
export const DateFormatIssues = (spec: DateFormatSpec, options: { eras: boolean, type?: ImportColumnType | null }): DateFormatIssue[] => {
    const issues: DateFormatIssue[] = []
    if (spec.patterns.length === 0) { issues.push({ code: "no_patterns" }) }
    if (spec.patterns.length > DATE_FORMAT_MAX_PATTERNS) { issues.push({ code: "too_many_patterns" }) }
    spec.patterns.forEach((p, k) => {
        const parsed = ParseDateFormat(p)
        if (!parsed.ok) { issues.push({ ...parsed.issue, pattern: k }); return }
        if (parsed.info.hasEra && !options.eras) { issues.push({ code: "eras_required", pattern: k, symbol: "g" }) }
        if (parsed.info.hasDate && !parsed.info.hasYear && spec.year === undefined) { issues.push({ code: "year_required", pattern: k }) }
        if (options.type === "time" && !parsed.info.hasHour) { issues.push({ code: "time_needs_hour", pattern: k }) }
    })
    if (options.type === "time" && spec.unmatched === "today") { issues.push({ code: "today_on_time" }) }
    return issues
}

// ------------------------------------------------------------------ Regular expressions (same meaning in RE2 and JS)

/** Whitespace (\s differs between JS and RE2, so ASCII whitespace is spelled out. Full-width spaces become half-width beforehand) */
const WS = "[\\t\\n\\v\\f\\r ]"
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")
/** Letters match in any case (JS regular expressions have no (?i:...), so character classes are used) */
const caseless = (s: string) => [...s].map(c => isLetter(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : escapeRe(c)).join("")
/** Alternation of words, longest first (so that the full era name is tried before its one-character form) */
const alternatives = (words: readonly string[]) => [...new Set(words)].filter(Boolean).sort((a, b) => b.length - a.length).map(caseless).join("|")

const AM_WORDS = ["AM"]
const PM_WORDS = ["PM"]
/** English weekdays, from Sunday */
const WEEKDAY_WORDS: readonly (readonly string[])[] = [
    ["Sun", "Sunday"], ["Mon", "Monday"], ["Tue", "Tues", "Tuesday"], ["Wed", "Wednesday"],
    ["Thu", "Thur", "Thurs", "Thursday"], ["Fri", "Friday"], ["Sat", "Saturday"],
]
/** English months, from January */
const MONTH_WORDS: readonly (readonly string[])[] = [
    ["Jan", "January"], ["Feb", "February"], ["Mar", "March"], ["Apr", "April"], ["May"], ["Jun", "June"],
    ["Jul", "July"], ["Aug", "August"], ["Sep", "Sept", "September"], ["Oct", "October"], ["Nov", "November"], ["Dec", "December"],
]
/** Word (uppercase) to position (array order, from 0). If a word is in two positions the first wins (English first) */
const wordIndexOf = (...lists: (readonly (readonly string[])[])[]): Map<string, number> => {
    const index = new Map<string, number>()
    lists.forEach(list => list.forEach((ws, k) => ws.forEach(w => {
        const u = w.toUpperCase()
        if (!index.has(u)) { index.set(u, k) }
    })))
    return index
}
/** Weekday word to 0 (Sunday) .. 6 */
const weekdayIndexOf = (ctx: DateFormatContext) => wordIndexOf(WEEKDAY_WORDS, ctx.weekdays ?? [])
/** Month word to 1..12 */
const monthIndexOf = (ctx: DateFormatContext) => new Map([...wordIndexOf(MONTH_WORDS, ctx.months ?? [])].map(([w, k]) => [w, k + 1]))
/** Day of week (0 = Sunday). Sakamoto's formula, same as kz_date_format_dow in SQL */
const dayOfWeek = (y: number, m: number, d: number) => {
    const yy = m < 3 ? y - 1 : y
    return (yy + Math.floor(yy / 4) - Math.floor(yy / 100) + Math.floor(yy / 400) + [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4][m - 1] + d) % 7
}
/** Regular expression of * (zero or more non-digits). It also absorbs the whitespace on both sides, which parsing has removed */
const SKIP_RE = "[^0-9]*"

/** Capture slot per symbol, in the order of the regular expression groups */
type Slot = "y" | "M" | "d" | "H" | "h" | "m" | "s" | "S" | "a" | "X" | "g" | "e" | "E"

interface CompiledPattern {
    /** Shaped like ^(body)(?:[^0-9]|$). Group 1 is the body (the matched length), groups from 2 follow slots */
    re: string
    slots: Slot[]
    tokens: DateFormatToken[]
    info: DateFormatInfo
    yearDigits: 2 | 4 | 0
    /** The month is a name (MMM, MMMM) */
    monthName: boolean
    /** Granularity of the era range check (a pattern without month and day is checked by year) */
    eraPrecision: "year" | "month" | "day"
}

const fieldRe = (t: Extract<DateFormatToken, { kind: "field" }>, fixed: boolean, ctx: DateFormatContext): string => {
    if (isMonthName(t)) { return `(${alternatives([...monthIndexOf(ctx).keys()])})` }
    switch (t.symbol) {
        case "y": return `([0-9]{${t.count}})`
        case "M": case "d": case "H": case "h": case "m": case "s":
            return t.count === 2 && fixed ? "([0-9]{2})" : "([0-9]{1,2})"
        case "S": return fixed ? `([0-9]{${t.count}})` : "([0-9]{1,9})"
        case "e": return ctx.eraFirstYear?.length ? `(${alternatives(ctx.eraFirstYear)}|[0-9]{1,2})` : "([0-9]{1,2})"
        case "a": return `(${alternatives([...AM_WORDS, ...PM_WORDS, ...ctx.ampm?.am ?? [], ...ctx.ampm?.pm ?? []])})`
        case "X":
            return t.count === 1 ? "([Zz]|[+-][0-9]{2}(?:[0-9]{2})?)"
                : t.count === 2 ? "([Zz]|[+-][0-9]{4})"
                : "([Zz]|[+-][0-9]{2}:[0-9]{2})"
        case "g": return `(${alternatives((ctx.eras ?? []).map(e => e.names[t.count - 1]))})`
        case "E": return `(${alternatives([...weekdayIndexOf(ctx).keys()])})`
    }
    throw new Error(`unknown date format symbol: ${t.symbol}`)
}

const compilePattern = (pattern: string, ctx: DateFormatContext): CompiledPattern => {
    const parsed = ParseDateFormat(pattern)
    if (!parsed.ok) { throw new DateFormatError(parsed.issue) }
    const { tokens, info } = parsed
    if (info.hasEra && !ctx.eras?.length) { throw new DateFormatError({ code: "eras_required", symbol: "g" }) }
    const slots: Slot[] = []
    let body = ""
    tokens.forEach((t, k) => {
        const prev = tokens[k - 1]
        const next = tokens[k + 1]
        // * is zero or more non-digits, but one or more between digit symbols (so the numbers do not run together; same as whitespace)
        if (t.kind === "skip") { body += isNumericField(prev) && isNumericField(next) ? "[^0-9]+" : SKIP_RE; return }
        if (t.kind === "literal") {
            const text = t.text
            // Whitespace in the pattern means one or more only when both neighbors are digits (a digit symbol, or a literal ending or starting
            // with a digit), so that numbers do not run together. Otherwise it means zero or more (a pattern like `d<day mark> H<hour mark>` also
            // matches a value written without the space).
            // Between a symbol and a separator character: zero or more (a separator starting or ending with whitespace is absorbed by that whitespace)
            const parts = text.split(/([\t\n\v\f\r ]+)/).filter(Boolean)
            const digitAt = (j: number, side: "left" | "right") => {
                const p = parts[j]
                if (p !== undefined) { return side === "left" ? /[0-9]$/.test(p) : /^[0-9]/.test(p) }
                return isNumericField(side === "left" ? prev : next)
            }
            const src = parts.map((p, j) => !/^[\t\n\v\f\r ]+$/.test(p) ? escapeRe(p)
                : digitAt(j - 1, "left") && digitAt(j + 1, "right") ? `${WS}+` : `${WS}*`).join("")
            const lead = prev?.kind === "field" && !/^[\t\n\v\f\r ]/.test(text) ? `${WS}*` : ""
            const trail = next?.kind === "field" && !/[\t\n\v\f\r ]$/.test(text) ? `${WS}*` : ""
            body += lead + src + trail
            return
        }
        // Digit symbols without a separator are split by digit count. Whitespace is allowed next to word symbols (g, a, X)
        const fixed = isNumericField(t) && (isNumericField(prev) || isNumericField(next))
        if (prev?.kind === "field" && !(isNumericField(prev) && isNumericField(t))) { body += `${WS}*` }
        body += fieldRe(t, fixed, ctx)
        slots.push(t.symbol as Slot)
    })
    const last = tokens[tokens.length - 1]
    const re = `^(${body})${isNumericField(last) ? "(?:[^0-9]|$)" : ""}`
    const yToken = tokens.find(t => t.kind === "field" && t.symbol === "y")
    return {
        re,
        slots,
        tokens,
        info,
        yearDigits: yToken?.kind === "field" ? (yToken.count as 2 | 4) : 0,
        monthName: tokens.some(isMonthName),
        eraPrecision: slots.includes("M") && slots.includes("d") ? "day" : slots.includes("M") ? "month" : "year",
    }
}

export class DateFormatError extends Error {
    readonly issue: DateFormatIssue
    constructor(issue: DateFormatIssue) {
        super(`date_format: ${issue.code}${issue.symbol ? ` (${issue.symbol})` : ""}`)
        this.issue = issue
    }
}

// ------------------------------------------------------------------ Era table

interface EraTable {
    /** Name (uppercase) to position (from 0, in order of start date) */
    index: Map<string, number>
    /** Start as a number of year, year-month and year-month-day (2019, 201905, 20190501) */
    startY: number[]
    startYM: number[]
    startYMD: number[]
}

const ymdKey = (s: string) => Number(s.replaceAll("-", ""))

const eraTableOf = (eras: readonly DateEra[] | undefined): EraTable => {
    const sorted = [...eras ?? []].sort((a, b) => ymdKey(a.start) - ymdKey(b.start))
    const index = new Map<string, number>()
    sorted.forEach((e, k) => e.names.forEach(n => index.set(n.toUpperCase(), k)))
    const ymd = sorted.map(e => ymdKey(e.start))
    return { index, startY: ymd.map(n => Math.floor(n / 10000)), startYM: ymd.map(n => Math.floor(n / 100)), startYMD: ymd }
}

// ------------------------------------------------------------------ Applying to one value in JS

const isWs = (c: string) => "\t\n\v\f\r ".includes(c)
/**
 * Value preprocessing: full-width to half-width, hyphen-like characters, surrounding whitespace (same as kz_date_format_text in SQL).
 * Trailing whitespace is counted from the end instead of removed with /[...]+$/, which rereads from every position on a long run of whitespace (JS regular expressions backtrack).
 */
export const PrepareDateFormatValue = (s: string) => {
    const t = NormalizeHyphen(HalfWidth(s))
    let a = 0
    let b = t.length
    while (a < b && isWs(t[a])) { a++ }
    while (b > a && isWs(t[b - 1])) { b-- }
    return t.slice(a, b)
}

const pad = (n: number, w: number) => String(n).padStart(w, "0")
const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
const daysIn = (y: number, m: number) => m === 2 ? (isLeap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31

/** Output shape for the column type (date: date only, time: time only, otherwise date and time) */
type Shape = "date" | "time" | "full"
const shapeOf = (type: ImportColumnType | null | undefined): Shape => type === "date" ? "date" : type === "time" ? "time" : "full"

/** Result for one value. pattern is the index of the pattern that read it (null if none), length is the matched length within the value */
export interface DateFormatMatch {
    value: string | null
    pattern: number | null
    length: number
}

export interface CompiledDateFormat {
    /** Reads one value (an unmatched value is handled as unmatched says; an empty one gives null) */
    apply: (value: string | null) => string | null
    /** Reads one value and also returns which pattern read it (for the sample on the screen) */
    match: (value: string | null) => DateFormatMatch
    /**
     * DuckDB expression that reads the column expression e (anything castable to VARCHAR). Needs the macros (DATE_FORMAT_MACROS_SQL).
     * With column (used by imports), an unmatched value under unmatched=error is not kept as is: DuckDB error() reports the column name and the value
     * (a message starting with DATE_FORMAT_ERROR_PREFIX).
     */
    sql: (e: string, column?: string) => string
}

/** Start of the DuckDB error() message for an unmatched value during an import (ToReadError in read.ts turns it into invalid_value) */
export const DATE_FORMAT_ERROR_PREFIX = "date_format: no pattern matched"
/** Length (characters) of the value shown in that message */
const ERROR_VALUE_MAX = 64

/**
 * Compiles the date_format of a column. type is the column type (it decides the output shape and the shape of today and now).
 * A wrong pattern throws DateFormatError (run DateFormatIssues first to validate).
 */
export const CompileDateFormat = (spec: DateFormatSpec, type: ImportColumnType | null | undefined, ctx: DateFormatContext): CompiledDateFormat => {
    if (spec.patterns.length === 0) { throw new DateFormatError({ code: "no_patterns" }) }
    if (spec.patterns.length > DATE_FORMAT_MAX_PATTERNS) { throw new DateFormatError({ code: "too_many_patterns" }) }
    const patterns = spec.patterns.map((p, k) => {
        try {
            const c = compilePattern(p, ctx)
            if (c.info.hasDate && !c.info.hasYear && spec.year === undefined) { throw new DateFormatError({ code: "year_required" }) }
            return c
        } catch (e) {
            throw e instanceof DateFormatError ? new DateFormatError({ ...e.issue, pattern: k }) : e
        }
    })
    const shape = shapeOf(type)
    const eras = eraTableOf(ctx.eras)
    const baseYear = Number(ctx.base.today.slice(0, 4))
    const fixedYear = spec.year === undefined || spec.year === "import" ? baseYear : spec.year
    const pmWords = new Set([...PM_WORDS, ...ctx.ampm?.pm ?? []].map(w => w.toUpperCase()))
    const firstYearWords = [...new Set((ctx.eraFirstYear ?? []).map(w => w.toUpperCase()))]
    const weekdays = weekdayIndexOf(ctx)
    const months = monthIndexOf(ctx)
    const unmatched = spec.unmatched ?? "error"
    const unmatchedValue = (t: string): string | null => {
        if (unmatched === "error") { return t }
        if (unmatched === "null") { return null }
        if (unmatched === "today") { return shape === "date" ? ctx.base.today : `${ctx.base.today} 00:00:00` }
        if (unmatched === "now") { return shape === "date" ? ctx.base.now.slice(0, 10) : shape === "time" ? ctx.base.now.slice(11) : ctx.base.now }
        return unmatched.value
    }

    /** Reads with one pattern (null if it does not match or the value is broken) */
    const readOne = (c: CompiledPattern, t: string): { value: string, length: number } | null => {
        const m = new RegExp(c.re).exec(t)
        if (!m) { return null }
        const g = (slot: Slot) => { const k = c.slots.indexOf(slot); return k < 0 ? undefined : m[k + 2] }
        const num = (slot: Slot, def: number) => { const v = g(slot); return v === undefined ? def : Number(v) }
        const eraName = g("g")
        const eraIdx = eraName === undefined ? -1 : eras.index.get(eraName.toUpperCase()) ?? -1
        const eraYear = firstYearWords.includes(g("e")?.toUpperCase() ?? "") ? 1 : num("e", 0)
        const y = c.yearDigits === 4 ? num("y", 0)
            : c.yearDigits === 2 ? baseYear - (((baseYear % 100) - num("y", 0) + 100) % 100)
            : eraName !== undefined ? (eras.startY[eraIdx] ?? 0) - 1 + eraYear
            : fixedYear
        const mv = g("M")
        const mo = mv === undefined ? 1 : c.monthName ? months.get(mv.toUpperCase()) ?? 0 : Number(mv)
        const d = num("d", 1)
        const hourSlot: Slot = c.slots.includes("h") ? "h" : "H"
        const hr = num(hourSlot, 0)
        const ap = g("a")
        const mi = num("m", 0)
        const s = num("s", 0)
        // Broken values
        if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) { return null }
        if (hr > (ap !== undefined || hourSlot === "h" ? 12 : 23) || mi > 59 || s > 59) { return null }
        const wd = g("E")
        if (wd !== undefined && weekdays.get(wd.toUpperCase()) !== dayOfWeek(y, mo, d)) { return null }
        if (eraName !== undefined) {
            if (eraIdx < 0 || eraYear < 1) { return null }
            const [key, starts] = c.eraPrecision === "day" ? [y * 10000 + mo * 100 + d, eras.startYMD]
                : c.eraPrecision === "month" ? [y * 100 + mo, eras.startYM] : [y, eras.startY]
            const next = starts[eraIdx + 1]
            if (key < starts[eraIdx] || (next !== undefined && (c.eraPrecision === "day" ? key >= next : key > next))) { return null }
        }
        const h24 = ap === undefined ? hr : pmWords.has(ap.toUpperCase()) ? (hr === 12 ? 12 : hr + 12) : (hr === 12 ? 0 : hr)
        const frac = g("S")
        const tz = g("X")
        const date = `${pad(y, 4)}-${pad(mo, 2)}-${pad(d, 2)}`
        const time = `${pad(h24, 2)}:${pad(mi, 2)}:${pad(s, 2)}${frac === undefined ? "" : `.${frac}`}`
        const zone = tz === undefined ? "" : tz.toUpperCase() === "Z" ? "+00:00" : `${tz.slice(0, 3)}:${tz.replace(":", "").slice(3, 5) || "00"}`
        const value = shape === "date" ? (c.info.hasDate ? date : time)
            : shape === "time" ? time + zone
            : c.info.hasDate && c.info.hasTime ? `${date} ${time}${zone}`
            : c.info.hasDate ? date : time + zone
        return { value, length: [...m[1]].length }
    }

    const match = (value: string | null): DateFormatMatch => {
        if (value === null) { return { value: null, pattern: null, length: 0 } }
        const t = PrepareDateFormatValue(value)
        if (t === "") { return { value: null, pattern: null, length: 0 } }
        let best: (DateFormatMatch & { value: string }) | null = null
        patterns.forEach((c, k) => {
            const r = readOne(c, t)
            if (r && (!best || r.length > best.length)) { best = { value: r.value, pattern: k, length: r.length } }
        })
        return best ?? { value: unmatchedValue(t), pattern: null, length: 0 }
    }

    // ---------------------------------------------------------------- DuckDB expression (same rules as readOne)

    const eraListSql = (xs: number[]) => `[${xs.join(", ")}]`
    const eraIndexSql = (name: string) => eras.index.size === 0 ? "NULL"
        : `CASE upper(${name}) ${[...eras.index].map(([n, k]) => `WHEN ${lit(n)} THEN ${k + 1}`).join(" ")} END`
    const patternSql = (c: CompiledPattern, k: number) => {
        const names = ["k0", ...c.slots.map((_s, j) => `k${j + 1}`)]
        const field = (slot: Slot) => { const j = c.slots.indexOf(slot); return j < 0 ? null : `p.k${j + 1}` }
        const int = (slot: Slot, def: number) => { const f = field(slot); return f ? `TRY_CAST(${f} AS INTEGER)` : String(def) }
        const eraName = field("g")
        const wd = field("E")
        const eraYear = !field("e") ? "0"
            : firstYearWords.length ? `CASE WHEN upper(${field("e")}) IN (${firstYearWords.map(lit).join(", ")}) THEN 1 ELSE TRY_CAST(${field("e")} AS INTEGER) END`
            : `TRY_CAST(${field("e")} AS INTEGER)`
        const y = c.yearDigits === 4 ? int("y", 0)
            : c.yearDigits === 2 ? `${baseYear} - ((${baseYear % 100} - ${int("y", 0)} + 100) % 100)`
            : eraName ? `${eraListSql(eras.startY)}[${eraIndexSql(eraName)}] - 1 + ${eraYear}`
            : String(fixedYear)
        const hourSlot: Slot = c.slots.includes("h") ? "h" : "H"
        const ap = field("a")
        const pm = ap ? `upper(${ap}) IN (${[...pmWords].map(lit).join(", ")})` : "false"
        const maxHour = ap || hourSlot === "h" ? 12 : 23
        const eraCheck = !eraName ? "true" : (() => {
            const [key, starts] = c.eraPrecision === "day" ? ["q.y * 10000 + q.mo * 100 + q.d", eras.startYMD]
                : c.eraPrecision === "month" ? ["q.y * 100 + q.mo", eras.startYM] : ["q.y", eras.startY]
            const nexts = eraListSql([...starts.slice(1), 0])
            return `q.er IS NOT NULL AND q.ey >= 1 AND ${key} >= ${eraListSql(starts)}[q.er]
                AND (q.er = ${starts.length} OR ${key} ${c.eraPrecision === "day" ? "<" : "<="} ${nexts}[q.er])`
        })()
        const frac = field("S")
        const tz = field("X")
        const date = "printf('%04d-%02d-%02d', q.y, q.mo, q.d)"
        const time = `printf('%02d:%02d:%02d', CASE WHEN ${pm} THEN (CASE WHEN q.hr = 12 THEN 12 ELSE q.hr + 12 END)
            ${ap ? "ELSE (CASE WHEN q.hr = 12 THEN 0 ELSE q.hr END)" : "ELSE q.hr"} END, q.mi, q.s)${frac ? ` || '.' || ${frac}` : ""}`
        const zone = tz ? ` || CASE WHEN upper(${tz}) = 'Z' THEN '+00:00' ELSE substr(${tz}, 1, 3) || ':' || coalesce(nullif(substr(replace(${tz}, ':', ''), 4, 2), ''), '00') END` : ""
        const value = shape === "date" ? (c.info.hasDate ? date : time)
            : shape === "time" ? time + zone
            : c.info.hasDate && c.info.hasTime ? `${date} || ' ' || ${time}${zone}`
            : c.info.hasDate ? date : time + zone
        const q = `struct_pack(y := ${y}, mo := ${c.monthName ? `CASE upper(${field("M")}) ${[...months].map(([n, k]) => `WHEN ${lit(n)} THEN ${k}`).join(" ")} ELSE 0 END` : int("M", 1)}, d := ${int("d", 1)}, hr := ${int(hourSlot, 0)}, mi := ${int("m", 0)}, s := ${int("s", 0)},
            er := ${eraName ? eraIndexSql(eraName) : "NULL"}, ey := ${eraYear},
            wd := ${wd ? `CASE upper(${wd}) ${[...weekdays].map(([n, k]) => `WHEN ${lit(n)} THEN ${k}`).join(" ")} END` : "NULL"})`
        const valid = `q.y BETWEEN 1 AND 9999 AND q.mo BETWEEN 1 AND 12 AND q.d BETWEEN 1 AND kz_date_format_days(q.y, q.mo)
            AND q.hr <= ${maxHour} AND q.mi <= 59 AND q.s <= 59 AND ${eraCheck}${wd ? " AND q.wd = kz_date_format_dow(q.y, q.mo, q.d)" : ""}`
        return `(list_transform([regexp_extract(t, ${lit(c.re)}, [${names.map(lit).join(", ")}])], p -> CASE WHEN p.k0 <> '' THEN
            (list_transform([${q}], q -> CASE WHEN ${valid} THEN struct_pack(k := -length(p.k0), i := ${k}, v := ${value}) END))[1] END))[1]`
    }
    const unmatchedSql = (column?: string) => unmatched !== "error" ? (() => { const v = unmatchedValue(""); return v === null ? "NULL" : lit(v) })()
        : column === undefined ? "t"
        // coalesce does not evaluate later arguments once an earlier one has a value, so error() is not called for a matched value
        : `error(${lit(`${DATE_FORMAT_ERROR_PREFIX} (column ${JSON.stringify(column)}): `)} || CAST(to_json(left(t, ${ERROR_VALUE_MAX})) AS VARCHAR))`
    const sql = (e: string, column?: string) => `(list_transform([kz_date_format_text(CAST(${e} AS VARCHAR))], t -> CASE WHEN t IS NULL OR t = '' THEN NULL ELSE coalesce(
        list_sort(list_filter([${patterns.map(patternSql).join(",\n        ")}], x -> x.v IS NOT NULL))[1].v, ${unmatchedSql(column)}) END))[1]`

    return { apply: v => match(v).value, match, sql }
}

/** DuckDB macros (TEMP; included in IngestMacrosSql; they use kz_half_width and kz_hyphen) */
export const DATE_FORMAT_MACROS_SQL = [
    `CREATE OR REPLACE TEMP MACRO kz_date_format_text(s) AS regexp_replace(kz_hyphen(kz_half_width(s)), ${lit(`^${WS}+|${WS}+$`)}, '', 'g')`,
    `CREATE OR REPLACE TEMP MACRO kz_date_format_days(y, m) AS CASE WHEN m = 2 THEN CASE WHEN (y % 4 = 0 AND y % 100 <> 0) OR y % 400 = 0 THEN 29 ELSE 28 END
        WHEN m IN (4, 6, 9, 11) THEN 30 ELSE 31 END`,
    // Day of week (0 = Sunday). Same Sakamoto formula as dayOfWeek. make_date is not used because it raises on out-of-range values
    `CREATE OR REPLACE TEMP MACRO kz_date_format_dow(y, m, d) AS ((y - CASE WHEN m < 3 THEN 1 ELSE 0 END)
        + (y - CASE WHEN m < 3 THEN 1 ELSE 0 END) // 4 - (y - CASE WHEN m < 3 THEN 1 ELSE 0 END) // 100
        + (y - CASE WHEN m < 3 THEN 1 ELSE 0 END) // 400 + [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4][m] + d) % 7`,
]

// ------------------------------------------------------------------ What the packs provide

/**
 * The era table and the AM/PM, weekday and month words from the language pack (eras, words.ampm, words.weekdays and words.months of RegionPack).
 * Used by validation (shared/types/import.ts) and by imports (read.ts). Without a pack that has an era table there are no eras
 * (era symbols are then reported as eras_required, and AM/PM reads only AM and PM).
 */
export const DateFormatPackContext = (): Omit<DateFormatContext, "base"> => {
    const eras = RegionEras()
    const { ampm, weekdays, months, eraFirstYear } = RegionWordsOf()
    return {
        ...eraFirstYear.length ? { eraFirstYear } : {},
        ...eras.length ? { eras } : {},
        ...ampm.am.length || ampm.pm.length ? { ampm } : {},
        ...weekdays.some(ws => ws.length) ? { weekdays } : {},
        ...months.some(ws => ws.length) ? { months } : {},
    }
}

/** Core pattern candidates (year-first Gregorian and month names). Patterns whose day/month order differs by country or region, and the Japanese calendar, come from the pack dateFormats */
const CORE_DATE_FORMATS = [
    "yyyy-MM-dd", "yyyy/M/d", "yyyy.M.d", "yyyyMMdd",
    "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd HH:mm", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ssXXX",
    "yyyy/M/d H:mm:ss", "yyyy/M/d H:mm", "yyyyMMddHHmmss",
    // With a month name the day/month order is not ambiguous
    "d-MMM-yyyy", "d MMM yyyy", "MMM d, yyyy", "d-MMM-yy", "d-MMM-yyyy HH:mm:ss",
]

/** Pattern candidates (core plus packs), tried on the sample in the import screen popup */
export const DateFormatCandidates = (): string[] => [...new Set([...CORE_DATE_FORMATS, ...RegionDateFormats()])]

// ------------------------------------------------------------------ Base date

/**
 * Base date: the date and date-time of at in timeZone (the timezone of the column, or the time zone of this process if absent).
 * Imports use the time of the run, the preview uses the browser's now.
 */
export const DateFormatBaseOf = (timeZone?: string | null, at: Date = new Date()): DateFormatBase => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
        timeZone: timeZone ?? undefined, hourCycle: "h23",
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(at).map(p => [p.type, p.value]))
    const today = `${pad(Number(parts.year), 4)}-${parts.month}-${parts.day}`
    return { today, now: `${today} ${parts.hour}:${parts.minute}:${parts.second}` }
}
