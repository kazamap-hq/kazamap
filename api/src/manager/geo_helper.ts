import type {
    Point,
    Polygon,
    LineString,
    MultiPoint,
    MultiPolygon,
    MultiLineString,
    Geometry,
    Feature,
    FeatureCollection,
} from "geojson"
import _ from "ansuko"
import wkx from "wkx"
import { AnyObject } from "kazamap-shared/types"

// Converters from loosely shaped input (WKB / EWKB, GeoJSON, point objects, coordinate arrays) to EWKB, WKB and GeoJSON features.
export enum GeomType {
    Auto = "auto",
    Point = "point",
    Linestring = "linestring",
    Polygon = "polygon",
    MultiPoint = "multiPoint",
    MultiLinestring = "multiLinestring",
    MultiPolygon = "multiPolygon",
}

const normalizeGeomKey = (t: string): string => t.toLowerCase().replace(/[\s_-]/g, "")

const arrayDepth = (v: unknown): number => {
    if (!Array.isArray(v)) { return 0 }
    if (v.length === 0) { return 1 }
    return 1 + arrayDepth(v[0])
}

/** Normalizes the input for one point ([1,2] / {lng,lat} / "1,2" and so on) to [lng, lat].
 * A two-element array uses toLngLatArray's two-argument form (the type declares one argument, but the implementation is variadic) */
const coordToLngLat = (v: unknown): [number, number] | null => {
    if (Array.isArray(v) && v.length === 2) {
        return (toLngLatArray as (...a: any[]) => [number, number] | null)(...(v as [any, any]))
    }
    return toLngLatArray(v as any)
}

const parsePointList = (v: unknown): [number, number][] | null => {
    if (!Array.isArray(v) || v.length === 0) { return null }
    const out: [number, number][] = []
    for (const p of v) {
        const ll = coordToLngLat(p)
        if (!ll) { return null }
        out.push(ll)
    }
    return out
}

const parseRings = (v: unknown): [number, number][][] | null => {
    if (!Array.isArray(v) || v.length === 0) { return null }
    const out: [number, number][][] = []
    for (const ring of v) {
        const r = parsePointList(ring)
        if (!r) { return null }
        out.push(r)
    }
    return out
}

/**
 * Converts an array (coordinates) to a GeoJSON Geometry.
 * - hint = Auto: picks Point(1) / LineString(2) / Polygon(3) by array depth.
 *   Multi types cannot be told from depth alone, so auto never returns them.
 * - explicit hint: builds it when the depth fits. Material for a single member given for a Multi* is wrapped
 *   as a one-member Multi*. null when it does not fit.
 */
const arrayToGeoJsonGeometry = (value: unknown[], hint: GeomType): Geometry | null => {
    if (value.length === 0) { return null }
    const depth = arrayDepth(value)

    let type = hint
    if (type === GeomType.Auto) {
        if (depth === 1) { type = GeomType.Point }
        else if (depth === 2) { type = GeomType.Linestring }
        else if (depth === 3) { type = GeomType.Polygon }
        else { return null }
    }

    switch (type) {
        case GeomType.Point: {
            if (depth !== 1) { return null }
            const ll = coordToLngLat(value)
            return ll ? { type: "Point", coordinates: ll } : null
        }
        case GeomType.Linestring: {
            if (depth !== 2) { return null }
            const r = parsePointList(value)
            return r ? { type: "LineString", coordinates: r } : null
        }
        case GeomType.Polygon: {
            if (depth === 2) {
                const r = parsePointList(value)
                return r ? { type: "Polygon", coordinates: [r] } : null
            }
            if (depth === 3) {
                const rings = parseRings(value)
                return rings ? { type: "Polygon", coordinates: rings } : null
            }
            return null
        }
        case GeomType.MultiPoint: {
            if (depth === 1) {
                const ll = coordToLngLat(value)
                return ll ? { type: "MultiPoint", coordinates: [ll] } : null
            }
            if (depth === 2) {
                const r = parsePointList(value)
                return r ? { type: "MultiPoint", coordinates: r } : null
            }
            return null
        }
        case GeomType.MultiLinestring: {
            if (depth === 2) {
                const r = parsePointList(value)
                return r ? { type: "MultiLineString", coordinates: [r] } : null
            }
            if (depth === 3) {
                const lines = parseRings(value)
                return lines ? { type: "MultiLineString", coordinates: lines } : null
            }
            return null
        }
        case GeomType.MultiPolygon: {
            if (depth === 2) {
                const r = parsePointList(value)
                return r ? { type: "MultiPolygon", coordinates: [[r]] } : null
            }
            if (depth === 3) {
                const rings = parseRings(value)
                return rings ? { type: "MultiPolygon", coordinates: [rings] } : null
            }
            if (depth === 4) {
                const polys: [number, number][][][] = []
                for (const poly of value) {
                    const rings = parseRings(poly)
                    if (!rings) { return null }
                    polys.push(rings)
                }
                return { type: "MultiPolygon", coordinates: polys }
            }
            return null
        }
    }
    return null
}

/** Unwraps a Feature / FeatureCollection and takes only the Geometry */
const extractGeometry = (g: any): any => {
    if (!g || typeof g.type !== "string") { return null }
    const t = normalizeGeomKey(g.type)
    if (t === "featurecollection") {
        const f = g.features?.[0]
        return f ? extractGeometry(f) : null
    }
    if (t === "feature") { return g.geometry ?? null }
    return g
}

/**
 * With an explicit geomType, fits a GeoJSON Geometry to the wanted type.
 * - Same type: as is.
 * - Only promotion from non-multi to the matching multi is allowed ([coordinates] makes a one-member multi).
 * - Any other mismatch: null.
 */
const coerceGeomType = (gj: any, target: GeomType): any => {
    if (target === GeomType.Auto) { return gj }
    const cur = normalizeGeomKey(gj?.type ?? "")
    const want = normalizeGeomKey(target)
    if (cur === want) { return gj }
    if (want === "multipoint" && cur === "point") {
        return { type: "MultiPoint", coordinates: [gj.coordinates] }
    }
    if (want === "multilinestring" && cur === "linestring") {
        return { type: "MultiLineString", coordinates: [gj.coordinates] }
    }
    if (want === "multipolygon" && cur === "polygon") {
        return { type: "MultiPolygon", coordinates: [gj.coordinates] }
    }
    return null
}

/**
 * Normalizes any input to a GeoJSON Geometry.
 * Accepted input and the meaning of geomType are the same as {@link toEWkb} / {@link toWkb}.
 */
const valueToGeoJsonGeometry = (
    value: unknown,
    geomType: GeomType,
): any | null => {
    if (_.isNil(value)) { return null }

    if (_.isBuffer(value)) {
        const gj = wkx.Geometry.parse(value as Buffer).toGeoJSON()
        return coerceGeomType(gj, geomType)
    }
    if (typeof value === "string") {
        const s = value.trim()
        if (!s) { return null }
        if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0) {
            const gj = wkx.Geometry.parse(Buffer.from(s, "hex")).toGeoJSON()
            return coerceGeomType(gj, geomType)
        }
        const parsed = _.parseJSON(s)
        if (!parsed) { return null }
        return valueToGeoJsonGeometry(parsed, geomType)
    }
    if (Array.isArray(value)) {
        // Arrays are built directly with the hint (depth fitting and Multi* promotion happen there)
        return arrayToGeoJsonGeometry(value, geomType)
    }
    if (typeof value === "object" && value !== null) {
        const v = value as any
        let gj: any = null
        if (typeof v.type === "string") { gj = extractGeometry(v) }
        if (!gj) {
            const ll = toLngLatArray(v)
            if (ll) { gj = { type: "Point", coordinates: ll } }
        }
        return gj ? coerceGeomType(gj, geomType) : null
    }
    return null
}

/**
 * Internal implementation of the any-input to (E)WKB converter. mode switches between WKB and EWKB.
 *
 * Accepted input:
 *   - WKB / EWKB as a Buffer or hex string
 *   - GeoJSON string / Geometry / Feature / FeatureCollection
 *   - an object for one point ({lng,lat} / {lat,lon} / {latitude,longitude} and other shapes toLngLatArray understands)
 *   - arrays:
 *       * depth 1 (= [lng,lat]) -> Point
 *       * depth 2 (= [[lng,lat], ...]) -> LineString
 *       * depth 3 (= [[[lng,lat], ...]]) -> Polygon (array of rings)
 *     Each coordinate can be anything toLngLatArray understands ([1,2] / ["1","2"] / {lng,lat} / "1,2" and so on).
 *
 * geomType:
 *   - Auto (default): picked by the rules above. Multi types cannot be detected.
 *   - explicit: null when the input does not fit that type.
 *     Non-multi input with a multi type is promoted to a one-member multi.
 *     Array input with Polygon/Multi* also accepts material of the right depth
 *     (for example, a depth-2 array + Polygon -> a single-ring Polygon, a depth-1 array + MultiPoint -> a one-point MultiPoint).
 */
const toWkbLike = (
    value: unknown,
    toHex: boolean,
    geomType: GeomType,
    mode: "wkb" | "ewkb",
): Buffer | string | null => {
    if (_.isNil(value)) { return null }
    try {
        const gj = valueToGeoJsonGeometry(value, geomType)
        if (!gj) { return null }
        const geom = wkx.Geometry.parseGeoJSON(gj as any)
        const buf = mode === "ewkb" ? geom.toEwkb() : geom.toWkb()
        return toHex ? buf.toString("hex") : buf
    } catch (e) {
        console.error(mode === "ewkb" ? "[ToEWkb]" : "[ToWkb]", "parse error", e)
        return null
    }
}

/** Converts any input to EWKB. See {@link toWkbLike} for details. */
export const toEWkb = (
    value: unknown,
    toHex: boolean = true,
    geomType: GeomType = GeomType.Auto,
): Buffer | string | null => toWkbLike(value, toHex, geomType, "ewkb")

/** Converts any input to WKB. See {@link toWkbLike} for details. */
export const toWkb = (
    value: unknown,
    toHex: boolean = true,
    geomType: GeomType = GeomType.Auto,
): Buffer | string | null => toWkbLike(value, toHex, geomType, "wkb")

/**
 * Converts any input to a GeoJSON Feature.
 * Accepted input and the meaning of geomType are the same as {@link toEWkb} / {@link toWkb}.
 * properties, when given, become Feature.properties as is ({} when omitted).
 */
export const toGeoJson = (
    value: unknown,
    properties?: AnyObject,
    geomType: GeomType = GeomType.Auto,
): Feature | null => {
    if (_.isNil(value)) { return null }
    try {
        const gj = valueToGeoJsonGeometry(value, geomType)
        if (!gj) { return null }
        return {
            type: "Feature",
            geometry: gj as Geometry,
            properties: properties ?? {},
        }
    } catch (e) {
        console.error("[ToGeoJson]", "parse error", e)
        return null
    }
}

type toLngLatArrayParams = [
    string
    | number
    | Point | Feature | FeatureCollection | Geometry
    | { lng: number, lat: number }
    | { lon: number, lat: number }
    | { latitude: number, longitude: number }
    | null | undefined
]

/**
 * Reads one point as [lng, lat] from a "lng,lat" string, a hex WKB point, GeoJSON (string or object), a {lat, lng}-style object,
 * or two numbers. Swaps the order when the values only fit as [lat, lng]. null when it cannot be read.
 */
export const toLngLatArray = (...values: toLngLatArrayParams): [lng: number, lat: number] | null => {
    if (_.isEmpty(values.notFilter(_.isNil))) { return null }
    const v = values[0]!
    let ll:number[] = []
    if (!_.isNil(_.toNumber(v)) && _.size(values) === 2) {
        ll = values.map(_.toNumber).notFilter(_.isNil) as number[]
    } else if (_.size(values) !== 1) {
        return null
    } else if (typeof v === "string") {
        if (v.includes(",")) {
            ll = v.split(",").map(_.toNumber).filter(Boolean) as number[]
        } else if (/^[0-9a-fA-F]+$/.test(v)) {
            let geom: Geometry | null = null
            try {
                geom = wkx.Geometry.parse(Buffer.from(v, "hex")).toGeoJSON() as Geometry
            } catch { }
            if (geom?.type.toLowerCase() !== "point") { return null }
            return (geom as Point).coordinates.map(_.toNumber) as [number, number] ?? null
        } else if (_.parseJSON(v)) {
            let p = _.parseJSON(v)
            if (p.type === "FeatureCollection") {
                return toLngLatArray(_.jsonStringify(_.first(p.features)) as string)
            } else if (p.type === "Feature") {
                return toLngLatArray(_.jsonStringify(p.geometry) as string)
            }
        }
    } else if (typeof v === "object") {
        if ((v as any).type) {
            switch ((v as any).type.toLoserCase()) {
                case "featurecolletion":
                    return toLngLatArray(_.first((v as any).features))
                case "feature":
                    return toLngLatArray((v as any).geometry)
                case "point":
                    return (v as Point).coordinates.map(_.toNumber) as [number, number] ?? null
                default:
                    return null
            }
        }

        let lat, lng
        if (_.has(v, "lat")) { lat = v["lat"] }
        if (_.has(v, "latitude")) { lat = v["latitude"] }
        if (_.has(v, "lng")) { lng = v["lng"] }
        if (_.has(v, "lon")) { lng = v["lon"] }
        if (_.has(v, "longitude")) { lng = v["longitude"] }
        if (_.isNil(lat) || _.isNil(lng)) { return null }
        ll = [lng, lat]
    }

    if (_.isEmpty(ll) || !Array.isArray(ll) || ll.filter(_.isNumber).length !== 2) { return null }
    if (ll[1] < -90 || ll[1] > 90 || ll[0] < -180 || ll[0] > 180) {
        if (ll[0] < -90 || ll[0] > 90 || ll[1] < -180 || ll[1] > 180) { return null }
        return ll.reverse() as [number,number]
    }
    return ll as [number,number]
}