// SECURITY (data sent to the AI): limits rows passed to the AI (30 rows x 40 columns, same as the import AI assist).
// Every sends: rows tool goes through here. The number of rows sent is returned as rows_sent, and the in-app chat shows it under
// "what was sent to the AI".

import { IsTruncatedCell } from "../../types/tables"

/** Maximum rows passed to the AI */
export const AI_ROWS_MAX = 30
/** Maximum columns passed to the AI (later columns are dropped and their names returned) */
export const AI_COLUMNS_MAX = 40
/** Maximum string length of a cell (beyond it, only the head plus the total length) */
export const AI_CELL_MAX_CHARS = 200

/**
 * Sentence added to the description of tools that read row values (get_rows, run_query). Over MCP kazamap does not ask before sending
 * (approval is up to the client), so the AI is asked to check with the user first (the in-app chat's AI gets the same sentence).
 */
export const AI_ROWS_SENT_NOTE = "This sends row values from the user's database to the AI provider;"
    + " unless the user asked for this data or already agreed to share it, ask them first."

/**
 * Converts one cell into the form passed to the AI.
 * - Long strings (including `__kazamap_truncated` cut by the API) become the first AI_CELL_MAX_CHARS characters plus `...(N chars)`
 * - geometry stays as the API's summary (type, points, srid). geojson in query results is dropped (coordinates are long; maps are for the screen)
 * - json and arrays are stringified and cut the same way
 */
export const LimitCell = (v: unknown): unknown => {
    if (v === null || v === undefined || typeof v === "number" || typeof v === "boolean") { return v ?? null }
    if (typeof v === "string") { return cut(v, v.length) }
    if (IsTruncatedCell(v)) { return cut(v.__kazamap_truncated, v.length) }
    if (typeof v === "object" && !Array.isArray(v)) {
        const o = v as Record<string, unknown>
        if (typeof o.type === "string" && typeof o.points === "number" && "srid" in o) {
            return { geometry: o.type, points: o.points, srid: o.srid }
        }
        if (typeof o.bytes === "number" && Object.keys(o).length === 1) { return { binary_bytes: o.bytes } }
    }
    const text = JSON.stringify(v)
    return cut(text, text.length)
}

const cut = (text: string, length: number) =>
    length <= AI_CELL_MAX_CHARS && text.length <= AI_CELL_MAX_CHARS ? text : `${text.slice(0, AI_CELL_MAX_CHARS)}…(${length} chars)`

export interface LimitedRows {
    columns: string[]
    rows: unknown[][]
    /** Columns dropped by the column limit (omitted if none) */
    omitted_columns?: string[]
}

/** Cuts column names and rows (arrays in column order) to AI_ROWS_MAX rows and AI_COLUMNS_MAX columns, converting cells with LimitCell */
export const LimitRows = (columns: string[], rows: unknown[][], maxRows = AI_ROWS_MAX): LimitedRows => {
    const keep = Math.min(columns.length, AI_COLUMNS_MAX)
    const limited: LimitedRows = {
        columns: columns.slice(0, keep),
        rows: rows.slice(0, Math.min(maxRows, AI_ROWS_MAX)).map(r => r.slice(0, keep).map(LimitCell)),
    }
    if (columns.length > keep) { limited.omitted_columns = columns.slice(keep) }
    return limited
}
