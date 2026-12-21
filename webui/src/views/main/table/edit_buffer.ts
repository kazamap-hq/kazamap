import _ from "ansuko"
import type { CellEditKind, RowChanges, RowConflict, TableDetail } from "kazamap-shared/types/tables"

// Pending buffer of direct editing in the grid, and conversion of cell values.
// TableView owns the buffer (to check unsaved changes when leaving; the grid is not unmounted when tabs are switched)

/** Changes to an existing row. old is the value at the first edit (used to compare for conflicts) */
export interface PendingUpdate {
    set: Record<string, unknown>
    old: Record<string, unknown>
}

/** An added row. id is an identifier used only on the client */
export interface PendingInsert {
    id: string
    values: Record<string, unknown>
    /** For a leftover split in the shape editing screen: the key and column of the row it was split from (so it can be edited together with that row after reopening). Not sent */
    splitFrom?: { key: string, column: string }
}

export interface EditBuffer {
    /** Row key (keys of GET rows) -> changes */
    updates: Record<string, PendingUpdate>
    /** Keys of rows to delete (decided by the key alone) */
    deletes: string[]
    inserts: PendingInsert[]
    /** Rows that conflicted in the last save (key -> { column: value } of the current row; null = gone or not visible) */
    conflicts: Record<string, Record<string, unknown> | null>
}

const WRITABLE_TABLE_TYPES = ["table", "partitioned"]

/**
 * Whether the table is structurally writable (same check for direct editing in the grid and shape editing on the map; the api returns not_writable otherwise).
 * A table / partitioned table with a PK (is_writable). The _live view of an append table INSERTs a version into the base and REFRESHes _live, so it depends on whether REFRESH is allowed
 */
export const IsEditableTable = (detail: TableDetail): boolean => detail.append_edit
    ? detail.refresh?.allowed === true
    : detail.is_writable && WRITABLE_TABLE_TYPES.includes(detail.table_type) && !!detail.privileges

export const EMPTY_BUFFER: EditBuffer = { updates: {}, deletes: [], inserts: [], conflicts: {} }

export const pendingCount = (b: EditBuffer) =>
    Object.values(b.updates).reduce((n, u) => n + Object.keys(u.set).length, 0) + b.deletes.length + b.inserts.length

/** Rewrites a cell of an existing row. If it goes back to the loaded value, the change to that column is cancelled */
export const setCell = (b: EditBuffer, key: string, column: string, value: unknown, original: unknown): EditBuffer => {
    const current = b.updates[key] ?? { set: {}, old: {} }
    const old = column in current.old ? current.old[column] : original
    const same = _.isEqual(value, old)
    const next: PendingUpdate = {
        set: same ? _.omit(current.set, [column]) : { ...current.set, [column]: value },
        old: same ? _.omit(current.old, [column]) : { ...current.old, [column]: old },
    }
    const updates = _.isEmpty(next.set) ? _.omit(b.updates, [key]) : { ...b.updates, [key]: next }
    return { ...b, updates }
}

/** Rewrites a cell of an added row. undefined omits the column (the default applies) */
export const setInsertCell = (b: EditBuffer, id: string, column: string, value: unknown): EditBuffer => ({
    ...b,
    inserts: b.inserts.map(i => i.id !== id ? i
        : { ...i, values: value === undefined ? _.omit(i.values, [column]) : { ...i.values, [column]: value } }),
})

/** Toggles the deletion mark. Unsaved changes of a row to delete are dropped (it is deleted by the key alone, so they are not needed) */
export const toggleDelete = (b: EditBuffer, key: string): EditBuffer =>
    b.deletes.includes(key)
        ? { ...b, deletes: b.deletes.filter(k => k !== key) }
        : { ...b, deletes: [...b.deletes, key], updates: _.omit(b.updates, [key]) }

let insertSeq = 0
/** id of an added row (shared by Add row in the grid and features drawn on the map; it is also the id of the map feature) */
export const newInsertId = () => `new-${++insertSeq}`
export const addInsert = (b: EditBuffer): EditBuffer => ({ ...b, inserts: [{ id: newInsertId(), values: {} }, ...b.inserts] })
export const removeInsert = (b: EditBuffer, id: string): EditBuffer => ({ ...b, inserts: b.inserts.filter(i => i.id !== id) })

// ---- Shape editing on the map ----

/**
 * Rewrites the geometry of an existing row. geometry is GeoJSON (4326); hash is md5(ST_AsEWKB) at load time (goes into old).
 * If geometry is undefined, the change to that column is cancelled (untouched shapes and ones put back are not sent)
 */
export const setGeom = (b: EditBuffer, key: string, column: string, geometry: unknown, hash: string | null): EditBuffer => {
    const current = b.updates[key] ?? { set: {}, old: {} }
    const next: PendingUpdate = geometry === undefined
        ? { set: _.omit(current.set, [column]), old: _.omit(current.old, [column]) }
        : { set: { ...current.set, [column]: geometry }, old: { ...current.old, [column]: column in current.old ? current.old[column] : hash } }
    const updates = _.isEmpty(next.set) ? _.omit(b.updates, [key]) : { ...b.updates, [key]: next }
    return { ...b, updates }
}

/** Makes a feature drawn on the map an added row (it shows at the top of the grid). If the id exists, only the geometry is replaced. splitFrom is set only when newly adding */
export const upsertInsertGeom = (b: EditBuffer, id: string, column: string, geometry: unknown, splitFrom?: PendingInsert["splitFrom"]): EditBuffer =>
    b.inserts.some(i => i.id === id)
        ? setInsertCell(b, id, column, geometry)
        : { ...b, inserts: [{ id, values: { [column]: geometry }, ...(splitFrom ? { splitFrom } : {}) }, ...b.inserts] }

/** Body of POST /tables/:uid/rows */
export const toRowChanges = (b: EditBuffer): RowChanges => ({
    ...(b.deletes.length ? { deletes: b.deletes.map(key => ({ key })) } : {}),
    ...(_.isEmpty(b.updates) ? {} : { updates: Object.entries(b.updates).map(([key, u]) => ({ key, set: u.set, old: u.old })) }),
    ...(b.inserts.length ? { inserts: b.inserts.map(i => ({ values: i.values })) } : {}),
})

/** Remembers rows that returned 409 conflict (the current row as { column: value }) */
export const withConflicts = (b: EditBuffer, conflicts: RowConflict[]): EditBuffer => ({
    ...b,
    conflicts: Object.fromEntries(conflicts.map(c => [c.key, c.current
        ? Object.fromEntries(c.current.columns.map((name, i) => [name, c.current!.row[i]]))
        : null])),
})

/** Drops the changes of conflicted rows */
export const dropConflicts = (b: EditBuffer): EditBuffer => {
    const keys = Object.keys(b.conflicts)
    return { ...b, updates: _.omit(b.updates, keys), deletes: b.deletes.filter(k => !keys.includes(k)), conflicts: {} }
}

/**
 * Overwrites conflicted rows on top of the current values (replaces old with the current value). Changes to rows that are gone are dropped.
 * The current value of a geometry column is a summary (type and vertex count), so it cannot be old. The old of a geometry column (the hash from the load API) is passed as geomOld
 */
export const rebaseConflicts = (b: EditBuffer, geomOld: Record<string, Record<string, string | null>> = {}): EditBuffer => {
    const updates = { ...b.updates }
    const gone: string[] = []
    Object.entries(b.conflicts).forEach(([key, current]) => {
        if (!current) { gone.push(key); return }
        const u = updates[key]
        if (u) { updates[key] = { set: u.set, old: { ..._.pick(current, Object.keys(u.set)), ..._.pick(geomOld[key] ?? {}, Object.keys(u.set)) } } }
    })
    return { ...b, updates: _.omit(updates, gone), deletes: b.deletes.filter(k => !gone.includes(k)), conflicts: {} }
}

// ---- Cell values ----

/** Draft of the editor (a string). Value -> draft */
export const toDraft = (kind: CellEditKind, value: unknown): string => {
    if (value === null || value === undefined) { return "" }
    if (kind === "json") { return JSON.stringify(value, null, 2) }
    if (kind === "timestamptz" && typeof value === "string") { return toLocalInput(value) ?? value }
    if (kind === "timestamp" && typeof value === "string") { return value.replace(" ", "T") }
    return String(value)
}

const INTEGER_RE = /^[+-]?\d+$/
const DECIMAL_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
const SPECIAL_FLOAT = ["NaN", "Infinity", "-Infinity", "+Infinity"]
const INT_RANGE: Record<string, [number, number]> = { smallint: [-32768, 32767], integer: [-2147483648, 2147483647] }

/**
 * Draft -> value. undefined if it cannot be interpreted (the input shows an error). The final check is left to PG's type conversion
 * - integer / float become number (NaN / Infinity stay strings); bigint / numeric stay strings
 * - timestamptz is entered in the browser's time zone and sent as ISO 8601 (UTC)
 * - an empty text is an empty string (NULL is entered with the button)
 */
export const fromDraft = (kind: CellEditKind, type: string, draft: string): { value: unknown } | undefined => {
    const s = draft.trim()
    switch (kind) {
        case "text":
            return { value: draft }
        case "integer": {
            if (!INTEGER_RE.test(s)) { return undefined }
            const n = Number(s)
            const [min, max] = INT_RANGE[type] ?? INT_RANGE.integer
            return n >= min && n <= max ? { value: n } : undefined
        }
        case "bigint":
            return INTEGER_RE.test(s) ? { value: s } : undefined
        case "numeric":
            return DECIMAL_RE.test(s) || SPECIAL_FLOAT.includes(s) ? { value: s } : undefined
        case "float":
            if (SPECIAL_FLOAT.includes(s)) { return { value: s } }
            return DECIMAL_RE.test(s) && Number.isFinite(Number(s)) ? { value: Number(s) } : undefined
        case "boolean":
            return ["true", "false"].includes(s) ? { value: s === "true" } : undefined
        case "date":
        case "time":
            return s ? { value: s } : undefined
        case "timestamp":
            return s ? { value: s.replace("T", " ") } : undefined
        case "timestamptz": {
            const d = new Date(s)
            return s && !Number.isNaN(d.getTime()) ? { value: d.toISOString() } : undefined
        }
        case "json":
            try {
                return { value: JSON.parse(draft) }
            } catch {
                return undefined
            }
    }
}

const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, "0")

/** Splits PG's timestamptz text ("2026-01-02 03:04:05.123456+09" / "+05:30") into a Date and the digits below a second */
export const parsePgTimestamptz = (s: string): { date: Date, fraction: string } | null => {
    const m = s.match(/^(\d{4,})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?([+-]\d{2})(?::?(\d{2}))?(?::?(\d{2}))?$/)
    if (!m) { return null }
    const [, y, mo, d, h, mi, se, frac, oh, om] = m
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${se}${(frac ?? "").slice(0, 4)}${oh}:${om ?? "00"}`
    const date = new Date(iso)
    return Number.isNaN(date.getTime()) ? null : { date, fraction: frac ?? "" }
}

/** Value of datetime-local (the browser's time zone, down to milliseconds) */
const toLocalInput = (s: string): string | null => {
    const p = parsePgTimestamptz(s)
    if (!p) { return null }
    const d = p.date
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
}

/** Shows a timestamptz in the browser's time zone. The digits below a second (microseconds) stay as in PG's text. Returned as is if it cannot be interpreted */
export const formatTimestamptz = (s: string): string => {
    const p = parsePgTimestamptz(s)
    if (!p) { return s }
    const d = p.date
    const off = -d.getTimezoneOffset()
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${p.fraction}`
        + `${off < 0 ? "-" : "+"}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`
}

/** Long values are edited in the dialog */
export const LONG_TEXT_LENGTH = 80
export const isLongValue = (kind: CellEditKind, value: unknown) =>
    kind === "json" || (kind === "text" && typeof value === "string" && (value.length > LONG_TEXT_LENGTH || value.includes("\n")))
