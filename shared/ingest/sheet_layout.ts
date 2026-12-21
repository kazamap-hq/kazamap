// Rule-based reading of tables laid out for human readers (so-called "kami Excel", spreadsheets with decorated layouts).
// The server read.ts and the web UI preview use the same rules. Must not depend on Node APIs.
//
// - Multi-row headers (header_rows > 1): the header rows are read from the top, the cells of merged ranges (the value is only in the upper-left cell) are filled to the right,
//   and each column is joined from the top with "_" (under a "Population" header, the sub-headers Total, Male, Female give Population_Total, Population_Male, Population_Female).
// - Excluded rows (exclude_rows): total rows (the first non-empty cell is a word such as total or subtotal) and note rows (one non-empty cell starting with a note marker or "Source").
// - With this way of reading (build headers, exclude rows), everything is read as strings and empty rows are excluded too. The type is decided by type of columns in the Plan
//   (null means text; the web UI guesses the type and normalization from the values as the default: GuessValueNormalize in normalize.ts).
// The rest (headers at varying positions, several tables, ...) is left to the AI.

import { RegionWordsOf } from "../plugin/registry"
import { IMPORT_EXCLUDE_ROWS, type ImportExcludeRow } from "../types/import"

/** Escapes characters of regular expressions */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Words of the first cell of a total row (English). Words of region packs (the Japanese words for total, subtotal, grand total, ...) are added */
const CORE_TOTAL_WORDS = ["total", "grandtotal", "subtotal", "sum"]
/** Starts of note rows (English "*", "Note:", "Source:"). Markers of region packs (the Japanese note, remark and source markers, ...) are added */
const CORE_NOTE_PATTERNS = ["\\*", "(?:Notes?|NOTES?|Sources?|SOURCES?)\\s*:"]

const totalAlternation = () => [...RegionWordsOf().totalRow, ...CORE_TOTAL_WORDS].map(escapeRe).join("|")
/** First cell of a total row (compared with whitespace removed; written to mean the same in RE2 and JS) */
const totalReSrc = () => `(?i)(${totalAlternation()})`
const totalRe = () => new RegExp(`^(${totalAlternation()})$`, "i")
/** Cell of a note row */
const noteReSrc = () => `^\\s*(${[...CORE_NOTE_PATTERNS, ...RegionWordsOf().noteRowPatterns].join("|")})`

const filled = (v: string | null | undefined): v is string => v !== null && v !== undefined && v.trim() !== ""

/** Whether it is a total row (the first non-empty cell) */
export const IsTotalRow = (cells: (string | null)[]) => {
    const first = cells.find(filled)
    return first !== undefined && totalRe().test(first.replace(/[\s　]/g, ""))
}

/** Whether it is a note row (one non-empty cell, starting with a note marker) */
export const IsNoteRow = (cells: (string | null)[]) => {
    const values = cells.filter(filled)
    return values.length === 1 && new RegExp(noteReSrc()).test(values[0])
}

/** Text of a header cell (newlines and runs of whitespace become one space) */
const cleanHeader = (v: string | null | undefined) => filled(v) ? v.replace(/[\u0000-\u001f\u007f\s　]+/g, " ").trim() : ""

/**
 * Header rows (from the top; cells are strings or null) to column names. Cells of merged ranges are filled to the right, except in the last row,
 * when the cell is empty, has a value on its left, and has a value in that column of the bottom row (a child header below).
 * Each column joins its non-empty values from the top with "_" (the same value in a row counts once). A column with an empty name becomes column_<n>, and collisions get _2, _3, ...
 */
export const CombineHeaderRows = (rows: (string | null)[][], width: number): string[] => {
    const used = new Set<string>()
    return HeaderRowParts(rows, width).map((parts, j) => {
        const base = parts.join("_") || `column_${j + 1}`
        let name = base
        for (let k = 2; used.has(name); k++) { name = `${base}_${k}` }
        used.add(name)
        return name
    })
}

/** Header rows to parts per column (from the top; the form before CombineHeaderRows joins them; also used for the stacked headers of the screen preview) */
export const HeaderRowParts = (rows: (string | null)[][], width: number): string[][] => {
    const grid = rows.map(r => Array.from({ length: width }, (_v, j) => cleanHeader(r[j])))
    const last = grid.length - 1
    for (let i = 0; i < last; i++) {
        for (let j = 1; j < width; j++) {
            if (!grid[i][j] && grid[i][j - 1] && grid[last][j]) { grid[i][j] = grid[i][j - 1] }
        }
    }
    return Array.from({ length: width }, (_v, j) => {
        const parts: string[] = []
        for (const row of grid) {
            if (row[j] && parts[parts.length - 1] !== row[j]) { parts.push(row[j]) }
        }
        return parts
    })
}

/** Whether to use this way of reading (read everything as strings, build the headers, exclude rows) */
export const UsesSheetLayout = (headerRows: number | undefined, excludeRows: readonly ImportExcludeRow[] | undefined) =>
    (headerRows ?? 0) > 1 || (excludeRows?.length ?? 0) > 0

/** DuckDB string literal (words and note markers are those of region packs) */
const sqlLit = (s: string) => `'${s.replaceAll("'", "''")}'`

/** DuckDB identifier */
const ident = (s: string) => `"${s.replaceAll("\"", "\"\"")}"`

/**
 * SQL of the read that builds the headers (a subquery to put in a FROM clause).
 * reader is a table function that reads with header = false and all_varchar = true (it includes the header rows), positional holds its column names (in DESCRIBE order),
 * names is the result of CombineHeaderRows (the same count as positional), and headerRows is the number of header rows (0 and 1 are allowed).
 * Header rows are skipped with OFFSET (DuckDB keeps preserve_insertion_order by default, so the read order is kept).
 */
export const SheetLayoutRelationSql = (reader: string, positional: string[], names: string[], headerRows: number, excludeRows: readonly ImportExcludeRow[]): string => {
    const cols = positional.map(ident)
    const nonEmpty = cols.map(c => `nullif(trim(${c}), '')`)
    const conditions = [
        // Empty rows
        `coalesce(${nonEmpty.join(", ")}) IS NOT NULL`,
    ]
    if (excludeRows.includes("total")) {
        conditions.push(`NOT coalesce(regexp_full_match(regexp_replace(coalesce(${nonEmpty.join(", ")}), '[\\s　]', '', 'g'), ${sqlLit(totalReSrc())}), false)`)
    }
    if (excludeRows.includes("note")) {
        const count = nonEmpty.map(e => `(${e} IS NOT NULL)::INTEGER`).join(" + ")
        conditions.push(`NOT (${count} = 1 AND coalesce(regexp_matches(coalesce(${nonEmpty.join(", ")}), ${sqlLit(noteReSrc())}), false))`)
    }
    const select = cols.map((c, i) => `${c} AS ${ident(names[i])}`).join(", ")
    return `(SELECT ${select} FROM (SELECT * FROM ${reader} OFFSET ${Math.max(0, Math.trunc(headerRows))}) WHERE ${conditions.join(" AND ")})`
}

// ------------------------------------------------------------------ Guessing (the xlsx preview of the web UI)

export interface SheetLayoutGuess {
    /** First header row (1-based) */
    headerRow: number
    headerRows: number
    /** Last column (A1-style column name) */
    lastColumn: string
    /** Last data row (1-based). null if it does not end within the rows read (the caller counts) */
    dataEndRow: number | null
    excludeRows: ImportExcludeRow[]
}

/** Column index (0-based) to A1-style column name */
export const ColumnLetter = (i: number): string => {
    let s = ""
    for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) { s = String.fromCharCode(65 + (n - 1) % 26) + s }
    return s
}

/** Whether the value looks numeric (full-width digits, symbols and spaces are folded with NFKC. The minus words of the language pack are read too) */
const looksNumeric = (v: string) => {
    const minus = RegionWordsOf().minusSigns.map(m => m.replace(/[\]\\^-]/g, "\\$&")).join("")
    // NFKC also turns circled digits and superscripts into digits, so before folding, check that the value is only digits, separators, signs and whitespace (half-width and full-width)
    // (so that the second header row made only of circled digits is not mistaken for the start of the data)
    if (!new RegExp(`^[0-9０-９,，.．+＋\\-−－${minus}\\s\u3000]+$`, "u").test(v)) { return false }
    return new RegExp(`^[-+−${minus}]?[0-9,.]+$`).test(v.normalize("NFKC").replace(/\s/g, ""))
}

/** Maximum number of header rows */
const MAX_HEADER_ROWS = 5

/**
 * Guesses the header position, the number of rows, the data range and the excluded rows from the first rows of a sheet (strings or null, from column A).
 * 1. First header row: the first row with at least two non-empty cells and at least half of the maximum of all rows (skips title rows and empty rows).
 * 2. Header continuation: rows with no numeric-looking value and an empty cell within the range of the topmost header (the Total / Male / Female under "Population").
 * 3. End of data: before a note row or an empty row. But if the next non-empty row after an empty row looks like data (at least half as many non-empty cells as the header, and not a note row),
 *    continue (empty rows are removed when reading). If the next one is a title row (one cell), it is taken as another table and the data stops.
 * 4. Excluded rows: total if there is a total row in the data, note if there is a note row in the data.
 * null if the header is the first row, one row, and nothing is excluded (the default reading works).
 */
export const GuessSheetLayout = (rows: (string | null)[][]): SheetLayoutGuess | null => {
    const counts = rows.map(r => r.filter(filled).length)
    const max = Math.max(0, ...counts)
    if (max < 2) { return null }
    const h = counts.findIndex(n => n >= 2 && n >= Math.ceil(max / 2))
    if (h < 0) { return null }
    const lastCol = rows[h].reduce((acc, v, j) => filled(v) ? j : acc, 0)
    const width = Math.max(lastCol, ...rows.slice(h).map(r => r.reduce((acc, v, j) => filled(v) ? j : acc, 0))) + 1
    const headerCount = rows[h].slice(0, width).filter(filled).length
    let headerRows = 1
    while (headerRows < MAX_HEADER_ROWS && h + headerRows < rows.length) {
        const r = rows[h + headerRows]
        const values = r.slice(0, width).filter(filled)
        if (values.length === 0 || values.some(looksNumeric)) { break }
        if (values.length >= width) { break }
        headerRows++
    }
    // End of data
    let end = h + headerRows
    const exclude = new Set<ImportExcludeRow>()
    let stopped = false
    for (let i = h + headerRows; i < rows.length; i++) {
        const r = rows[i].slice(0, width)
        if (counts[i] === 0) {
            const next = rows.findIndex((_x, k) => k > i && counts[k] > 0)
            const nextCells = next < 0 ? [] : rows[next].slice(0, width)
            if (next < 0 || IsNoteRow(nextCells) || nextCells.filter(filled).length < Math.ceil(headerCount / 2)) { stopped = true; break }
            continue
        }
        if (IsNoteRow(r)) {
            // If there is still data after a note row, make it an excluded row
            const more = rows.slice(i + 1).some(x => x.slice(0, width).filter(filled).length >= 2)
            if (!more) { stopped = true; break }
            exclude.add("note")
        }
        if (IsTotalRow(r)) { exclude.add("total") }
        end = i + 1
    }
    if (h === 0 && headerRows === 1 && exclude.size === 0) { return null }
    return {
        headerRow: h + 1,
        headerRows,
        lastColumn: ColumnLetter(width - 1),
        dataEndRow: stopped ? Math.max(end, h + headerRows + 1) : null,
        excludeRows: IMPORT_EXCLUDE_ROWS.filter(e => exclude.has(e)),
    }
}
