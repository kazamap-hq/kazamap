import { convertFilter, type FilterSpecification, type LayerSpecification } from "@maplibre/maplibre-gl-style-spec"

// Label points for polygons. MapLibre decides label positions from the polygon shapes cut per tile, so labels are cut at tile borders or appear twice next to each other.
// When a saved layer has label columns (label_columns), tile-server makes one point from the polygon before tile cutting (ST_PointOnSurface) and puts it only in the one tile
// that contains the point, as an MVT layer named `<source-layer>:label`. Renderers (screen, export, raster) split a symbol that does not follow a line into two:
// the original layer (without polygons) and the point layer (SplitPolygonLabels).

/** Suffix of the point MVT layer name (same as tile.ts in tile-server) */
export const LABEL_LAYER_SUFFIX = ":label"
export const LabelSourceLayerOf = (sourceLayer: string): string => `${sourceLayer}${LABEL_LAYER_SUFFIX}`
/** Point layer (`<id>:label` added by SplitPolygonLabels; also as a map layer id). Points have no key or other columns, so feature clicks do not pick them up. */
export const IsLabelPointLayer = (id: string): boolean => id.endsWith(LABEL_LAYER_SUFFIX)

const POLYGON_TYPES = ["Polygon", "MultiPolygon"]

/** Symbol placed on points (symbol-placement absent or point; line, line-center and expressions stay on the original layer) */
const isPointSymbol = (l: LayerSpecification): boolean => {
    if (l.type !== "symbol") { return false }
    const placement = l.layout?.["symbol-placement"]
    return placement === undefined || placement === "point"
}

/**
 * Cannot be placed on points: when the columns cannot be determined (column names built by expressions: ["get", expr] and ["has", expr]; all feature properties or the id: ["properties"] and ["id"];
 * points keep only the needed columns and have no id), and anything that looks at geometry type (["geometry-type"]: a condition that selects polygons matches neither the original layer without polygons nor the point layer, so all text would disappear).
 */
class UnknownColumns extends Error {}

/**
 * ["get", "column"] and ["has", "column"] in a value, "{column}" in strings (text-field in the old form and the like), and the property of old-form functions.
 * A get or has with a third argument reads from that object, so it is not a column (the inside of the object is searched). If columns cannot be determined, UnknownColumns.
 */
const collectColumns = (value: unknown, out: Set<string>, tokens: boolean): void => {
    if (typeof value === "string") {
        if (tokens) { for (const m of value.matchAll(/\{([^{}]+)\}/g)) { out.add(m[1]) } }
        return
    }
    if (Array.isArray(value)) {
        // Inside a literal is a value (["literal", ["id", "a"]] is not read as an expression)
        if (value[0] === "literal") { return }
        if (["properties", "id", "geometry-type"].includes(value[0])) { throw new UnknownColumns() }
        if (value[0] === "get" || value[0] === "has") {
            if (typeof value[1] !== "string") { throw new UnknownColumns() }
            if (value.length === 2) { out.add(value[1]) }
        }
        value.forEach(v => collectColumns(v, out, false))
        return
    }
    if (value && typeof value === "object") {
        const property = (value as { property?: unknown }).property
        if (typeof property === "string") { out.add(property) }
        Object.values(value).forEach(v => collectColumns(v, out, false))
    }
}

/**
 * Columns used by symbols placed on points (["get", column] and ["has", column] in layout, paint and filter; also "{column}" in text-field and icon-image). Null if there is no symbol placed on points,
 * or if it cannot be placed on points (UnknownColumns): tile-server then makes no point layer and places labels from polygons as before. Columns are sorted by name.
 */
export const LabelColumnsOf = (specs: readonly LayerSpecification[]): string[] | null => {
    const symbols = specs.filter(isPointSymbol)
    if (symbols.length === 0) { return null }
    const columns = new Set<string>()
    try {
        for (const l of symbols as Array<LayerSpecification & { layout?: Record<string, unknown>, paint?: Record<string, unknown>, filter?: unknown }>) {
            for (const [k, v] of Object.entries(l.layout ?? {})) { collectColumns(v, columns, k === "text-field" || k === "icon-image") }
            collectColumns(l.paint, columns, false)
            // Old-form filters (["==", "column", value] and ["has", "column"]) are turned into expressions before collecting
            if (l.filter !== undefined) { collectColumns(convertFilter(l.filter as FilterSpecification), columns, false) }
        }
    } catch (e) {
        if (e instanceof UnknownColumns) { return null }
        throw e
    }
    return [...columns].sort()
}

/**
 * Columns used by the whole style (layout, paint and filter of all layers; for the warning when the columns carried in tiles are narrowed).
 * Null if there is something whose column cannot be determined, such as ["get", expr] or ["properties"] (it is unknown which column removal would hide). ["geometry-type"] and ["id"] are not columns, so they are ignored. Columns are sorted by name.
 */
export const StyleColumnsOf = (specs: readonly LayerSpecification[]): string[] | null => {
    const columns = new Set<string>()
    const ignoreNonColumns = (value: unknown): unknown =>
        Array.isArray(value)
            ? (["geometry-type", "id"].includes(value[0]) && value.length === 1 ? ["literal", null] : value.map(ignoreNonColumns))
            : value && typeof value === "object" ? mapObjectValues(value as Record<string, unknown>, ignoreNonColumns) : value
    try {
        for (const l of specs as Array<LayerSpecification & { layout?: Record<string, unknown>, paint?: Record<string, unknown>, filter?: unknown }>) {
            for (const [k, v] of Object.entries(l.layout ?? {})) { collectColumns(ignoreNonColumns(v), columns, k === "text-field" || k === "icon-image") }
            collectColumns(ignoreNonColumns(l.paint), columns, false)
            if (l.filter !== undefined) { collectColumns(ignoreNonColumns(convertFilter(l.filter as FilterSpecification)), columns, false) }
        }
    } catch (e) {
        if (e instanceof UnknownColumns) { return null }
        throw e
    }
    return [...columns].sort()
}
const mapObjectValues = (o: Record<string, unknown>, f: (v: unknown) => unknown): Record<string, unknown> =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]))

/** Whether it can be drawn with the point layer (the layer's label_columns in tile-server have every column the text uses) */
export const CanUseLabelPoints = (specs: readonly LayerSpecification[], labelColumns: readonly string[] | null | undefined): boolean => {
    const used = LabelColumnsOf(specs)
    return !!used && !!labelColumns && used.every(c => labelColumns.includes(c))
}

/**
 * Splits a symbol that does not follow a line into two: the original layer gets "excluding polygons" added (labels of points and lines stay), and right after it a point layer (labelSourceLayer)
 * with the same content is drawn (id is `<id>:label`, filter is unchanged). Other layers and the order are unchanged.
 * A symbol that uses ["geometry-type"] makes LabelColumnsOf return null, so it never reaches here (geometry-type of a point is Point, and a condition that selects polygons does not match).
 */
export const SplitPolygonLabels = <T extends LayerSpecification | Omit<LayerSpecification, "source">>(specs: readonly T[], labelSourceLayer: string): T[] =>
    specs.flatMap(spec => {
        const l = spec as LayerSpecification
        if (!isPointSymbol(l)) { return [spec] }
        const original = (l as { filter?: FilterSpecification }).filter
        const notPolygon = ["!", ["in", ["geometry-type"], ["literal", POLYGON_TYPES]]] as FilterSpecification
        const filter = original === undefined ? notPolygon : ["all", convertFilter(original), notPolygon] as FilterSpecification
        return [
            { ...spec, filter } as T,
            { ...spec, id: `${l.id}${LABEL_LAYER_SUFFIX}`, "source-layer": labelSourceLayer } as T,
        ]
    })
