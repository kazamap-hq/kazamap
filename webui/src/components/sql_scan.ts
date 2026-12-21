// Simple lexical scan of SQL. Used by the main thread (cutting off deep parentheses) and by the completion worker (picking up CTEs).
// Skips strings ('...', E'...', $tag$...$tag$) and comments (-- and nested /* */), and only splits into identifiers (bare or "...") and symbols.
// Unfinished input (an unclosed string or comment) is treated as continuing to the end.

import type { SqlSource } from "./sql_completion.types"

export interface SqlToken {
    /** word: a bare identifier, keyword or number / quoted: a "..." identifier / punct: one symbol character. */
    kind: "word" | "quoted" | "punct"
    /** For quoted, the name with the quotes removed and "" restored to ". For word and punct, as written. */
    text: string
    /** Position in the input (UTF-16; end is exclusive). */
    start: number
    end: number
    /** For quoted: there is no closing " (unfinished; completion replaces from the "). */
    open?: boolean
}

const WORD_START = /[A-Za-z_\u0080-￿]/
const WORD_PART = /[A-Za-z0-9_$\u0080-￿]/
const DOLLAR_TAG = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/

export const SqlTokens = (text: string): SqlToken[] => {
    const tokens: SqlToken[] = []
    const n = text.length
    let i = 0
    while (i < n) {
        const c = text[i]
        const next = text[i + 1]
        if (/\s/.test(c)) { i++; continue }
        if (c === "-" && next === "-") {
            const nl = text.indexOf("\n", i)
            i = nl < 0 ? n : nl + 1
            continue
        }
        if (c === "/" && next === "*") {
            let depth = 1
            i += 2
            while (i < n && depth > 0) {
                if (text[i] === "/" && text[i + 1] === "*") { depth++; i += 2 }
                else if (text[i] === "*" && text[i + 1] === "/") { depth--; i += 2 }
                else { i++ }
            }
            continue
        }
        if (c === "'" || ((c === "E" || c === "e") && next === "'")) {
            const backslash = c !== "'"
            i += backslash ? 2 : 1
            while (i < n) {
                if (backslash && text[i] === "\\") { i += 2; continue }
                if (text[i] === "'") {
                    if (text[i + 1] === "'") { i += 2; continue }
                    i++
                    break
                }
                i++
            }
            continue
        }
        if (c === "$") {
            const tag = DOLLAR_TAG.exec(text.slice(i, i + 64))?.[0]
            if (tag) {
                const close = text.indexOf(tag, i + tag.length)
                i = close < 0 ? n : close + tag.length
                continue
            }
        }
        if (c === "\"") {
            let name = ""
            let j = i + 1
            let open = true
            while (j < n) {
                if (text[j] === "\"") {
                    if (text[j + 1] === "\"") { name += "\""; j += 2; continue }
                    j++
                    open = false
                    break
                }
                name += text[j]
                j++
            }
            tokens.push({ kind: "quoted", text: name, start: i, end: j, ...(open ? { open } : {}) })
            i = j
            continue
        }
        if (WORD_START.test(c) || /[0-9]/.test(c)) {
            let j = i + 1
            while (j < n && WORD_PART.test(text[j])) { j++ }
            tokens.push({ kind: "word", text: text.slice(i, j), start: i, end: j })
            i = j
            continue
        }
        tokens.push({ kind: "punct", text: c, start: i, end: i + 1 })
        i++
    }
    return tokens
}

/**
 * Maximum number of consecutive opening parentheses (only whitespace and comments between them). dt-sql-parser becomes exponentially slow with `((((...`
 * (measured: 9 inside a SELECT take 80ms, 10 take 230ms, 11 take 640ms; function parentheses, `1 + (` and nested WHERE parentheses take a few ms even at 11 levels).
 */
export const MaxParenRun = (tokens: SqlToken[]) => {
    let max = 0
    let run = 0
    for (const t of tokens) {
        run = t.kind === "punct" && t.text === "(" ? run + 1 : 0
        max = Math.max(max, run)
    }
    return max
}

/** Tokens of the statement (separated by ;) that contains offset (UTF-16). */
export const StatementTokensAt = (tokens: SqlToken[], offset: number): SqlToken[] => {
    let begin = 0
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].kind !== "punct" || tokens[i].text !== ";") { continue }
        if (tokens[i].end <= offset) { begin = i + 1 } else { return tokens.slice(begin, i) }
    }
    return tokens.slice(begin)
}

/** Name of an identifier (a bare one is folded to lower case, the same as PG). */
export const IdentName = (t: SqlToken) => t.kind === "quoted" ? t.text : t.text.toLowerCase()

const isWord = (t: SqlToken | undefined, word: string) => t?.kind === "word" && t.text.toLowerCase() === word
const isPunct = (t: SqlToken | undefined, p: string) => t?.kind === "punct" && t.text === p
const isIdent = (t: SqlToken | undefined): t is SqlToken => t?.kind === "word" || t?.kind === "quoted"

/** Token index of the matching closing parenthesis (tokens[open] is "("). The end if it is not closed. */
const closingParen = (tokens: SqlToken[], open: number) => {
    let depth = 0
    for (let i = open; i < tokens.length; i++) {
        if (isPunct(tokens[i], "(")) { depth++ }
        else if (isPunct(tokens[i], ")") && --depth === 0) { return i }
    }
    return tokens.length - 1
}

export interface SqlCteRange {
    /** Name of the CTE (a bare one is folded to lower case). */
    name: string
    /** Columns of `name(col, ...)`. null if not written. */
    columns: string[] | null
    /** Inside the body parentheses (UTF-16; bodyStart is just after "(", bodyEnd is the position of ")"). */
    bodyStart: number
    bodyEnd: number
    /** Range where the name is visible (UTF-16): inside the parentheses around the WITH (a WITH in a subquery), or the whole statement. */
    scopeStart: number
    scopeEnd: number
}

/** Inside the parentheses around tokens[at] (UTF-16). The whole token range if none surround it. */
const enclosingRange = (tokens: SqlToken[], at: number): [number, number] => {
    let depth = 0
    for (let i = at - 1; i >= 0; i--) {
        if (isPunct(tokens[i], ")")) { depth++ }
        else if (isPunct(tokens[i], "(") && depth-- === 0) {
            const close = closingParen(tokens, i)
            return [tokens[i].end, close > i && isPunct(tokens[close], ")") ? tokens[close].start : Infinity]
        }
    }
    return [0, Infinity]
}

/** Advances from tokens[i] until word appears (to the end if it does not). */
const skipTo = (tokens: SqlToken[], i: number, word: string) => {
    while (i < tokens.length && !isWord(tokens[i], word)) { i++ }
    return i
}

/**
 * Picks up `WITH [RECURSIVE] name [(cols, ...)] AS [[NOT] MATERIALIZED] (...) [SEARCH ...] [CYCLE ...][, ...]` in a statement (including a WITH inside a subquery).
 * WITH ORDINALITY, WITH TIME ZONE and the like do not match the form and are not picked up.
 * SEARCH is skipped up to `SET col` and CYCLE up to `USING col` (both contain , in their column lists, and the TO and DEFAULT values of CYCLE may be strings).
 */
export const FindCtes = (tokens: SqlToken[]): SqlCteRange[] => {
    const ctes: SqlCteRange[] = []
    for (let w = 0; w < tokens.length; w++) {
        if (!isWord(tokens[w], "with")) { continue }
        const [scopeStart, scopeEnd] = enclosingRange(tokens, w)
        let i = w + 1
        if (isWord(tokens[i], "recursive")) { i++ }
        for (;;) {
            const nameToken = tokens[i]
            if (!isIdent(nameToken)) { break }
            i++
            let columns: string[] | null = null
            if (isPunct(tokens[i], "(")) {
                const close = closingParen(tokens, i)
                columns = tokens.slice(i + 1, close).filter(isIdent).map(IdentName)
                i = close + 1
            }
            if (!isWord(tokens[i], "as")) { break }
            i++
            if (isWord(tokens[i], "not")) { i++ }
            if (isWord(tokens[i], "materialized")) { i++ }
            if (!isPunct(tokens[i], "(")) { break }
            const close = closingParen(tokens, i)
            ctes.push({ name: IdentName(nameToken), columns, bodyStart: tokens[i].end, bodyEnd: tokens[close].start, scopeStart, scopeEnd })
            i = close + 1
            if (isWord(tokens[i], "search")) { i = skipTo(tokens, i, "set") + 2 }
            if (isWord(tokens[i], "cycle")) { i = skipTo(tokens, i, "using") + 2 }
            if (!isPunct(tokens[i], ",")) { break }
            i++
        }
    }
    return ctes
}

/** First position at parenthesis depth 0 where tokens[i] matches pred (-1 if none). */
const topLevelIndex = (tokens: SqlToken[], pred: (i: number) => boolean, from = 0) => {
    let depth = 0
    for (let i = from; i < tokens.length; i++) {
        if (isPunct(tokens[i], "(") || isPunct(tokens[i], "[")) { depth++ }
        else if (isPunct(tokens[i], ")") || isPunct(tokens[i], "]")) { depth-- }
        else if (depth === 0 && pred(i)) { return i }
    }
    return -1
}

/**
 * Name PG gives to a SELECT column expression (the same idea as FigureColname): a column reference takes its last name; a function call takes the function name;
 * `x::type`, `CAST(x AS type)` and `(x)` take the name of x; CASE is case; ARRAY[...] / ARRAY(...) is array. Other expressions (?column?) give null.
 */
export const DerivedColumnName = (text: string): string | null => {
    const derive = (ts: SqlToken[]): string | null => {
        // Remove the parentheses around the whole expression
        while (ts.length >= 2 && isPunct(ts[0], "(") && closingParen(ts, 0) === ts.length - 1) { ts = ts.slice(1, -1) }
        if (!ts.length) { return null }
        const cast = topLevelIndex(ts, i => isPunct(ts[i], ":") && isPunct(ts[i + 1], ":") && ts[i + 1].start === ts[i].end)
        if (cast > 0) { return derive(ts.slice(0, cast)) }
        const head = ts[0]
        if (isWord(head, "cast") && isPunct(ts[1], "(")) {
            const close = closingParen(ts, 1)
            const as = topLevelIndex(ts.slice(0, close), i => isWord(ts[i], "as"), 2)
            return as > 2 ? derive(ts.slice(2, as)) : null
        }
        if (isWord(head, "case")) { return "case" }
        if (isWord(head, "array") && (isPunct(ts[1], "[") || isPunct(ts[1], "("))) { return "array" }
        // A list of names (a.b.c). With nothing after it, a column reference; if the whole is `name(...)`, a function call
        const names: string[] = []
        let i = 0
        while (isIdent(ts[i]) && !(ts[i].kind === "word" && /^[0-9]/.test(ts[i].text))) {
            names.push(IdentName(ts[i]))
            i++
            if (!isPunct(ts[i], ".")) { break }
            i++
        }
        if (!names.length) { return null }
        if (i === ts.length) { return names.at(-1)! }
        return isPunct(ts[i], "(") && closingParen(ts, i) === ts.length - 1 ? names.at(-1)! : null
    }
    return derive(SqlTokens(text))
}

/** Turns a string of the form `a."B".c` into a list of names (bare ones are folded to lower case). null if anything other than identifiers and . is mixed in. */
export const SplitIdentPath = (text: string): string[] | null => {
    const tokens = SqlTokens(text)
    const names: string[] = []
    for (let i = 0; i < tokens.length; i++) {
        if (i % 2 === 0) {
            if (!isIdent(tokens[i])) { return null }
            names.push(IdentName(tokens[i]))
        } else if (!isPunct(tokens[i], ".")) {
            return null
        }
    }
    return names.length ? names : null
}

/** Whether the x of `x.` (the x of `x.*`) matches a table or subquery in FROM (only the alias if there is one; otherwise from the end of the name). */
export const SourceMatchesQualifier = (source: SqlSource, qualifier: string[]) => source.alias !== null
    ? qualifier.length === 1 && source.alias === qualifier[0]
    : source.path !== null && qualifier.every((q, i) => source.path!.at(i - qualifier.length) === q)
