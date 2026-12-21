// Builds URLs for imports from a URL. Shared by the API (fetching) and the web UI (input detection and preview). Must not depend on Node APIs.
//
// This file only decides which URL to fetch. Whether it may be fetched (SSRF protection, allow list) is decided by safe_fetch.ts of the API.
// URLs taken from a service response (a CKAN resource URL, the next link of an OGC API, and the like) go through the same check before they are fetched.

import type { IMPORT_TABLE_FORMATS, ImportTableFormat } from "../types/import"

/** File kinds of URL imports. The set may change, so check it with includes */
export const URL_SERVICES = ["file", "google_sheets", "ckan", "arcgis_feature_server", "wfs", "ogc_api_features"] as const
export type UrlService = (typeof URL_SERVICES)[number]

/** Feature services (follow the pages and combine them into one GeoJSON, or several files for WFS GML) */
export const URL_FEATURE_SERVICES: UrlService[] = ["arcgis_feature_server", "wfs", "ogc_api_features"]
/** Services that return one file (rasters too) */
export const URL_FILE_SERVICES: UrlService[] = ["file", "google_sheets", "ckan"]
/** Services that need source.resource of the Plan (the target inside the service) */
export const URL_RESOURCE_SERVICES: UrlService[] = ["ckan", "arcgis_feature_server", "wfs", "ogc_api_features"]

/** Maximum length of a URL (stored in the Plan) */
export const URL_MAX_LENGTH = 4096

const parse = (raw: string): URL | null => {
    try {
        const u = new URL(raw.trim())
        return ["http:", "https:"].includes(u.protocol) ? u : null
    } catch {
        return null
    }
}

/** Guesses the service from the input URL (the user can change it on the screen) */
export const GuessUrlService = (raw: string): UrlService => {
    const u = parse(raw)
    if (!u) { return "file" }
    if (u.hostname === "docs.google.com" && u.pathname.startsWith("/spreadsheets/d/")) { return "google_sheets" }
    if (/\/(FeatureServer|MapServer)(\/\d+)?\/?$/i.test(u.pathname)) { return "arcgis_feature_server" }
    if (/(^|&)service=wfs(&|$)/i.test(u.search.slice(1)) || /\/wfs\/?$/i.test(u.pathname)) { return "wfs" }
    if (/\/collections(\/[^/]+)?(\/items)?\/?$/.test(u.pathname)) { return "ogc_api_features" }
    if (/\/dataset\/[^/]+/.test(u.pathname)) { return "ckan" }
    return "file"
}

// ------------------------------------------------------------------ File name and format

/** Import format to the extension used when saving (DuckDB / GDAL decide how to read by extension; for a zip the contents are looked at) */
const IMPORT_FORMAT_EXTENSIONS: Record<(typeof IMPORT_TABLE_FORMATS)[number], string> = {
    csv: ".csv",
    tsv: ".tsv",
    xlsx: ".xlsx",
    json: ".json",
    parquet: ".parquet",
    geojson: ".geojson",
    topojson: ".topojson",
    shapefile: ".zip",
    gpkg: ".gpkg",
    kml: ".kml",
    kmz: ".kmz",
    gpx: ".gpx",
    flatgeobuf: ".fgb",
    gml: ".gml",
    dxf: ".dxf",
    filegdb: ".zip",
    geoparquet: ".parquet",
}

/**
 * Format to the extension used when saving. The reader of a region pack (Basic Map Information (Kiban Chizu Joho)) is a downloaded zip (fetching a single .xml by URL is not expected:
 * Basic Map Information requires a login, so it is not fetched).
 */
export const ImportFormatExtension = (format: ImportTableFormat): string =>
    (IMPORT_FORMAT_EXTENSIONS as Record<string, string>)[format] ?? ".zip"

/** Content-Type to extension (when neither the URL nor the headers have a file name) */
const CONTENT_TYPE_EXTENSIONS: [RegExp, string][] = [
    [/^text\/csv\b/i, ".csv"],
    [/^text\/tab-separated-values\b/i, ".tsv"],
    [/^application\/(geo\+json|vnd\.geo\+json)\b/i, ".geojson"],
    [/^application\/json\b.*geojson/i, ".geojson"],
    [/^application\/json\b/i, ".json"],
    [/^application\/(zip|x-zip-compressed)\b/i, ".zip"],
    [/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet\b/i, ".xlsx"],
    [/^application\/(vnd\.google-earth\.kml\+xml)\b/i, ".kml"],
    [/^application\/(vnd\.google-earth\.kmz)\b/i, ".kmz"],
    [/^application\/geopackage\+sqlite3\b/i, ".gpkg"],
    [/^application\/(gml\+xml|vnd\.ogc\.gml)\b/i, ".gml"],
    [/^application\/(x-)?parquet\b/i, ".parquet"],
    [/^image\/tiff\b/i, ".tif"],
]

/** filename of Content-Disposition (filename* is preferred) */
const dispositionFilename = (disposition: string | null): string | null => {
    if (!disposition) { return null }
    const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(disposition)
    if (star) {
        try { return decodeURIComponent(star[2].trim().replace(/^"|"$/g, "")) } catch { /* fall through to the next form */ }
    }
    const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(disposition)
    return plain ? (plain[2] ?? plain[1]).trim() : null
}

/**
 * Name of the fetched file (used for display and format guessing; the server never uses it as a path).
 * Content-Disposition, then the last part of the URL, then "download". If there is no extension, one is added from Content-Type.
 */
export const UrlFilename = (url: string, contentType: string | null = null, disposition: string | null = null): string => {
    let name = dispositionFilename(disposition)
    if (!name) {
        const u = parse(url)
        const last = u?.pathname.split("/").filter(Boolean).pop() ?? ""
        try { name = decodeURIComponent(last) } catch { name = last }
    }
    name = (name || "download").replace(/[\u0000-\u001f\u007f/\\]/g, "_").slice(0, 200)
    if (!/\.[A-Za-z0-9]{1,10}$/.test(name) && contentType) {
        const ext = CONTENT_TYPE_EXTENSIONS.find(([re]) => re.test(contentType))?.[1]
        if (ext) { name += ext }
    }
    return name
}

// ------------------------------------------------------------------ Google Sheets (CSV export of a public sheet)

/**
 * Google Sheets URL to the CSV export URL. gid (the sheet) is taken from the argument, then ?gid= or #gid= of the URL.
 * A URL published "to the web" (/d/e/<id>/pub...) becomes pub?output=csv, and a sharing link (/d/<id>/edit...) becomes export?format=csv.
 * Private sheets (OAuth) are not supported yet. null if it is not a Google URL.
 */
export const GoogleSheetsCsvUrl = (raw: string, gid?: string | null): string | null => {
    const u = parse(raw)
    if (!u || u.hostname !== "docs.google.com") { return null }
    const g = gid ?? u.searchParams.get("gid") ?? new URLSearchParams(u.hash.slice(1)).get("gid")
    const sheet = g && /^\d{1,12}$/.test(g) ? g : null
    const published = /^\/spreadsheets\/d\/e\/([A-Za-z0-9_-]+)/.exec(u.pathname)
    if (published) {
        const out = new URL(`https://docs.google.com/spreadsheets/d/e/${published[1]}/pub`)
        out.searchParams.set("output", "csv")
        if (sheet) { out.searchParams.set("gid", sheet) }
        return out.toString()
    }
    const shared = /^\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(u.pathname)
    if (!shared) { return null }
    const out = new URL(`https://docs.google.com/spreadsheets/d/${shared[1]}/export`)
    out.searchParams.set("format", "csv")
    if (sheet) { out.searchParams.set("gid", sheet) }
    return out.toString()
}

// ------------------------------------------------------------------ CKAN (G-Spatial Information Center, open data catalogs of local governments)

export interface CkanLocation {
    /** Entrance of the Action API (ends with "/api/3/action/") */
    api: string
    /** Name or id of the dataset */
    dataset: string
    /** The resource, if the URL contains one (.../dataset/<d>/resource/<id>) */
    resource: string | null
}

/** Dataset URL (https://.../dataset/<name>[/resource/<id>]) to the API entrance. The site may be under a path such as /ckan */
export const CkanLocationOf = (raw: string): CkanLocation | null => {
    const u = parse(raw)
    if (!u) { return null }
    const m = /^(.*?)\/dataset\/([^/]+)(?:\/resource\/([^/]+))?/.exec(u.pathname)
    if (!m) { return null }
    const decode = (s: string) => { try { return decodeURIComponent(s) } catch { return s } }
    return { api: `${u.origin}${m[1]}/api/3/action/`, dataset: decode(m[2]), resource: m[3] ? decode(m[3]) : null }
}

export const CkanPackageShowUrl = (loc: CkanLocation) => `${loc.api}package_show?id=${encodeURIComponent(loc.dataset)}`

// ------------------------------------------------------------------ ArcGIS FeatureServer / MapServer

export interface ArcGISLocation {
    /** .../FeatureServer (the query string is dropped. Only public services: tokens are not handled) */
    root: string
    /** The layer number, if the URL contains one */
    layer: string | null
}

export const ArcGISLocationOf = (raw: string): ArcGISLocation | null => {
    const u = parse(raw)
    if (!u) { return null }
    const m = /^(.*\/(?:FeatureServer|MapServer))(?:\/(\d+))?\/?$/i.exec(u.pathname)
    return m ? { root: `${u.origin}${m[1]}`, layer: m[2] ?? null } : null
}

const withQuery = (base: string, params: Record<string, string | number | null | undefined>) => {
    const u = new URL(base)
    for (const [k, v] of Object.entries(params)) {
        if (v !== null && v !== undefined) { u.searchParams.set(k, String(v)) }
    }
    return u.toString()
}

/** Service information (list of layers) and layer information (maxRecordCount, whether paging works, supported formats) */
export const ArcGISInfoUrl = (loc: ArcGISLocation, layer: string | null = null) =>
    withQuery(layer === null ? loc.root : `${loc.root}/${layer}`, { f: "json" })

/** The layer number is digits only (a value of the Plan goes into the URL path) */
export const IsArcGISLayerId = (layer: string) => /^\d{1,6}$/.test(layer)

/**
 * Feature query (receives GeoJSON in EPSG:4326). Servers that support paging use offset / count,
 * and servers that do not use objectIds (all ids are fetched first with returnIdsOnly).
 */
export const ArcGISQueryUrl = (loc: ArcGISLocation, layer: string, page: { offset: number, count: number, orderBy: string | null } | { objectIds: number[] }) =>
    withQuery(`${loc.root}/${layer}/query`, {
        where: "objectIds" in page ? null : "1=1",
        outFields: "*",
        outSR: 4326,
        f: "geojson",
        ...("objectIds" in page
            ? { objectIds: page.objectIds.join(",") }
            : { resultOffset: page.offset, resultRecordCount: page.count, orderByFields: page.orderBy }),
    })

export const ArcGISIdsUrl = (loc: ArcGISLocation, layer: string) =>
    withQuery(`${loc.root}/${layer}/query`, { where: "1=1", returnIdsOnly: "true", f: "json" })

// ------------------------------------------------------------------ WFS

/** Query names used by WFS requests (removed if present in the input URL; other values such as map= of MapServer are kept) */
const WFS_PARAMS = ["service", "request", "version", "acceptversions", "typename", "typenames", "outputformat", "count", "maxfeatures", "startindex", "srsname", "resulttype", "sortby", "bbox", "filter", "propertyname"]

/** WFS entrance (the URL without request values) and the feature type name that was in the URL */
export const WfsLocationOf = (raw: string): { base: string, typeName: string | null } | null => {
    const u = parse(raw)
    if (!u) { return null }
    let typeName: string | null = null
    for (const key of [...u.searchParams.keys()]) {
        const k = key.toLowerCase()
        if (["typename", "typenames"].includes(k)) { typeName = u.searchParams.get(key) }
        if (WFS_PARAMS.includes(k)) { u.searchParams.delete(key) }
    }
    u.hash = ""
    return { base: u.toString(), typeName: typeName?.split(",")[0] || null }
}

export const WfsCapabilitiesUrl = (base: string) => withQuery(base, { service: "WFS", request: "GetCapabilities" })

/**
 * GetFeature. 2.0 uses typeNames / count / startIndex, 1.x uses typeName / maxFeatures (startIndex only when 2.0 paging is supported).
 * If outputFormat is null the default (GML) is used.
 */
export const WfsGetFeatureUrl = (base: string, p: { version: string, typeName: string, outputFormat: string | null, count?: number, startIndex?: number }) => {
    const v2 = p.version.startsWith("2.")
    return withQuery(base, {
        service: "WFS",
        version: p.version,
        request: "GetFeature",
        [v2 ? "typeNames" : "typeName"]: p.typeName,
        outputFormat: p.outputFormat,
        [v2 ? "count" : "maxFeatures"]: p.count,
        startIndex: v2 ? p.startIndex : undefined,
    })
}

/** outputFormat values that return GeoJSON (the name differs by server) */
export const IsWfsJsonFormat = (format: string) => /json/i.test(format)

// ------------------------------------------------------------------ OGC API - Features

/** OGC API entrance (the landing page, before .../collections) and the collection that was in the URL */
export const OgcApiLocationOf = (raw: string): { base: string, collection: string | null } | null => {
    const u = parse(raw)
    if (!u) { return null }
    const m = /^(.*?)\/collections(?:\/([^/]+))?/.exec(u.pathname)
    const path = (m ? m[1] : u.pathname).replace(/\/+$/, "")
    let collection: string | null = null
    if (m?.[2]) {
        try { collection = decodeURIComponent(m[2]) } catch { collection = m[2] }
    }
    return { base: `${u.origin}${path}`, collection }
}

export const OgcCollectionsUrl = (base: string) => `${base}/collections`

export const OgcItemsUrl = (base: string, collection: string, limit: number) =>
    withQuery(`${base}/collections/${encodeURIComponent(collection)}/items`, { limit })
