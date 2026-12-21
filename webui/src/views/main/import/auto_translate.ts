import { GroupImportSeries } from "kazamap-shared/ingest/series"
import { ASSIST_SAMPLE_ROWS, ASSIST_VALUE_MAX, TRANSLATE_COLUMNS_MAX, TRANSLATE_TABLES_MAX, type ImportTranslateRequestInput } from "kazamap-shared/types/import_assist"
import type { ColumnSetting } from "./plan"
import type { PrereadSnapshot } from "./preread"

// Automatic English translation for imports. When the AI setting auto_translate is on, after the preread only the Japanese names (original table names and column names)
// are translated in one batch (POST /imports/translate), and step 1 waits until the result arrives.
// Table names are used in naming (series name, file name). Column names are applied when building the Plan of a new table (not applied to existing tables, because they
// follow the target's column names, which may be Japanese). Translations are kept per preread file.

/** Translations of a preread file (original name -> English snake_case). done: the result arrived (also true on failure or when there is nothing to translate, so step 1 can be left) */
export interface ImportTranslation {
    file: File
    done: boolean
    tables: Map<string, string>
    columns: Map<string, string>
}

/** Names with characters other than ASCII letters, digits and symbols (Japanese, etc.). Same test as NON_ASCII in ai_assist.tsx */
export const HasNonAscii = (name: string) => /[^\x20-\x7e]/.test(name)

/** Name without the extension of a path or file name */
export const FileStem = (path: string) => (path.split(/[\\/]/).filter(Boolean).pop() ?? path).replace(/\.[^.]*$/, "")

const GEOMETRY_TYPE = /^GEOMETRY\b|^WKB_BLOB$/i

/**
 * What is sent: the original table names (file name and, for a zip, the series name; GroupImportSeries, same as SeriesMultiTables) and the Japanese column names
 * read by the preread (for overlaps, the first file wins; up to 5 sample values, same as /imports/assist)
 */
export const TranslateRequestOf = (snapshot: PrereadSnapshot, filename: string, p: { tables: boolean, columns: boolean, format: string, mergeSrid: boolean }): ImportTranslateRequestInput => {
    const inputs = snapshot.inputs.filter(i => i.kind === "data")
    const factsOf = (i: typeof inputs[number]) => i.status === "done" ? i.facts : null
    const zip = /\.zip$/i.test(filename)
    const groups = zip ? GroupImportSeries(inputs.map(i => (f => ({
        path: i.input, format: p.format, content: f && { shape: f.shape, columns: f.columns.map(c => c.name), srid: f.srid.srid },
        ...f?.encoding && !f.encoding.confident ? { doubtful: true } : {},
    }))(factsOf(i))), { mergeSrid: p.mergeSrid }).groups : []
    const tables = p.tables ? [...new Set([FileStem(filename), ...groups.flatMap(g => g.name === null ? [] : [g.name])])].filter(HasNonAscii).slice(0, TRANSLATE_TABLES_MAX) : []
    const columns = new Map<string, (string | null)[]>()
    if (p.columns) {
        for (const i of inputs) {
            const f = factsOf(i)
            f?.columns.forEach((c, j) => {
                if (columns.has(c.name) || !HasNonAscii(c.name) || GEOMETRY_TYPE.test(c.type)) { return }
                const values = f.sample.map(r => r[j] ?? null).filter((v): v is string => v !== null && v !== "").map(v => v.slice(0, ASSIST_VALUE_MAX))
                columns.set(c.name, [...new Set(values)].slice(0, ASSIST_SAMPLE_ROWS))
            })
        }
    }
    return { tables, columns: [...columns].slice(0, TRANSLATE_COLUMNS_MAX).map(([name, samples]) => ({ name: name.slice(0, 1024), samples })) }
}

/**
 * Translations to apply to columns (source column name -> translation): only for columns to import whose name is still the default naming
 * (names renamed by hand are not replaced). Translations that collide with other column names or the geometry column are not applied
 */
export const TranslatedColumns = (
    columns: Pick<ColumnSetting, "source" | "name" | "include">[], defaultName: (source: string) => string | undefined, translated: (source: string) => string | undefined,
    geometryColumn: string,
): Map<string, string> => {
    const out = new Map<string, string>()
    const used = new Set([geometryColumn, ...columns.filter(c => c.include).map(c => c.name)])
    for (const c of columns) {
        const name = c.include && c.name === defaultName(c.source) ? translated(c.source) : undefined
        if (!name || used.has(name)) { continue }
        used.add(name)
        out.set(c.source, name)
    }
    return out
}

/** Puts translations into column names (just before building the Plan; the original name stays as the display name) */
export const ApplyTranslatedColumns = <C extends ColumnSetting>(columns: C[], translated: Map<string, string>): C[] =>
    translated.size ? columns.map(c => (name => name === undefined ? c : { ...c, name })(translated.get(c.source))) : columns
