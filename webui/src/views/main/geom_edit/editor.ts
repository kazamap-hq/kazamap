import UseApiManager from "@_manager/api"
import { type Palette, useTheme } from "@mui/material"
import { useLocaleKey } from "@_src/locales/helper"
import { DrawLocaleOf } from "@_src/locales/parts"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import type { AxiosError } from "axios"
import {
    BaseSnap, RenderedLayerSnap, SelfSnap, useMapLibreDraw,
    type Draw, type DrawCollection, type DrawFeature, type DrawLocale, type DrawMode, type DrawState, type DrawStylesInput, type EditableGeometry, type FinishEvent,
    type EditableType, type GeoJsonInput, type RejectEvent,
} from "@kazamap/react-maplibre-draw"
import {
    EDIT_GEOM_MAX_VERTICES, EDIT_GEOM_PRECISION, EDITABLE_GEOM_TYPES, GeomEditBlocker, type RowGeomErrorReason, type TableDetail, type TableGeomColumn, type TableRowGeom,
} from "kazamap-shared/types/tables"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import type * as maplibregl from "maplibre-gl"
import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { type EditBuffer, IsEditableTable, newInsertId, removeInsert, setGeom, setInsertCell, toggleDelete, upsertInsertGeom } from "../table/edit_buffer"
import { GeometriesBoxes, useMapColors } from "../map/utils"
import { EDIT_DRAW_PREFIX } from "../map"

// Editing geometries on the map. Only the shape editing screen (geom_edit/index.tsx) edits, one row per screen;
// the main map (table/map.tsx) is view-only.
// Drawing is done by @kazamap/react-maplibre-draw (our own library). This file provides:
// - useGeomEditor: loads the open row's geometry from the API, builds draw's value from the pending buffer (EditBuffer)
//   and writes draw's finish events back to the buffer. The buffer is the source of truth: draw is used as a controlled
//   component and gets the value built from the buffer every time (draw does nothing for identical contents).
//   If the buffer is not changed for an event, draw reverts it (a geometry of the wrong type, an operation without privilege).
//   A newly drawn shape is returned as a part of the open row's geometry.
// - PendingGeomShapes, HiddenGeomKeys: unsaved geometries, and the rows hidden from the table layer. The main map uses them too
//   (it shows them with display-only layers).
// Draw's value holds the open row (one row) and the leftovers split off from it (kept after applying, until saved).
// Unsaved geometries of other rows go to base (display and snapping only). All of these rows are hidden from the table layer
// so they do not show twice.
// Right after saving, until the tiles are refetched (settling, see edit_save.ts), the saved rows are hidden the same way and the
// saved geometry is shown, so an old tile shape does not flash and an added row does not vanish for a moment.

/** Geometry types accepted per column type (a Multi* column also accepts single ones; the api wraps them with st_multi) */
const ACCEPTS: Record<string, string[]> = {
    Point: ["Point"],
    LineString: ["LineString"],
    Polygon: ["Polygon"],
    MultiPoint: ["Point", "MultiPoint"],
    MultiLineString: ["LineString", "MultiLineString"],
    MultiPolygon: ["Polygon", "MultiPolygon"],
}
const acceptsGeom = (columnType: string, geomType: string) =>
    columnType === "Geometry" ? EDITABLE_GEOM_TYPES.includes(geomType) && geomType !== "Geometry" : (ACCEPTS[columnType] ?? []).includes(geomType)
/** Multi* of a single-type column (a row that became multi-part after adding shapes). Allowed while editing; PG rejects it on save. */
const MULTI_OF: Record<string, string> = { Point: "MultiPoint", LineString: "MultiLineString", Polygon: "MultiPolygon" }
/** Geometry types the open row may hold while editing (a single-type column also allows its Multi*; PG rejects that on save) */
const acceptsRowGeom = (columnType: string, geomType: string) => acceptsGeom(columnType, geomType) || MULTI_OF[columnType] === geomType

/** Parts of a geometry (one for a single geometry, the members of a Multi*). kind is the single type's name */
const partsOf = (g: EditableGeometry): { kind: string, parts: unknown[] } | null => {
    const multi = g.type.startsWith("Multi")
    const kind = multi ? g.type.slice("Multi".length) : g.type
    if (!["Point", "LineString", "Polygon"].includes(kind)) { return null }
    return { kind, parts: multi ? g.coordinates as unknown[] : [g.coordinates] }
}
/** Builds a geometry from parts: single if the column is single-type and there is one part, Multi* otherwise */
const fromParts = (columnType: string, kind: string, parts: unknown[]): EditableGeometry =>
    (parts.length === 1 && !columnType.startsWith("Multi")
        ? { type: kind, coordinates: parts[0] }
        : { type: `Multi${kind}`, coordinates: parts }) as EditableGeometry
/**
 * Adds a drawn shape to the open row's geometry as a part (overlapping parts stay parts; merging is done with the tool). Returns null
 * if the kinds differ (e.g. a line drawn on a polygon in a Geometry column).
 * Several shapes can be drawn before merging them. In a single-type column, separate shapes leave a Multi*, which PG rejects on save.
 */
const addToRow = (columnType: string, row: EditableGeometry, drawn: EditableGeometry): EditableGeometry | null => {
    const a = partsOf(row)
    const b = partsOf(drawn)
    return a && b && a.kind === b.kind ? fromParts(columnType, a.kind, [...a.parts, ...b.parts]) : null
}
/** Turns a Multi* with one part back into a single geometry in a single-type column (the result of merging; others are unchanged) */
const normalizeRow = (columnType: string, g: EditableGeometry): EditableGeometry => {
    if (MULTI_OF[columnType] !== g.type) { return g }
    const p = partsOf(g)
    return p && p.parts.length === 1 ? fromParts(columnType, p.kind, p.parts) : g
}
/** True if a single-type column holds several parts (PG would reject it on save) */
export const IsMultiInSingle = (columnType: string | undefined, g: unknown): boolean =>
    !!columnType && isGeometry(g) && MULTI_OF[columnType] === g.type && (partsOf(g)?.parts.length ?? 0) > 1
/** Geometry types draw may put in its value (limits the cut choices and drawable modes by the column type; null for a Geometry column = any) */
const geometryTypesOf = (columnType: string): EditableType[] | null =>
    columnType === "Geometry" ? null : (ACCEPTS[columnType] ?? []) as EditableType[]

/** Tools shown per column type: buttons that do not fit the type are hidden */
const POINT_TYPES = ["Geometry", "Point", "MultiPoint"]
/**
 * Column types where shapes can be added to a row that already has a geometry (it becomes a part of the chosen Multi*, or a hole of a polygon:
 * draw's AddShape; other drawn shapes also become parts of the row's geometry: addToRow).
 * Point is excluded: adding always gives a MultiPoint, and points cannot be merged.
 */
const ADDABLE_TYPES = ["Geometry", "MultiPoint", "MultiLineString", "MultiPolygon", "Polygon", "LineString"]
export const LINE_TYPES = ["Geometry", "LineString", "MultiLineString"]
export const POLYGON_TYPES = ["Geometry", "Polygon", "MultiPolygon"]

const isGeometry = (v: unknown): v is EditableGeometry =>
    _.isPlainObject(v) && typeof (v as { type?: unknown }).type === "string" && Array.isArray((v as { coordinates?: unknown }).coordinates)

/** True if the geometry has vertices (NULL and EMPTY, with empty coordinates, count as no geometry; drawing then makes the row's geometry) */
const hasShape = (v: unknown): v is EditableGeometry => isGeometry(v) && CountVertices(v) > 0

/** True if all positions are within the EPSG:4326 range (longitude +-180, latitude +-90). The drawing library keeps the starting point within +-180, but drawing or moving across the 180th meridian yields continued longitudes beyond 180, which the api rejects too */
const inRange = (g: EditableGeometry): boolean => {
    const ok = (c: unknown): boolean => !Array.isArray(c) ? false
        : typeof c[0] === "number" ? Math.abs(c[0]) <= 180 && Math.abs(c[1] as number) <= 90 : c.every(ok)
    return ok(g.coordinates)
}

/** Number of vertices of a GeoJSON geometry */
export const CountVertices = (g: unknown): number => {
    const count = (c: unknown): number => !Array.isArray(c) ? 0 : typeof c[0] === "number" ? 1 : c.reduce((n: number, x) => n + count(x), 0)
    return isGeometry(g) ? count(g.coordinates) : 0
}

/**
 * Draw colors, built from the theme. Shapes use the table layer color; the selected shape, vertices and the sketch in progress use the
 * highlight color of the selected row (useMapColors, same as the map and grid). Unsaved shapes of other rows (base) are gray,
 * self-intersections use error, and the snap-join marker uses success. Snap (pink) and blade (purple) have no matching theme color and
 * must stay distinguishable from shapes and selection, so they keep the library defaults, as do the white vertex outlines.
 */
const drawStyles = (shape: string, selected: string, palette: Palette): DrawStylesInput => {
    const base = palette.text.secondary
    return {
        baseFill: { "fill-color": base },
        baseLine: { "line-color": base },
        basePoint: { "circle-color": base },
        fill: { "fill-color": shape },
        line: { "line-color": shape },
        point: { "circle-color": shape },
        selectedFill: { "fill-color": selected },
        selectedLine: { "line-color": selected },
        selectedPoint: { "circle-color": selected },
        selectedSegment: { "line-color": selected },
        hoverSegment: { "line-color": selected },
        midpoint: { "circle-color": selected },
        vertex: { "circle-stroke-color": selected },
        selectedVertex: { "circle-color": selected },
        activeVertex: { "circle-color": selected },
        boxFill: { "fill-color": selected },
        boxLine: { "line-color": selected },
        sketchFill: { "fill-color": selected },
        sketchLine: { "line-color": selected },
        sketchVertex: { "circle-stroke-color": selected },
        snapJoin: { "circle-color": palette.success.main, "circle-stroke-color": palette.success.main },
        intersectionLine: { "line-color": palette.error.main },
        intersectionPoint: { "circle-stroke-color": palette.error.main },
        pickKeepFill: { "fill-color": selected },
        pickKeepLine: { "line-color": selected },
        pickDropLine: { "line-color": base },
    }
}

const feature = (id: string, geometry: EditableGeometry): DrawFeature => ({ type: "Feature", id, properties: {}, geometry })

const errorReason = (e: unknown) => (e as AxiosError<{ reason?: RowGeomErrorReason }>)?.response?.data?.reason
const errorStatus = (e: unknown) => (e as AxiosError)?.response?.status

/** Reasons a geometry cannot be loaded (messages are in table.map.edit.load_errors) */
const GEOM_LOAD_ERRORS = ["not_editable_geom", "too_many_vertices", "not_found", "permission_denied"] as const
export type GeomLoadError = typeof GEOM_LOAD_ERRORS[number] | "load_failed"

/** Path to load a row's geometry (GET /tables/:uid/rows/:pk/geom/:column) */
export const RowGeomPath = (uid: string, key: string, column: string) =>
    `tables/${encodeURIComponent(uid)}/rows/${encodeURIComponent(key)}/geom/${encodeURIComponent(column)}`
/**
 * react-query key of a row's geometry. Editing (useGeomEditor) and View on map (from a row in table/map.tsx) share it, so it is not refetched.
 * After saving, the grid resets ['rows', uid], so it is fetched again (with the new hash)
 */
export const RowGeomQueryKey = (uid: string, key: string | null, column: string | null) => ["rows", uid, "geom", key, column] as const
/** Do not retry on 4xx (column not editable, too many vertices, not found) */
export const retryRowGeom = (count: number, e: unknown) => count < 1 && !(errorStatus(e) && errorStatus(e)! < 500)
/** Reason a load failed (load_failed if not in GEOM_LOAD_ERRORS) */
export const RowGeomLoadError = (e: unknown): GeomLoadError => {
    const r = errorReason(e)
    return (GEOM_LOAD_ERRORS as readonly string[]).includes(r ?? "") ? r as GeomLoadError : "load_failed"
}

/** Extent of a GeoJSON geometry (the shorter longitude arc; two boxes if it crosses the antimeridian). null without vertices */
export const GeometryBounds = (g: unknown): LonLatBoxes | null => isGeometry(g) ? GeometriesBoxes([g]) : null

/**
 * Operations allowed for editing: the table must be structurally writable and the effective role must have the privilege (column-level UPDATE / INSERT
 * of the geometry column too; same check as direct editing in the grid).
 * The _live view of an append table INSERTs on top of a version, so every operation needs the base INSERT (plus the column's INSERT to write a geometry)
 */
export interface GeomEditPrivileges {
    update: boolean
    insert: boolean
    delete: boolean
}

export const GeomEditPrivilegesOf = (detail: TableDetail, column: string | undefined): GeomEditPrivileges => {
    const editable = IsEditableTable(detail)
    const append = detail.append_edit
    if (append) {
        const row = editable && append.insert
        const write = row && append.columns.some(x => x.name === column && x.insert)
        return { update: write, insert: write, delete: row }
    }
    const p = detail.privileges
    const c = detail.column_privileges?.find(x => x.name === column)
    return {
        update: editable && !!p?.update && (c?.update ?? true),
        insert: editable && !!p?.insert && (c?.insert ?? true),
        delete: editable && !!p?.delete,
    }
}

/** Reason refused on the kazamap side (separate from draw's reject; messages are in table.map.edit.refused) */
export type GeomEditRefusal = "type_mismatch" | "too_many_vertices" | "out_of_range" | "no_update" | "no_insert" | "row_delete"

/**
 * Question asked when the open row's whole geometry is removed (the delete operation; not undo / redo).
 * The user chooses between emptying the geometry (NULL for an existing row, omitting the column for an added row) and deleting the row.
 * Choices that will not work only get a warning, they are not blocked (a row without geometry can be drawn again; PG rejects it on save)
 */
export interface GeomRowRemoval {
    /** Row is being added (deleting only removes it from the buffer) */
    insert: boolean
    /** Emptying would be rejected on save (NOT NULL column; for an added row, also without a default) */
    notNull: boolean
    /** No privilege to delete the row (not asked for an added row) */
    noDelete: boolean
}
export type GeomRowRemovalChoice = "empty" | "delete" | "cancel"

/** An unsaved geometry (pending buffer) or one shown while saving and refetching tiles (settling). insert is an added row (key is the pending buffer id) */
export interface PendingGeomShape {
    key: string
    geometry: EditableGeometry
    insert: boolean
}

/** Unsaved geometries of the column (unsaved changes win for the same row). Rows marked for deletion and rows without a geometry are left out */
export const PendingGeomShapes = (edits: EditBuffer, settling: EditBuffer | null, column: string): PendingGeomShape[] => {
    const shapes = new Map<string, { geometry: unknown, insert: boolean }>()
    Object.entries(settling?.updates ?? {}).forEach(([k, u]) => { if (column in u.set) { shapes.set(k, { geometry: u.set[column], insert: false }) } })
    settling?.inserts.forEach(i => shapes.set(i.id, { geometry: i.values[column], insert: true }))
    Object.entries(edits.updates).forEach(([k, u]) => { if (column in u.set) { shapes.set(k, { geometry: u.set[column], insert: false }) } })
    edits.inserts.forEach(i => shapes.set(i.id, { geometry: i.values[column], insert: true }))
    return [...shapes].flatMap(([key, s]) => !edits.deletes.includes(key) && isGeometry(s.geometry) ? [{ key, geometry: s.geometry, insert: s.insert }] : [])
}

/** Keys of rows hidden from the table layer (rows whose geometry changed in the column, rows marked for deletion, and rows saved while tiles are refetched). rowKey is the row being edited */
export const HiddenGeomKeys = (edits: EditBuffer, settling: EditBuffer | null, column: string, rowKey: string | null = null): string[] => {
    const changed = [...Object.entries(edits.updates), ...Object.entries(settling?.updates ?? {})].filter(([, u]) => column in u.set).map(([k]) => k)
    return _.uniq([...changed, ...edits.deletes, ...(settling?.deletes ?? []), ...(rowKey ? [rowKey] : [])])
}

interface Options {
    map: maplibregl.Map | null
    detail: TableDetail
    /** Geometry column to edit */
    column: TableGeomColumn | undefined
    /**
     * Key of the row to edit (one row only). May be the id of an added row (new-<n>, in the buffer's inserts).
     * That row is not fetched; its geometry comes from the buffer
     */
    selected: string | null
    edits: EditBuffer
    onEditsChange: (b: EditBuffer) => void
    /** ids of the layers to snap to (the surrounding ones) */
    snapLayers: readonly string[]
    /** Saved changes, until the tiles are refetched (EditSaver.settling) */
    settling: EditBuffer | null
    /**
     * ids of added rows that go into draw's value (leftovers split off from this row, including ones split on an earlier open). Other added rows go to base (display and snapping only).
     * Drawing never creates a new row (rows are added with Add row in the grid). Drawing is allowed when the row's geometry is empty, and in a column that can take more shapes (drawable).
     * A drawn shape becomes a part of the chosen Multi* or a hole of a polygon, otherwise a part of the open row's geometry (a Multi* in a single-type column, which PG rejects on save unless merged).
     * If the open row's whole geometry is removed, asks whether to empty it or delete the row (removal)
     */
    ownInserts: readonly string[]
    /** The open row is to be deleted (Delete row was chosen in GeomRowRemoval). Receives the buffer with that mark (the screen applies it at once and closes) */
    onDeleteRow: (b: EditBuffer) => void
}

export interface GeomEditor {
    draw: Draw | null
    state: DrawState | null
    /** Whether this column can be edited on the map (column type, privileges) */
    available: boolean
    privileges: GeomEditPrivileges
    column: TableGeomColumn | undefined
    /** Key of the row being edited (a row whose geometry was loaded, or an added row; also with a NULL geometry, where drawing makes it) */
    rowKey: string | null
    /** Current geometry of the row (GeoJSON; the unsaved one if any; null or undefined if there is none or it is not loaded yet) */
    geometry: unknown
    /** Current number of vertices of the row */
    vertices: number
    /** Whether to show the drawing tools (point, line, polygon, rectangle): when the row's geometry is empty, or the column can take more shapes (ADDABLE_TYPES) */
    drawable: boolean
    /** A single-type column holds several parts (added but not merged; PG rejects this on save) */
    multiInSingle: boolean
    /** Loading the geometry, and why it could not be loaded */
    loading: boolean
    loadError: GeomLoadError | null
    /** Keys of rows hidden from the table layer (unsaved geometries, deletions, the row being edited) */
    hiddenKeys: string[]
    /** The operation just refused (draw's reject or a kazamap decision) */
    rejected: { draw: RejectEvent } | { refusal: GeomEditRefusal } | null
    drawLocale: DrawLocale
    /** Discards the sketch in progress and the cutting blades (on close; only transient things are cancelled) */
    cancelTransient: () => void
    /** Selects the row in draw once its geometry is loaded (so the vertices show right after opening) */
    selectRow: (key: string) => void
    /** Waiting for the answer after the open row's whole geometry was removed (the buffer stays unchanged until answered; draw has reverted to the original geometry) */
    removal: GeomRowRemoval | null
    resolveRemoval: (choice: GeomRowRemovalChoice) => void
}

export const useGeomEditor = ({ map, detail, column, selected, edits, onEditsChange, snapLayers, settling, ownInserts: ownInsertIds, onDeleteRow }: Options): GeomEditor => {
    const { GetFirst } = UseApiManager()
    const localeKey = useLocaleKey()
    const drawLocale = DrawLocaleOf(localeKey)
    const col = column?.name
    const privileges = useMemo(() => GeomEditPrivilegesOf(detail, col), [detail, col])
    const available = !!column && GeomEditBlocker(column) === null && (privileges.update || privileges.insert || privileges.delete)

    // ---- Open row's geometry (tile geometries are clipped and simplified, so they are not used) ----
    // Added rows are not fetched (their geometry is in the buffer)
    const insertKey = available && selected && edits.inserts.some(i => i.id === selected) ? selected : null
    const loadKey = available && selected && !insertKey && !edits.deletes.includes(selected) ? selected : null
    const fetched = useQuery({
        queryKey: RowGeomQueryKey(detail.uid, loadKey, col ?? null),
        queryFn: () => GetFirst<TableRowGeom>(RowGeomPath(detail.uid, loadKey!, col!)).then(r => r ?? null),
        enabled: !!loadKey && !!col,
        staleTime: Infinity,
        retry: retryRowGeom,
    })
    const loaded = loadKey && fetched.data ? fetched.data : null
    const rowKey = insertKey ?? (loaded ? loadKey : null)
    const pendingRow = rowKey && col ? edits.updates[rowKey]?.set : undefined
    const rowGeom: unknown = !rowKey || !col ? undefined
        : insertKey ? edits.inserts.find(i => i.id === insertKey)?.values[col]
            : pendingRow && col in pendingRow ? pendingRow[col] : loaded?.geojson

    // ---- Draw's value (built from the buffer) ----
    // ids of added rows that go into the value (the same Set is kept for the same contents)
    const ownInsertsKey = ownInsertIds.join("\n")
    const ownInserts = useMemo(() => new Set(ownInsertsKey ? ownInsertsKey.split("\n") : []), [ownInsertsKey])
    const value = useMemo<DrawCollection>(() => {
        const features: DrawFeature[] = []
        if (rowKey && hasShape(rowGeom)) { features.push(feature(rowKey, rowGeom)) }
        if (col) {
            // Draw appends the leftovers at the end; the buffer prepends added rows (they show first in the grid), so reverse them
            for (const i of [...edits.inserts].reverse()) {
                if (i.id !== rowKey && isGeometry(i.values[col]) && ownInserts.has(i.id)) { features.push(feature(i.id, i.values[col])) }
            }
        }
        return { type: "FeatureCollection", features }
    }, [rowKey, rowGeom, col, edits.inserts, ownInserts])

    // Unsaved geometries of other rows and geometries shown while saving and refetching tiles (display and snapping only: base; unsaved changes win)
    const base = useMemo<GeoJsonInput | null>(() => {
        if (!col) { return null }
        // Rows in draw's value (the open row and leftovers split on this screen) are excluded
        const features = PendingGeomShapes(edits, settling, col)
            .filter(s => s.key !== rowKey && !ownInserts.has(s.key))
            .map(s => feature(s.key, s.geometry))
        return features.length ? { type: "FeatureCollection", features } : null
    }, [edits, ownInserts, settling, col, rowKey])

    const hiddenKeys = useMemo(() => col ? HiddenGeomKeys(edits, settling, col, rowKey) : [], [edits, settling, col, rowKey])

    // ---- finish -> buffer ----
    const [rejected, setRejected] = useState<GeomEditor["rejected"]>(null)
    // Question asked when the whole geometry is removed (the buffer is held until answered; includes changes to other shapes)
    const [removal, setRemoval] = useState<{ ask: GeomRowRemoval, edits: EditBuffer, key: string, hash: string | null, hadShape: boolean } | null>(null)
    // finish reads the latest values through this ref (updated in an effect; refs are not written during render)
    const latest = useRef({ edits, value, rowKey, loaded, privileges, column, detail, onEditsChange })
    useEffect(() => { latest.current = { edits, value, rowKey, loaded, privileges, column, detail, onEditsChange } })
    // Set when the last finish returned a value different from what draw gave (e.g. a drawn shape was merged into the row's geometry).
    // The history is kept when that value is passed to draw (undo goes back to before the operation, like SetValueOptions.keepHistory). Reset after it is passed (in an effect after useMapLibreDraw's)
    const adjustedValue = useRef(false)

    const onFinish = useCallback((e: FinishEvent) => {
        const { edits: b0, value: before, rowKey: key, loaded: original, privileges: priv, column: c, detail: d, onEditsChange: commit } = latest.current
        if (!c || e.after.type !== "FeatureCollection") { return }
        const refuse = (refusal: GeomEditRefusal) => setRejected({ refusal })
        // Whether the returned value differs from draw's (a drawn shape was merged into the row's geometry, or turned back to single): keeps draw's history (beforeClearHistory)
        let adjusted = false
        let after = e.after.features as DrawFeature[]
        // A newly drawn shape that did not become a part or a hole is not made a new row but a part of the open row's geometry (overlaps stay as they are; merging is done with the tool)
        if (e.action === "drawFeature" && key) {
            const added = after.filter(f => String(f.id) !== key && !before.features.some(x => String(x.id) === String(f.id)))
            const row = after.find(f => String(f.id) === key)
            if (added.length && row?.geometry) {
                let g: EditableGeometry | null = row.geometry
                for (const a of added) { g = g && a.geometry && acceptsGeom(c.geom_type, a.geometry.type) ? addToRow(c.geom_type, g, a.geometry) : null }
                if (!g) { return refuse("type_mismatch") }
                const merged = g
                after = after.filter(f => !added.includes(f)).map(f => String(f.id) === key ? { ...f, geometry: merged } : f)
                adjusted = true
            }
        }
        let b = b0
        for (const raw of after) {
            const id = String(raw.id)
            if (!raw.geometry || !(id === key ? acceptsRowGeom : acceptsGeom)(c.geom_type, raw.geometry.type)) { return refuse("type_mismatch") }
            // For the open row, turn a Multi* that was merged into one part back to a single geometry (single-type column)
            const geometry = id === key ? normalizeRow(c.geom_type, raw.geometry) : raw.geometry
            if (geometry !== raw.geometry) { adjusted = true }
            const f = { ...raw, geometry }
            // Oversized geometries are not edited (same limit as the 413 on load; ones that exceed it by merging or adding are refused too)
            if (CountVertices(f.geometry) > EDIT_GEOM_MAX_VERTICES) { return refuse("too_many_vertices") }
            const prev = before.features.find(x => String(x.id) === id)
            if (prev && _.isEqual(prev.geometry, f.geometry)) { continue }
            // Check only touched shapes (e.g. moved across the 180th meridian; the api returns 400 too)
            if (!inRange(f.geometry)) { return refuse("out_of_range") }
            if (b.inserts.some(i => i.id === id)) {
                // An added row (the open row, or a leftover split on this screen)
                b = setInsertCell(b, id, c.name, f.geometry)
            } else if (id === key) {
                if (!priv.update) { return refuse("no_update") }
                // If it went back to the loaded geometry, cancel the change (so round-trip errors count only for really edited shapes)
                b = setGeom(b, id, c.name, _.isEqual(f.geometry, original?.geojson) ? undefined : f.geometry, original?.hash ?? null)
            } else {
                // A leftover split off (including by undo / redo) becomes a new row. A drawn shape was already put into the open row's geometry above
                if (!priv.insert) { return refuse("no_insert") }
                // Remember the row it was split from (when reopened, it can be edited together with that row)
                b = upsertInsertGeom(b, id, c.name, f.geometry, key ? { key, column: c.name } : undefined)
            }
        }
        const kept = new Set(after.map(f => String(f.id)))
        // The delete operation removed the open row's whole geometry (undo / redo are handled below: they only revert what was drawn, so nothing is asked)
        const removed = !!key && !kept.has(key) && before.features.some(f => String(f.id) === key) && !["undo", "redo"].includes(e.action)
        for (const f of before.features) {
            const id = String(f.id)
            if (kept.has(id)) { continue }
            if (id === key) {
                if (removed) { continue }
                // For an added row, only the geometry is removed (the row stays). If a drawn shape on a row without geometry was removed or undone, cancel the geometry change.
                // Removing the whole geometry of a row that had one is not accepted (rows are deleted in the grid)
                if (b.inserts.some(i => i.id === id)) {
                    b = setInsertCell(b, id, c.name, undefined)
                } else {
                    if (hasShape(original?.geojson)) { return refuse("row_delete") }
                    b = setGeom(b, id, c.name, undefined, original?.hash ?? null)
                }
            } else {
                // A split-off leftover (an added row) only loses its geometry; the row is removed too if it has no other values
                const insert = b.inserts.find(i => i.id === id)
                if (!insert) { continue }
                b = _.isEmpty(_.omit(insert.values, [c.name]))
                    ? { ...b, inserts: b.inserts.filter(i => i.id !== id) }
                    : setInsertCell(b, id, c.name, undefined)
            }
        }
        setRejected(null)
        if (removed) {
            // The buffer stays unchanged until answered (draw reverts to the original geometry). After the answer, it is applied together with other shape changes
            const insert = b.inserts.find(i => i.id === key)
            const def = d.columns?.find(x => x.name === c.name)
            setRemoval({
                ask: {
                    insert: !!insert,
                    notNull: !!def?.not_null && (!insert || def.default === null),
                    noDelete: !insert && !priv.delete,
                },
                edits: b, key: key!, hash: original?.hash ?? null, hadShape: hasShape(original?.geojson),
            })
            return
        }
        if (b !== b0) {
            adjustedValue.current = adjusted
            commit(b)
        }
    }, [])
    const resolveRemoval = useCallback((choice: GeomRowRemovalChoice) => {
        if (!removal) { return }
        setRemoval(null)
        const c = latest.current.column
        if (choice === "cancel" || !c) { return }
        const { edits: b, key, hash, hadShape, ask } = removal
        if (choice === "delete") {
            onDeleteRow(ask.insert ? removeInsert(b, key) : b.deletes.includes(key) ? b : toggleDelete(b, key))
            return
        }
        // Empty: an added row omits the column (the default applies). An existing row gets NULL (if it was drawn on a row without geometry, go back to before drawing)
        latest.current.onEditsChange(ask.insert ? setInsertCell(b, key, c.name, undefined)
            : setGeom(b, key, c.name, hadShape ? null : undefined, hash))
    }, [removal, onDeleteRow])

    const onReject = useCallback((e: RejectEvent) => setRejected({ draw: e }), [])

    // Drawing on a row without geometry (NULL, EMPTY, an added row with no geometry) sets that row's geometry (no new row)
    const createId = useCallback(() => {
        const { rowKey: key, value: v } = latest.current
        const empty = !!key && !v.features.some(f => String(f.id) === key)
        return empty ? key! : newInsertId()
    }, [])
    // Keep passing the same array to draw (rebuilt only when the layer list changes)
    const snapKey = snapLayers.join("\n")
    const snap = useMemo(() => {
        const layers = snapKey ? snapKey.split("\n") : []
        return [SelfSnap(), BaseSnap(), ...(layers.length ? [RenderedLayerSnap({ layers })] : [])]
    }, [snapKey])

    const geometryTypes = useMemo(() => column ? geometryTypesOf(column.geom_type) : null, [column])
    // Rebuilt when the theme changes (draw calls setStyles when styles change)
    const { palette } = useTheme()
    const colors = useMapColors()
    const styles = useMemo(() => drawStyles(colors.table, colors.highlight.selected, palette), [colors, palette])
    const { draw, state } = useMapLibreDraw(available ? map : null, {
        value,
        base,
        idPrefix: EDIT_DRAW_PREFIX,
        precision: EDIT_GEOM_PRECISION,
        styles,
        mode: "select",
        snap,
        // Self-intersections are allowed and just shown in red; PG's st_isvalid rejects them on save
        selfIntersection: "allow",
        // Do not move vertices at the same position together (the default since @kazamap/draw 0.1.2); move them one by one
        linked: false,
        // The split choice stays the default, ask (asks at every cut). Choices that do not fit the column type (e.g. multi in a single-type column) are removed by draw
        geometryTypes,
        createId,
        onFinish,
        onReject,
        beforeClearHistory: () => !adjustedValue.current,
    })
    // The value has been passed to draw (the effect of useMapLibreDraw above runs first)
    useEffect(() => { adjustedValue.current = false }, [value])

    // After a load failure or a change of row, clear the earlier refused display
    const [seenKey, setSeenKey] = useState(loadKey)
    if (seenKey !== loadKey) {
        setSeenKey(loadKey)
        setRejected(null)
    }

    const cancelTransient = useCallback(() => {
        if (!draw || draw.destroyed) { return }
        draw.cancelPick()
        draw.cancelSketch()
        draw.clearBlades()
    }, [draw])

    const loadError = !loadKey || !fetched.isError ? null : RowGeomLoadError(fetched.error)

    // Selects the requested row (the open row) once it is loaded and in draw's value (at once if it already is; draw's value is set earlier by the effect of useMapLibreDraw above)
    const selectKey = useRef<string | null>(null)
    const pickLatest = useRef({ draw, state, selected, loadError, rowKey, value })
    useEffect(() => { pickLatest.current = { draw, state, selected, loadError, rowKey, value } })
    const trySelect = useCallback(() => {
        const key = selectKey.current
        const { draw: d, state: s, selected: sel, loadError: err, rowKey: k, value: v } = pickLatest.current
        if (!key || !d || d.destroyed || !s) { return }
        // If another row was selected, loading failed, or there is no geometry (drawing then makes the row's geometry), give up without selecting
        if (sel !== key || err) {
            selectKey.current = null
            return
        }
        if (k !== key || s.mode !== "select" || s.busy) { return }
        if (v.features.some(f => String(f.id) === key)) { d.setSelection([{ kind: "feature", featureId: key, path: [] }]) }
        selectKey.current = null
    }, [])
    useEffect(trySelect, [trySelect, draw, state, selected, loadError, rowKey, value])
    const selectRow = useCallback((key: string) => {
        selectKey.current = key
        trySelect()
    }, [trySelect])

    // For an added row, changing the geometry needs only INSERT (the tools shown follow update)
    const shownPrivileges = useMemo(() => insertKey ? { ...privileges, update: privileges.insert } : privileges, [insertKey, privileges])
    return {
        draw, state, available, privileges: shownPrivileges, column, rowKey,
        geometry: rowGeom,
        vertices: CountVertices(rowGeom),
        drawable: !!rowKey && (!hasShape(rowGeom) || ADDABLE_TYPES.includes(column?.geom_type ?? "")),
        multiInSingle: IsMultiInSingle(column?.geom_type, rowGeom),
        loading: !!loadKey && fetched.isFetching,
        loadError,
        hiddenKeys, rejected, drawLocale, cancelTransient, selectRow,
        removal: removal?.ask ?? null, resolveRemoval,
    }
}

// ---- Toolbar keys (the components are in geom_edit/toolbar.tsx) ----

/** Tool keys (draw has its own keys: Esc, Delete, Enter, undo) */
const TOOL_KEYS: Record<string, Tool> = { v: "select", p: "point", l: "line", g: "polygon", r: "rectangle", k: "split" }

/** Tool keys, and S for snapping. Passed to the onKeyDown of the shape editing screen */
export const useGeomEditKeys = (editor: GeomEditor) =>
    useCallback((e: ReactKeyboardEvent) => {
        if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.defaultPrevented) { return }
        if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]")) { return }
        const key = e.key.toLowerCase()
        const { draw, state } = editor
        if (!draw || !state || state.busy) { return }
        const mode = TOOL_KEYS[key]
        if (mode && ToolsOf(editor).includes(mode)) {
            e.preventDefault()
            draw.setMode(mode)
        } else if (key === "s") {
            e.preventDefault()
            draw.setSnapping(!state.snapping)
        }
    }, [editor])

export type Tool = Exclude<DrawMode, "static">
/** Tools shown for the column type and privileges */
export const ToolsOf = (editor: GeomEditor): Tool[] => {
    const t = editor.column?.geom_type ?? ""
    const draws = editor.drawable && (editor.privileges.insert || editor.privileges.update)
    return [
        "select",
        ...(draws && POINT_TYPES.includes(t) ? ["point" as const] : []),
        ...(draws && LINE_TYPES.includes(t) ? ["line" as const] : []),
        ...(draws && POLYGON_TYPES.includes(t) ? ["polygon" as const, "rectangle" as const] : []),
        ...(editor.privileges.update && t !== "Point" && t !== "MultiPoint" ? ["split" as const] : []),
    ]
}

