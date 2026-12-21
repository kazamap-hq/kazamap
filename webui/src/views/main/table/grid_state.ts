import { BLANK_OPTION, type DateFilterValue, type GridQuery as GridConditions, type NumberFilterValue } from "@kazamap/grid"
import _ from "ansuko"
import { type RowsFilter, type RowsSortDir, type TableColumnFilterKind, cellEditKind } from "kazamap-shared/types/tables"

// Sort and filter conditions of the data tab's grid (@kazamap/grid), and conversion to the API's shape.
// The grid owns the conditions and tells TableView on every change. Both the grid (rows) and the map (filter mode, rank) convert them to the API's shape

/**
 * id of the hidden column that holds the conditions of the toolbar's Add filter (RowsFilter[]).
 * Conditions that the filter row under the heading cannot express (prefix match, greater than, is not NULL, several conditions on one column, narrowing to one row from the map)
 * are kept as one of the grid's filters, so conditions live in one place, the grid
 */
export const EXTRA_FILTERS_COLUMN = "__kz_filters"

/**
 * Kind of input in the filter row under the heading (decided by the column type and properties.column_filters; none means no filter row entry).
 * text = partial-match input, select = choose from a list of values (GET .../rows/distinct), date, timestamp, timestamptz = a range of days (compared differently by column type)
 */
export type GridFilterKind = "text" | "select" | "number" | "boolean" | "date" | "timestamp" | "timestamptz"
/** Kinds filtered by a range of days (the grid's dataType is date) */
export const DATE_FILTER_KINDS: GridFilterKind[] = ["date", "timestamp", "timestamptz"]
/** Kinds for which properties.column_filters (choose / search) works */
export const TEXT_FILTER_KINDS: GridFilterKind[] = ["text", "select"]

/** Types that cannot be sorted or filtered. Same definition as the server (manager/table_rows.ts) */
export const NO_TEXT_TYPE_PREFIXES = ["geometry", "geography", "bytea"]
const NUMBER_TYPES = ["smallint", "integer", "bigint", "numeric", "real", "double precision"]
/** Numeric types (a modifier such as numeric(10,2) is allowed; arrays such as integer[] are not numeric) */
export const isNumberType = (type: string) => NUMBER_TYPES.some(t => type === t || type.startsWith(`${t}(`))

export const gridFilterKind = (type: string, isGeometry: boolean, setting?: TableColumnFilterKind): GridFilterKind | null => {
    if (isGeometry || NO_TEXT_TYPE_PREFIXES.some(p => type.startsWith(p))) { return null }
    if (isNumberType(type)) { return "number" }
    const edit = cellEditKind(type)
    if (edit === "boolean") { return "boolean" }
    if (edit === "date" || edit === "timestamp" || edit === "timestamptz") { return edit }
    return setting === "select" ? "select" : "text"
}

const NUMBER_OPS = { eq: "eq", gt: "gt", gte: "ge", lt: "lt", lte: "le", ne: "ne" } as const

/**
 * Turns a range of days (DateFilterValue of @kazamap/grid) into API filters. from and to are YYYY-MM-DD or YYYY-MM-DDTHH:mm (in the locale's time zone;
 * the web UI does not pass timeZone to the grid's locale, so the browser's time zone) and inclusive (to extends to the end of that day or minute).
 * A date column is compared by day, a timestamp column by wall-clock time, and a timestamptz column by a time with a time zone name (PG reads it as the column's type)
 */
const dateFilters = (column: string, kind: GridFilterKind, f: DateFilterValue): RowsFilter[] => {
    if (f.blank) { return [{ column, op: "is_null" }] }
    if (kind === "date") {
        return [
            ...(f.from ? [{ column, op: "ge" as const, value: f.from.slice(0, 10) }] : []),
            ...(f.to ? [{ column, op: "le" as const, value: f.to.slice(0, 10) }] : []),
        ]
    }
    const zone = kind === "timestamptz" ? ` ${Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"}` : ""
    const start = (v: string) => `${v.slice(0, 10)} ${v.length > 10 ? v.slice(11, 16) : "00:00"}:00${zone}`
    const end = (v: string) => `${v.slice(0, 10)} ${v.length > 10 ? v.slice(11, 16) : "23:59"}:59.999999${zone}`
    return [
        ...(f.from ? [{ column, op: "ge" as const, value: start(f.from) }] : []),
        ...(f.to ? [{ column, op: "le" as const, value: end(f.to) }] : []),
    ]
}

/** Turns the grid's filters (the value shape depends on the column kind) into API filters */
export const toFilters = (filters: GridConditions["filters"], kinds: ReadonlyMap<string, GridFilterKind>): RowsFilter[] =>
    filters.flatMap(({ id: column, value }): RowsFilter[] => {
        if (column === EXTRA_FILTERS_COLUMN) { return value as RowsFilter[] }
        const kind = kinds.get(column)
        if (kind === "text") { return typeof value === "string" && value !== "" ? [{ column, op: "contains", value }] : [] }
        // Choose from a list of values (null is blank). When removed from All it is { exclude } (all but these). A stale shape (a string) right after switching kinds is not sent
        if (kind === "select") {
            const texts = (vs: unknown[]) => vs.map(v => _.isNil(v) ? null : String(v))
            if (Array.isArray(value)) { return [{ column, op: "in", values: texts(value) }] }
            const exclude = (value as { exclude?: unknown } | null)?.exclude
            return Array.isArray(exclude) && exclude.length ? [{ column, op: "not_in", values: texts(exclude) }] : []
        }
        if (kind && DATE_FILTER_KINDS.includes(kind)) {
            return _.isPlainObject(value) ? dateFilters(column, kind, value as DateFilterValue) : []
        }
        if (kind === "boolean") {
            return value === BLANK_OPTION ? [{ column, op: "is_null" }] : typeof value === "boolean" ? [{ column, op: "eq", value: String(value) }] : []
        }
        if (kind !== "number") { return [] }
        const f = value as NumberFilterValue
        if (f.op === "blank") { return [{ column, op: "is_null" }] }
        if (f.op === "range") {
            return [
                ...(f.min === undefined ? [] : [{ column, op: "ge" as const, value: String(f.min) }]),
                ...(f.max === undefined ? [] : [{ column, op: "le" as const, value: String(f.max) }]),
            ]
        }
        return f.value === undefined ? [] : [{ column, op: NUMBER_OPS[f.op], value: String(f.value) }]
    })

/** Sort and filters of the grid (shape of the API query) */
export interface GridQuery {
    sort: string | null
    dir: RowsSortDir | null
    filters: RowsFilter[]
}

export const EMPTY_CONDITIONS: GridConditions = { filters: [], sorting: [] }

export const toGridQuery = (conditions: GridConditions, kinds: ReadonlyMap<string, GridFilterKind>): GridQuery => {
    const sort = _.first(conditions.sorting)
    return { sort: sort?.id ?? null, dir: sort ? (sort.desc ? "desc" : "asc") : null, filters: toFilters(conditions.filters, kinds) }
}

/**
 * Hands over keys so that hovering a row of the grid or a popup list highlights that feature on the map.
 * Changing React state on every row change would redraw both the grid and the map, so this is a small subscribe-only channel
 * (the map subscribes and changes feature-state directly). The key has the shape of TABLE_LAYER_KEY_PROPERTY
 */
export interface HoverChannel {
    set: (key: string | null) => void
    subscribe: (fn: (key: string | null) => void) => () => void
}

export const createHoverChannel = (): HoverChannel => {
    let current: string | null = null
    const listeners = new Set<(key: string | null) => void>()
    return {
        set: key => {
            if (key === current) { return }
            current = key
            listeners.forEach(fn => fn(key))
        },
        subscribe: fn => {
            listeners.add(fn)
            return () => { listeners.delete(fn) }
        },
    }
}

/** Jump from the map. Scrolls to row index. Always a new object so that jumping to the same row again works */
export interface GridJump {
    index: number
}
