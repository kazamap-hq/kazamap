// First routing of an import: decides the "series" from the file names in a zip, and puts files of the same series whose contents (format, geometry type, columns)
// also match into one table. Every other file is one table by itself.
// The folding of the file list and the first routing of the table list use the same function (GroupImportSeries). The definition file of grouping rules (ImportSeriesRulesSchema) is accepted too.
// Pure functions (independent of Node, the DOM and the region pack registry). The table name is only tidied at the separators; the caller makes it snake_case (SnakeTableName in table_name.ts).

import _ from "ansuko"
import { z } from "zod"

/** Maximum length of a rule pattern (glob or regular expression). Longer ones are rejected, as with the regular expressions of packs */
export const SERIES_PATTERN_MAX = 256
/** Maximum length of the series name of a rule */
export const SERIES_NAME_MAX = 128

const PatternSchema = z.string().min(1).max(SERIES_PATTERN_MAX)

/** Whether it parses as a regular expression (the schema rejects those that do not) */
const compiles = (pattern: string) => { try { new RegExp(pattern); return true } catch { return false } }

/**
 * A repeat inside a repeat (`(a+)+`, `(\\d*)*`, `(x+){2,}` and the like). Rules of a saved scenario do not go through human review and are applied to file names
 * in other people's browsers, so the typical shapes of exponential backtracking (ReDoS) are rejected. Overlapping alternatives (`(a|a)+`) and the like
 * are not examined, so this is not complete. `?` does not count as a repeat.
 * SECURITY (ReDoS): when changing this, keep rejecting nested repeats in patterns that come from saved scenarios.
 */
export const HasNestedQuantifier = (pattern: string): boolean => {
    // `{n,}` and `{n,m}` (with m of 2 or more) are repeats too. `{n}` and `{0,1}` are not counted
    const repeatAt = (i: number) => {
        if (pattern[i] === "*" || pattern[i] === "+") { return true }
        const m = pattern[i] === "{" ? /^\{\d*,(\d*)\}/.exec(pattern.slice(i)) : null
        return !!m && (m[1] === "" || Number(m[1]) >= 2)
    }
    const stack: boolean[] = [false]
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i]
        if (c === "\\") { i++; continue }
        if (c === "[") {
            for (i++; i < pattern.length && pattern[i] !== "]"; i++) { if (pattern[i] === "\\") { i++ } }
            continue
        }
        if (c === "(") { stack.push(false); continue }
        if (c === ")") {
            const inner = stack.length > 1 ? stack.pop()! : false
            const repeated = repeatAt(i + 1)
            if (inner && repeated) { return true }
            if (inner || repeated) { stack[stack.length - 1] = true }
            continue
        }
        if (repeatAt(i)) { stack[stack.length - 1] = true }
    }
    return false
}

const SeriesGroupRuleSchema = z.union([
    z.object({
        /** glob (path inside the zip). Without "/" it is applied to the file name (matches at any depth) */
        match: PatternSchema,
        /** Series name (the default table name in the table list). null means do not group (1 file = 1 table) */
        series: z.string().min(1).max(SERIES_NAME_MAX).nullable(),
    }).strict(),
    z.object({
        /** Regular expression (applied to the file name; must match the whole name). Captures can be used as {1} and {2} in series */
        match_re: PatternSchema.refine(compiles, { message: "invalid regular expression" })
            .refine(p => !HasNestedQuantifier(p), { message: "nested quantifier (a repetition inside a repetition) is not allowed" }),
        series: z.string().min(1).max(SERIES_NAME_MAX).nullable(),
    }).strict(),
])

/**
 * Definition file of grouping rules. It decides only which files are in the same series, the default table name, the default folding of the file list, and what is excluded at first
 * (how to read and the columns are the job of the scenario). The same shape (groups) can be embedded in a scenario or an import pack.
 */
export const ImportSeriesRulesSchema = z.object({
    version: z.literal(1),
    /** Default folding of the file list */
    fold: z.enum(["series", "folder"]).optional(),
    /** Files unchecked at first in the file list (globs of paths inside the zip) */
    exclude: z.array(PatternSchema).max(100).optional(),
    /** Applied from the top; the first match is used. If none matches, the automatic decision is used */
    groups: z.array(SeriesGroupRuleSchema).max(200).optional(),
}).strict()
export type ImportSeriesRules = z.infer<typeof ImportSeriesRulesSchema>
export type ImportSeriesFold = NonNullable<ImportSeriesRules["fold"]>

/** One file to route (the path inside the zip, and the contents learned by the preread; null if unknown) */
export interface SeriesFile {
    path: string
    /** Format (ImportTableFormat). Different formats cannot go in the same table */
    format: string
    /** Contents learned by the preread. null means unknown (could not be read or not read yet): the file goes into the largest group of the same-name series */
    content: {
        shape: string | null
        /** Column names (order does not matter) */
        columns: string[]
        srid: number | null
    } | null
    /**
     * How to read is not decided (for instance, the encoding is not decided): the column names may be garbled, so the contents are not used to split the files.
     * Like a file with unknown contents, it goes into the largest group of the same-name series.
     */
    doubtful?: boolean
}

export interface SeriesOptions {
    rules?: ImportSeriesRules | null
    /** Group even if the coordinate systems differ (when conversion to 4326 is on) */
    mergeSrid?: boolean
}

/** One routed table */
export interface SeriesGroup {
    /** Key of the name series (the unit when the file list is folded by series; groups split by contents share the same key) */
    series: string
    /** Default table name (only tidied at the separators; the caller makes it snake_case). null when the name is digits only and nothing remains (the caller default: the name of the zip) */
    name: string | null
    /** Inputs in order (the order of the call) */
    files: string[]
    /** Index of the rule that matched (which of groups). null for the automatic decision */
    rule: number | null
    /** The contents (geometry type, columns, coordinate system) match. Groups made by a rule may not match (shown with a yellow marker in the table list) */
    uniform: boolean
}

export interface SeriesResult {
    groups: SeriesGroup[]
    /** Files unchecked at first in the file list (exclude of the rule) */
    excluded: string[]
    /** Default folding of the file list */
    fold: ImportSeriesFold
}

/**
 * glob to regular expression. A double star matches any number of characters across "/" (a double star followed by "/" means zero or more directories),
 * a single star matches any number of characters except "/", and `?` matches one character except "/". A pattern without "/" is applied to the file name (like .gitignore). Case is ignored (a .SHP in a zip made on Windows).
 */
const globOf = (pattern: string): { re: RegExp, basename: boolean } => {
    const p = pattern.replace(/\\/g, "/").replace(/^\/+/, "")
    let src = ""
    for (let i = 0; i < p.length; i++) {
        const c = p[i]
        if (c === "*" && p[i + 1] === "*") {
            const slash = p[i + 2] === "/"
            src += slash ? "(?:.*/)?" : ".*"
            i += slash ? 2 : 1
        } else if (c === "*") {
            src += "[^/]*"
        } else if (c === "?") {
            src += "[^/]"
        } else {
            src += _.escapeRegExp(c)
        }
    }
    return { re: new RegExp(`^${src}$`, "is"), basename: !p.includes("/") }
}

const basenameOf = (path: string) => path.split("/").filter(Boolean).pop() ?? path
const stemOf = (path: string) => basenameOf(path).replace(/\.[^.]+$/, "")
const dirnameOf = (path: string) => path.split("/").slice(0, -1).join("/")

/** The glob matches path */
export const MatchSeriesGlob = (pattern: string, path: string) => {
    const { re, basename } = globOf(pattern)
    return re.test(basename ? basenameOf(path) : path)
}

/** Splits a name into runs of digits and the rest ("P05-22_13" gives ["P", "05", "-", "22", "_", "13"]) */
const tokensOf = (stem: string) => stem.match(/\d+|\D+/g) ?? []
const isDigits = (t: string) => /^\d/.test(t)

/** Key of a name series: the format and the file name with digit runs masked (case-insensitive; directories are ignored) */
const nameKeyOf = (file: SeriesFile) => `${file.format}\u0000${tokensOf(stemOf(file.path).normalize("NFKC").toLowerCase()).map(t => isDigits(t) ? "#" : t).join("")}`

/** Tidies separators (consecutive separators become one, separators at both ends are removed). null if nothing remains */
const tidyName = (name: string) => {
    const s = name.replace(/[\s._-]{2,}/g, m => m[0]).replace(/^[\s._-]+|[\s._-]+$/g, "")
    return s || null
}

/**
 * Table name for files of a same-name series: removes only the digit runs that vary between the files (digits that do not vary, such as the year of an edition, stay).
 * Same names that differ only by directory keep the file name. With a single file, the file name is kept.
 */
const autoNameOf = (paths: string[]) => {
    const tokens = paths.map(p => tokensOf(stemOf(p).normalize("NFKC")))
    const first = tokens[0]
    if (tokens.some(t => t.length !== first.length)) { return tidyName(stemOf(paths[0])) }
    const kept = first.filter((t, i) => !isDigits(t) || tokens.every(other => other[i] === t))
    return tidyName(kept.join(""))
}

/** Key of the contents (format, geometry type, set of column names, coordinate system). null if unknown */
const contentKeyOf = (file: SeriesFile, mergeSrid: boolean) => file.content
    ? JSON.stringify([file.format, file.content.shape, [...file.content.columns].sort(), mergeSrid ? null : file.content.srid])
    : null

/** Fills {1} and {2} (captures of match_re) in the series name of a rule */
const fillSeries = (series: string, captures: string[]) => series.replace(/\{(\d+)\}/g, (_m, n: string) => captures[Number(n) - 1] ?? "")

type RuleHit = { index: number, series: string | null }

const ruleHitOf = (rules: NonNullable<ImportSeriesRules["groups"]>, compiled: ((path: string) => string[] | null)[], path: string): RuleHit | null => {
    for (let i = 0; i < rules.length; i++) {
        const captures = compiled[i](path)
        if (captures) {
            const series = rules[i].series
            return { index: i, series: series === null ? null : fillSeries(series, captures) }
        }
    }
    return null
}

const compileRule = (rule: NonNullable<ImportSeriesRules["groups"]>[number]): (path: string) => string[] | null => {
    if ("match" in rule) {
        return path => MatchSeriesGlob(rule.match, path) ? [] : null
    }
    const re = new RegExp(`^(?:${rule.match_re})$`, "s")
    return path => {
        const m = re.exec(basenameOf(path))
        return m ? m.slice(1).map(c => c ?? "") : null
    }
}

/** Index of the grouping rule that matches the path (which of groups; same as SeriesGroup.rule of GroupImportSeries; null if none). Used for the rule of the whole scenario */
export const SeriesRuleOf = (rules: ImportSeriesRules | null | undefined, path: string): number | null => {
    const groups = rules?.groups ?? []
    return ruleHitOf(groups, groups.map(compileRule), path)?.index ?? null
}

/**
 * First routing:
 * - A file matching a rule (rules.groups) is grouped by the series name of that rule (even if the contents do not match; different formats are split; series: null means do not group).
 * - Others are grouped by name series (same names differing only by directory, or names differing only by digit runs; a difference in non-digits makes them different) when the contents match too
 *   (a difference in coordinate system is ignored with mergeSrid). Files with unknown contents and files whose way of reading is undecided (doubtful) go into the largest group of the same-name series
 *   (same format), staying inside the series card. If the series has no group with known contents, they make one group by themselves.
 * - If default table names collide, _2, _3 are added. Groups are in the order of their first file.
 */
export const GroupImportSeries = (files: SeriesFile[], options: SeriesOptions = {}): SeriesResult => {
    const rules = options.rules ?? null
    const ruleGroups = rules?.groups ?? []
    const compiled = ruleGroups.map(compileRule)
    const excluded = (rules?.exclude?.length ? files.filter(f => rules.exclude!.some(g => MatchSeriesGlob(g, f.path))) : []).map(f => f.path)

    type Draft = { series: string, name: string | null, files: SeriesFile[], rule: number | null }
    const drafts: Draft[] = []
    const byKey = new Map<string, Draft>()
    const add = (key: string, make: () => Omit<Draft, "files">, file: SeriesFile) => {
        let d = byKey.get(key)
        if (!d) { d = { ...make(), files: [] }; byKey.set(key, d); drafts.push(d) }
        d.files.push(file)
    }
    const mergeSrid = !!options.mergeSrid
    /** Files that are not split by contents (unknown contents, undecided way of reading). They are put in after the files with known contents are routed */
    const deferred: SeriesFile[] = []
    for (const file of files) {
        const hit = ruleHitOf(ruleGroups, compiled, file.path)
        if (hit && hit.series !== null) {
            const series = hit.series
            add(`rule\u0000${file.format}\u0000${series}`, () => ({ series: `rule\u0000${series}`, name: tidyName(series), rule: hit.index }), file)
            continue
        }
        if (hit) {
            add(`single\u0000${file.path}`, () => ({ series: `single\u0000${file.path}`, name: tidyName(stemOf(file.path)), rule: hit.index }), file)
            continue
        }
        const content = contentKeyOf(file, mergeSrid)
        if (content === null || file.doubtful) { deferred.push(file); continue }
        const series = nameKeyOf(file)
        add(`auto\u0000${series}\u0000${content}`, () => ({ series, name: null, rule: null }), file)
    }
    for (const file of deferred) {
        const series = nameKeyOf(file)
        // The largest group of the same-name series (the earlier one on a tie). If none, a group of only the files not split by contents
        const largest = _.maxBy(drafts.filter(d => d.rule === null && d.series === series && byKey.get(`pending\u0000${series}`) !== d), d => d.files.length)
        if (largest) { largest.files.push(file); continue }
        add(`pending\u0000${series}`, () => ({ series, name: null, rule: null }), file)
    }
    // Restores the order of files and groups added later to the order of the call
    const order = new Map(files.map((f, i) => [f, i]))
    drafts.forEach(d => d.files.sort((a, b) => order.get(a)! - order.get(b)!))
    drafts.sort((a, b) => order.get(a.files[0])! - order.get(b.files[0])!)

    const used = new Set<string>()
    const unique = (name: string | null) => {
        if (name === null) { return null }
        let n = name
        for (let k = 2; used.has(n.toLowerCase()); k++) { n = `${name}_${k}` }
        used.add(n.toLowerCase())
        return n
    }
    const groups = drafts.map((d): SeriesGroup => {
        const paths = d.files.map(f => f.path)
        const keys = new Set(d.files.map(f => contentKeyOf(f, mergeSrid)))
        return {
            series: d.series,
            name: unique(d.rule === null ? autoNameOf(paths) : d.name),
            files: paths,
            rule: d.rule,
            uniform: paths.length === 1 || (!keys.has(null) && keys.size === 1),
        }
    })
    return { groups, excluded, fold: rules?.fold ?? "series" }
}

/** One folded item of the file list (a folder or a series). label is the folder path ("" for the top level) or the table name of the first group of the series */
export interface SeriesFold {
    key: string
    label: string | null
    files: string[]
}

/**
 * Folding of the file list: folder folds by directory, series folds by name series (series of GroupImportSeries; groups split by contents are folded into one too).
 * paths is the order shown in the file list (folded items are in the order of their first file; files inside follow this order).
 */
export const ImportSeriesFolds = (paths: string[], result: SeriesResult, mode: ImportSeriesFold): SeriesFold[] => {
    const groupOf = new Map(result.groups.flatMap(g => g.files.map(p => [p, g] as const)))
    const folds = new Map<string, SeriesFold>()
    for (const path of paths) {
        const g = groupOf.get(path)
        const key = mode === "folder" ? dirnameOf(path) : g?.series ?? `single\u0000${path}`
        let f = folds.get(key)
        if (!f) { f = { key, label: mode === "folder" ? key : g?.name ?? null, files: [] }; folds.set(key, f) }
        f.files.push(path)
    }
    return [...folds.values()]
}
