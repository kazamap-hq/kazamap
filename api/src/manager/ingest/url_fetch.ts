import { open, rename } from "node:fs/promises"
import path from "node:path"
import { XMLParser } from "fast-xml-parser"
import {
    ArcGISIdsUrl, ArcGISInfoUrl, ArcGISLocation, ArcGISLocationOf, ArcGISQueryUrl, CkanLocationOf, CkanPackageShowUrl, GoogleSheetsCsvUrl,
    GuessUrlService, ImportFormatExtension, IsArcGISLayerId, IsWfsJsonFormat, OgcApiLocationOf, OgcCollectionsUrl, OgcItemsUrl,
    URL_FEATURE_SERVICES, UrlFilename, UrlService, WfsCapabilitiesUrl, WfsGetFeatureUrl, WfsLocationOf,
} from "kazamap-shared/ingest/url_source"
import { ImportPlan, ImportProgress, ImportUrlInspection, ImportUrlResource, ImportUrlSource } from "kazamap-shared/types/import"
import { IngestError } from "./error"
import { ContentLengthOf, FetchJson, FetchPolicy, FetchPolicyOf, ReadBody, SafeFetch, WriteBodyToFile } from "./safe_fetch"
import { SourceFile, SourceInputs } from "./source"
import { GetImportConfig } from "./store"

// Import from a URL: decides "what to fetch" per service and fetches it through safe_fetch.ts.
//   file            the file at the URL as is
//   google_sheets   the CSV export of a public sheet (GoogleSheetsCsvUrl in shared/ingest/url_source.ts)
//   ckan            looks up the resource's URL with resource_show of the Action API, then that file
//   arcgis_feature_server  pages through the layer's query as GeoJSON (outSR=4326) into one FeatureCollection
//   wfs             checks the version, GeoJSON support and paging support with GetCapabilities, then GetFeature (GeoJSON into one, GML as a file per page)
//   ogc_api_features  follows items through links with rel=next into one FeatureCollection
//
// SECURITY (SSRF, outbound HTTP): URLs inside service responses (CKAN resource URLs, next links, redirects) go through the same checks as the URL the user entered (safe_fetch.ts).
// The fetched files are written under fixed names in the import's temp directory (download.<ext>, page_<n>.gml). Names inside the URL are never used in paths.
// When changing: every request must go through SafeFetch / FetchJson of safe_fetch.ts, and every size limit (META_MAX_BYTES, PAGE_MAX_BYTES, counter.maxBytes, PAGES_MAX) must stay.

/** Limit of service information (JSON, XML) */
const META_MAX_BYTES = 16 * 1024 * 1024
/** Limit of one page of features (a page is held in memory as JSON) */
const PAGE_MAX_BYTES = 256 * 1024 * 1024
/** Number of features per page (for ArcGIS, the smaller of maxRecordCount and this) */
const PAGE_FEATURES = 1000
/** Number of sample features in the preview (the first page only) */
export const SAMPLE_FEATURES = 1000
/** Number of ids per request in ArcGIS objectIds (URL length) */
const ARCGIS_IDS_CHUNK = 500
/** Limit of the number of pages (a guard for servers whose next loops and servers that do not return a count limit; the size limit should take effect first) */
const PAGES_MAX = 100_000
/** Interval between progress reports */
const PROGRESS_INTERVAL_MS = 1000

export interface UrlFetchOptions {
    policy: FetchPolicy
    signal: AbortSignal
}

const fail = (message: string) => new IngestError("fetch_failed", message)

/** The fetch policy made from import.url in app.yaml (a mistake in allow_private_cidrs is thrown here) */
export const UrlFetchPolicy = (): FetchPolicy => FetchPolicyOf(GetImportConfig().url)

// ------------------------------------------------------------------ XML (WFS)

/**
 * The GetCapabilities XML. External entities and DTDs are not read (fast-xml-parser does not fetch external things).
 * Entity expansion is also off (processEntities: false; avoids entity blow-up from DOCTYPE), and only the basic 5 are restored by hand
 */
const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", removeNSPrefix: true, processEntities: false, parseTagValue: false })

const arr = <T>(v: T | T[] | undefined | null): T[] => v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]
const xmlText = (v: unknown): string => {
    const s = typeof v === "object" && v !== null ? String((v as Record<string, unknown>)["#text"] ?? "") : v === undefined || v === null ? "" : String(v)
    return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim()
}

interface WfsCapabilities {
    version: string
    title: string | null
    featureTypes: { name: string, title: string }[]
    outputFormats: string[]
    paging: boolean
}

const fetchWfsCapabilities = async (base: string, options: UrlFetchOptions): Promise<WfsCapabilities> => {
    const { res, url } = await SafeFetch(WfsCapabilitiesUrl(base), { ...options, accept: "application/xml, text/xml" })
    const { data } = await ReadBody(res, META_MAX_BYTES, options.signal)
    let doc: Record<string, any>
    try {
        doc = xmlParser.parse(data.toString("utf-8"))
    } catch {
        throw fail(`WFS capabilities is not XML: ${new URL(url).host}`)
    }
    const caps = doc.WFS_Capabilities
    if (!caps) {
        const exception = xmlText(doc.ExceptionReport?.Exception?.ExceptionText ?? doc.ServiceExceptionReport?.ServiceException)
        throw fail(`not a WFS${exception ? `: ${exception}` : ""}`)
    }
    const ops = arr(caps.OperationsMetadata?.Operation)
    const getFeature = ops.find((o: any) => o?.["@_name"] === "GetFeature")
    const params = [...arr(getFeature?.Parameter), ...arr(caps.OperationsMetadata?.Parameter)]
    const formatParam = params.find((p: any) => p?.["@_name"] === "outputFormat")
    const outputFormats = arr(formatParam?.AllowedValues?.Value ?? formatParam?.Value).map(xmlText).filter(Boolean)
    const constraints = [...arr(caps.OperationsMetadata?.Constraint), ...arr(getFeature?.Constraint)]
    const paging = constraints.some((c: any) => c?.["@_name"] === "ImplementsResultPaging" && xmlText(c?.DefaultValue).toUpperCase() === "TRUE")
    return {
        version: String(caps["@_version"] ?? "2.0.0"),
        title: xmlText(caps.ServiceIdentification?.Title) || null,
        featureTypes: arr(caps.FeatureTypeList?.FeatureType).map((ft: any) => ({ name: xmlText(ft?.Name), title: xmlText(ft?.Title) })).filter(ft => ft.name),
        outputFormats,
        paging,
    }
}

/** The outputFormat that returns GeoJSON ("application/json" is preferred) */
const wfsJsonFormat = (caps: WfsCapabilities) =>
    caps.outputFormats.find(f => f.toLowerCase() === "application/json") ?? caps.outputFormats.find(IsWfsJsonFormat) ?? null

// ------------------------------------------------------------------ Inspect (POST /imports/inspect)

const arcgisError = (json: any) => {
    if (json?.error) { throw fail(`ArcGIS: ${json.error.message ?? json.error.code ?? "error"}`) }
}

const inspectArcGIS = async (raw: string, options: UrlFetchOptions): Promise<ImportUrlInspection> => {
    const loc = ArcGISLocationOf(raw)
    if (!loc) { throw new IngestError("unsupported_source", "not an ArcGIS FeatureServer / MapServer URL") }
    const { json } = await FetchJson<any>(ArcGISInfoUrl(loc), { ...options, maxBytes: META_MAX_BYTES })
    arcgisError(json)
    // Whether GeoJSON can be returned is known from the layer's info (some servers do not show it in the service's supportedQueryFormats). It is checked when fetching (fetchArcGIS)
    const resources: ImportUrlResource[] = [...arr(json.layers), ...arr(json.tables)]
        .filter((l: any) => Number.isInteger(l?.id) && !arr(l?.subLayerIds).length)
        .map((l: any) => ({
            id: String(l.id),
            name: String(l.name ?? l.id),
            format: l.geometryType ? String(l.geometryType).replace(/^esriGeometry/, "") : null,
            url: null,
            size: null,
        }))
    return {
        service: "arcgis_feature_server",
        url: loc.root,
        resources,
        resource: loc.layer,
        download_url: null,
        title: String(json.serviceDescription || json.documentInfo?.Title || json.mapName || "") || null,
    }
}

const inspectCkan = async (raw: string, options: UrlFetchOptions): Promise<ImportUrlInspection> => {
    const loc = CkanLocationOf(raw)
    if (!loc) { throw new IngestError("unsupported_source", "not a CKAN dataset URL (…/dataset/<name>)") }
    const { json } = await FetchJson<any>(CkanPackageShowUrl(loc), { ...options, maxBytes: META_MAX_BYTES })
    if (!json?.success || !json.result) { throw fail(`CKAN: ${json?.error?.message ?? "package_show failed"}`) }
    const resources: ImportUrlResource[] = arr(json.result.resources).filter((r: any) => r?.id).map((r: any) => ({
        id: String(r.id),
        name: String(r.name || r.url?.split("/").pop() || r.id),
        format: r.format ? String(r.format) : null,
        url: typeof r.url === "string" && /^https?:\/\//i.test(r.url) ? r.url : null,
        size: Number.isFinite(Number(r.size)) && Number(r.size) > 0 ? Number(r.size) : null,
        unsupported: null,
    }))
    return { service: "ckan", url: raw, resources, resource: loc.resource, download_url: null, title: String(json.result.title ?? "") || null }
}

const inspectWfs = async (raw: string, options: UrlFetchOptions): Promise<ImportUrlInspection> => {
    const loc = WfsLocationOf(raw)
    if (!loc) { throw new IngestError("unsupported_source", "not a WFS URL") }
    const caps = await fetchWfsCapabilities(loc.base, options)
    return {
        service: "wfs",
        url: loc.base,
        resources: caps.featureTypes.map(ft => ({ id: ft.name, name: ft.title || ft.name, format: wfsJsonFormat(caps) ? "GeoJSON" : "GML", url: null, size: null })),
        resource: loc.typeName,
        download_url: null,
        title: caps.title,
    }
}

const inspectOgc = async (raw: string, options: UrlFetchOptions): Promise<ImportUrlInspection> => {
    const loc = OgcApiLocationOf(raw)
    if (!loc) { throw new IngestError("unsupported_source", "not an OGC API URL") }
    const { json } = await FetchJson<any>(OgcCollectionsUrl(loc.base), { ...options, maxBytes: META_MAX_BYTES })
    const resources: ImportUrlResource[] = arr(json?.collections)
        .filter((c: any) => c?.id && (c.itemType ?? "feature") === "feature")
        .map((c: any) => ({ id: String(c.id), name: String(c.title || c.id), format: null, url: null, size: null }))
    return { service: "ogc_api_features", url: loc.base, resources, resource: loc.collection, download_url: null, title: String(json?.title ?? "") || null }
}

/** Inspects what is at a URL (the list of things to choose; for file / google_sheets, the download URL). If service is null it is guessed from the URL */
export const InspectUrl = async (raw: string, service: UrlService | null, options: UrlFetchOptions): Promise<ImportUrlInspection> => {
    const s = service ?? GuessUrlService(raw)
    switch (s) {
        case "file":
            return { service: s, url: raw, resources: [], resource: null, download_url: raw, title: null }
        case "google_sheets": {
            const csv = GoogleSheetsCsvUrl(raw)
            if (!csv) { throw new IngestError("unsupported_source", "not a Google Sheets URL") }
            return { service: s, url: raw, resources: [], resource: new URL(csv).searchParams.get("gid"), download_url: csv, title: null }
        }
        case "ckan": return inspectCkan(raw, options)
        case "arcgis_feature_server": return inspectArcGIS(raw, options)
        case "wfs": return inspectWfs(raw, options)
        case "ogc_api_features": return inspectOgc(raw, options)
    }
}

// ------------------------------------------------------------------ Services that fetch one file

/** file / google_sheets / ckan: the URL of the file to fetch */
const resolveFileUrl = async (source: ImportUrlSource, options: UrlFetchOptions): Promise<string> => {
    if (source.service === "file") { return source.url }
    if (source.service === "google_sheets") {
        const csv = GoogleSheetsCsvUrl(source.url, source.resource ?? null)
        if (!csv) { throw new IngestError("unsupported_source", "not a Google Sheets URL") }
        return csv
    }
    if (source.service === "ckan") {
        const loc = CkanLocationOf(source.url)
        if (!loc || !source.resource) { throw new IngestError("unsupported_source", "CKAN needs a dataset URL and a resource") }
        const { json } = await FetchJson<any>(`${loc.api}resource_show?id=${encodeURIComponent(source.resource)}`, { ...options, maxBytes: META_MAX_BYTES })
        const url = json?.result?.url
        if (!json?.success || typeof url !== "string") { throw fail(`CKAN: ${json?.error?.message ?? "resource_show failed"}`) }
        // The resource's URL can be outside the CKAN site. Whether it may be fetched is decided by SafeFetch
        return new URL(url, loc.api).toString()
    }
    throw new IngestError("unsupported_source", `${source.service} is not a file service`)
}

/** The first 4 bytes of a zip */
const isZip = async (file: string) => {
    const fh = await open(file, "r")
    try {
        const buf = Buffer.alloc(4)
        await fh.read(buf, 0, 4, 0)
        return buf.readUInt32LE(0) === 0x04034b50
    } finally {
        await fh.close()
    }
}

// ------------------------------------------------------------------ Feature services

interface GeoJsonPage {
    type?: string
    features?: unknown[]
    crs?: unknown
    [key: string]: unknown
}

/** Where pages are received (import: written to a file / preview: collected in memory) */
interface FeatureSink {
    add(page: GeoJsonPage): Promise<void>
}

/**
 * Writes the pages to a file as one FeatureCollection (the whole is not held in memory). The crs of the first page is used
 * (WFS GeoJSON has a crs for the original coordinate system; ArcGIS and OGC API are 4326 / CRS84)
 */
class GeoJsonFileSink implements FeatureSink {
    private handle: Awaited<ReturnType<typeof open>> | null = null
    count = 0
    constructor(private readonly file: string) {}
    async add(page: GeoJsonPage) {
        if (!this.handle) {
            this.handle = await open(this.file, "w")
            await this.handle.write(`{"type":"FeatureCollection",${page.crs ? `"crs":${JSON.stringify(page.crs)},` : ""}"features":[\n`)
        }
        for (const f of arr(page.features)) {
            await this.handle.write(`${this.count > 0 ? ",\n" : ""}${JSON.stringify(f)}`)
            this.count++
        }
    }
    async close() {
        if (!this.handle) {
            this.handle = await open(this.file, "w")
            await this.handle.write(`{"type":"FeatureCollection","features":[`)
        }
        await this.handle.write("\n]}\n")
        await this.handle.close()
    }
}

class GeoJsonMemorySink implements FeatureSink {
    features: unknown[] = []
    crs: unknown = null
    async add(page: GeoJsonPage) {
        if (this.crs === null && page.crs) { this.crs = page.crs }
        this.features.push(...arr(page.features))
    }
    toBuffer() {
        return Buffer.from(JSON.stringify({ type: "FeatureCollection", ...(this.crs ? { crs: this.crs } : {}), features: this.features }))
    }
}

interface FeatureFetch {
    options: UrlFetchOptions
    /** Bytes received (the limit of the total, and progress) */
    counter: { received: number, maxBytes: number, onBytes?: () => void }
    /** Preview: only the first page (the count is SAMPLE_FEATURES) */
    sample: boolean
}

const pageJson = async (url: string, f: FeatureFetch, accept?: string): Promise<{ json: GeoJsonPage, url: string }> => {
    const remaining = f.counter.maxBytes - f.counter.received
    if (remaining <= 0) { throw fail(`too large: > ${f.counter.maxBytes} bytes`) }
    const { json, url: finalUrl, bytes } = await FetchJson<GeoJsonPage>(url, { ...f.options, maxBytes: Math.min(PAGE_MAX_BYTES, remaining), accept })
    f.counter.received += bytes
    f.counter.onBytes?.()
    if (typeof json !== "object" || json === null) { throw fail("not a GeoJSON page") }
    return { json, url: finalUrl }
}

/** ArcGIS: uses offset if paging is supported, otherwise objectIds. Returns whether there is more (cut off in the preview) */
const fetchArcGIS = async (source: ImportUrlSource, sink: FeatureSink, f: FeatureFetch): Promise<boolean> => {
    const loc = ArcGISLocationOf(source.url) as ArcGISLocation | null
    const layer = source.resource ?? ""
    if (!loc || !IsArcGISLayerId(layer)) { throw new IngestError("unsupported_source", "ArcGIS needs a FeatureServer URL and a layer id") }
    const { json: info } = await FetchJson<any>(ArcGISInfoUrl(loc, layer), { ...f.options, maxBytes: META_MAX_BYTES })
    arcgisError(info)
    if (info.supportedQueryFormats !== undefined && !/geojson/i.test(String(info.supportedQueryFormats))) {
        throw new IngestError("unsupported_source", "this ArcGIS layer cannot return GeoJSON (ArcGIS Server 10.4 or later is required)")
    }
    const max = Math.max(1, Math.min(Number(info.maxRecordCount) || PAGE_FEATURES, PAGE_FEATURES))
    const pageSize = f.sample ? Math.min(max, SAMPLE_FEATURES) : max
    if (info.advancedQueryCapabilities?.supportsPagination) {
        let offset = 0
        for (let i = 0; i < PAGES_MAX; i++) {
            const { json } = await pageJson(ArcGISQueryUrl(loc, layer, { offset, count: pageSize, orderBy: info.objectIdField ?? null }), f)
            arcgisError(json)
            const features = arr(json.features)
            await sink.add(json)
            const exceeded = !!(json.exceededTransferLimit ?? (json.properties as any)?.exceededTransferLimit)
            if (f.sample) { return exceeded || features.length >= pageSize }
            if (features.length === 0 || (!exceeded && features.length < pageSize)) { return false }
            offset += features.length
        }
        throw fail("too many pages")
    }
    const { json: ids } = await FetchJson<any>(ArcGISIdsUrl(loc, layer), { ...f.options, maxBytes: META_MAX_BYTES })
    arcgisError(ids)
    const objectIds = arr<number>(ids.objectIds).filter(n => Number.isInteger(n)).sort((a, b) => a - b)
    const chunk = Math.min(pageSize, ARCGIS_IDS_CHUNK)
    for (let i = 0; i < objectIds.length; i += chunk) {
        const { json } = await pageJson(ArcGISQueryUrl(loc, layer, { objectIds: objectIds.slice(i, i + chunk) }), f)
        arcgisError(json)
        await sink.add(json)
        if (f.sample) { return i + chunk < objectIds.length }
    }
    return false
}

/** OGC API - Features: follows items through rel=next of links */
const fetchOgc = async (source: ImportUrlSource, sink: FeatureSink, f: FeatureFetch): Promise<boolean> => {
    const loc = OgcApiLocationOf(source.url)
    if (!loc || !source.resource) { throw new IngestError("unsupported_source", "OGC API needs a collection") }
    let next: string | null = OgcItemsUrl(loc.base, source.resource, f.sample ? SAMPLE_FEATURES : PAGE_FEATURES)
    const seen = new Set<string>()
    for (let i = 0; next && i < PAGES_MAX; i++) {
        seen.add(next)
        const { json, url }: { json: GeoJsonPage, url: string } = await pageJson(next, f, "application/geo+json, application/json")
        await sink.add(json)
        const link = arr(json.links as any[]).find(l => l?.rel === "next" && typeof l.href === "string" && (!l.type || /json/i.test(l.type)))
        const href: string | null = link ? new URL(link.href, url).toString() : null
        if (f.sample) { return !!href }
        if (arr(json.features).length === 0 || !href || seen.has(href)) { return false }
        next = href
    }
    if (next) { throw fail("too many pages") }
    return false
}

/** The count of one GML page (numberReturned) and the total count (numberMatched; null if "unknown" or absent) */
const gmlCounts = async (file: string): Promise<{ returned: number | null, matched: number | null }> => {
    const fh = await open(file, "r")
    try {
        const buf = Buffer.alloc(8192)
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
        const head = buf.subarray(0, bytesRead).toString("utf-8")
        const num = (name: string) => { const m = new RegExp(`${name}="(\\d+)"`).exec(head); return m ? Number(m[1]) : null }
        return { returned: num("numberReturned"), matched: num("numberMatched") }
    } finally {
        await fh.close()
    }
}

/** The total count of a GeoJSON page (numberMatched of WFS 2.0, totalFeatures of GeoServer) */
const jsonMatched = (page: GeoJsonPage): number | null => {
    const n = Number(page.numberMatched ?? page.totalFeatures)
    return Number.isInteger(n) && n >= 0 ? n : null
}

/**
 * Whether to go to the next page. If the total count is known, up to it (continue even if the server returns fewer than count: for example a GeoServer count limit);
 * if not known, finish when fewer than count. Always finish at 0
 */
const wfsHasMore = (returned: number, start: number, matched: number | null, pageSize: number) =>
    returned > 0 && (matched !== null ? start + returned < matched : returned >= pageSize)

/**
 * WFS. GeoJSON: pages into one FeatureCollection (if paging is not possible, one response is written to a file as is).
 * GML: a file per page (read with UNION ALL BY NAME). The files written are added to files
 */
const fetchWfs = async (
    source: ImportUrlSource,
    format: "geojson" | "gml",
    f: FeatureFetch,
    out: { sink: FeatureSink | null, dir: string | null, files: string[], sampleData?: Buffer },
): Promise<boolean> => {
    const loc = WfsLocationOf(source.url)
    if (!loc || !source.resource) { throw new IngestError("unsupported_source", "WFS needs a feature type") }
    const caps = await fetchWfsCapabilities(loc.base, f.options)
    const json = wfsJsonFormat(caps)
    if (format === "geojson" && !json) { throw new IngestError("unsupported_source", "this WFS cannot return GeoJSON (use GML)") }
    const outputFormat = format === "geojson" ? json : null
    const v2 = caps.version.startsWith("2.")
    const pageSize = f.sample ? SAMPLE_FEATURES : PAGE_FEATURES
    const url = (startIndex?: number) => WfsGetFeatureUrl(loc.base, {
        version: caps.version,
        typeName: source.resource!,
        outputFormat,
        count: f.sample || (v2 && caps.paging) ? pageSize : undefined,
        startIndex,
    })
    const accept = format === "geojson" ? "application/json" : "application/xml, text/xml"
    // Preview: only the first page
    if (f.sample) {
        if (format === "geojson") {
            const { json: page } = await pageJson(url(), f, accept)
            await out.sink!.add(page)
            return wfsHasMore(arr(page.features).length, 0, jsonMatched(page), pageSize)
        }
        const { res } = await SafeFetch(url(), { ...f.options, accept })
        const { data } = await ReadBody(res, f.counter.maxBytes, f.options.signal)
        out.sampleData = data
        return true
    }
    if (!(v2 && caps.paging)) {
        // Paging is not possible: one response is written as is (even if the server's count limit cut it, that is not known, so the caller adds a note)
        const file = path.join(out.dir!, `response${ImportFormatExtension(format)}`)
        const { res } = await SafeFetch(url(), { ...f.options, accept })
        await WriteBodyToFile(res, file, f.counter, f.options.signal)
        out.files.push(file)
        return false
    }
    for (let i = 0, start = 0; i < PAGES_MAX; i++) {
        if (format === "geojson") {
            const { json: page } = await pageJson(url(start), f, accept)
            await out.sink!.add(page)
            const n = arr(page.features).length
            if (!wfsHasMore(n, start, jsonMatched(page), pageSize)) { return false }
            start += n
            continue
        }
        const file = path.join(out.dir!, `page_${i}.gml`)
        const { res } = await SafeFetch(url(start), { ...f.options, accept })
        await WriteBodyToFile(res, file, f.counter, f.options.signal)
        out.files.push(file)
        const { returned, matched } = await gmlCounts(file)
        if (returned === null || !wfsHasMore(returned, start, matched, pageSize)) { return false }
        start += returned
    }
    throw fail("too many pages")
}

// ------------------------------------------------------------------ Import (worker)

/**
 * Fetches the Plan's URL into the import's temp directory. Returns the files handed to preprocessing (source.ts).
 * The limit of the total size is import.url.max_bytes and the limit of the total time is import.url.timeout_sec
 */
export const FetchUrlSources = async (
    plan: ImportPlan,
    workDir: string,
    options: { signal: AbortSignal, progress: (p: ImportProgress) => void },
): Promise<SourceFile[]> => {
    const source = plan.source
    if (source.type !== "url") { throw new IngestError("invalid_plan", "url source required") }
    const config = GetImportConfig().url
    // Even if it was stopped, or the rules changed, after being accepted, it is decided by the settings just before fetching
    if (!config.enabled) { throw new IngestError("url_fetch_disabled") }
    const policy = FetchPolicyOf(config)
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(config.timeout_ms)])
    const fetchOptions: UrlFetchOptions = { policy, signal }
    let total: number | null = null
    let last = 0
    const counter = { received: 0, maxBytes: config.max_bytes, onBytes: () => report() }
    const report = (force = false) => {
        if (!force && Date.now() - last < PROGRESS_INTERVAL_MS) { return }
        last = Date.now()
        options.progress({ stage: "downloading", processed_rows: null, total_rows: null, processed_bytes: counter.received, total_bytes: total })
    }
    report(true)

    if (URL_FEATURE_SERVICES.includes(source.service)) {
        if (plan.kind !== "table" || !["geojson", "gml"].includes(plan.format)) { throw new IngestError("invalid_plan", "feature services are geojson / gml") }
        const f: FeatureFetch = { options: fetchOptions, counter, sample: false }
        const files: string[] = []
        const geojsonFile = path.join(workDir, "download.geojson")
        const sink = plan.format === "geojson" ? new GeoJsonFileSink(geojsonFile) : null
        try {
            if (source.service === "arcgis_feature_server") {
                await fetchArcGIS(source, sink!, f)
            } else if (source.service === "ogc_api_features") {
                await fetchOgc(source, sink!, f)
            } else {
                await fetchWfs(source, plan.format as "geojson" | "gml", f, { sink, dir: workDir, files })
            }
        } finally {
            await sink?.close()
        }
        report(true)
        // For WFS that cannot page, the response is written to a file as is (the sink stays empty)
        return sink && files.length === 0 ? [{ path: geojsonFile }] : files.map(p => ({ path: p }))
    }

    const { part, zip } = await downloadFile(source, workDir, fetchOptions, counter, t => { total = t }, signal)
    report(true)
    // The extension is decided from the format (.zip if a zip: a Shapefile, a zip of CSV, a zip of GeoTIFF). Names inside the URL are not used
    const ext = zip ? ".zip"
        : plan.kind === "table" ? ImportFormatExtension(plan.format)
            : ".tif"
    const dest = path.join(workDir, `download${ext}`)
    await rename(part, dest)
    return plan.kind === "table" ? SourceInputs(plan, dest) : [{ path: dest, entry: source.entry }]
}

/** Fetches the file URL (file, google_sheets, ckan) into download.part in workDir. Also returns whether it is a zip */
const downloadFile = async (
    source: ImportUrlSource, workDir: string, fetchOptions: UrlFetchOptions, counter: Parameters<typeof WriteBodyToFile>[2], onTotal: (total: number | null) => void, signal: AbortSignal,
): Promise<{ part: string, zip: boolean }> => {
    const fileUrl = await resolveFileUrl(source, fetchOptions)
    const { res } = await SafeFetch(fileUrl, fetchOptions)
    onTotal(ContentLengthOf(res))
    const part = path.join(workDir, "download.part")
    await WriteBodyToFile(res, part, counter, signal)
    return { part, zip: await isZip(part) }
}

/**
 * A run of a whole-scenario schedule: fetches the URL's file into workDir once (not refetched per import).
 * The rules and limits are the same as the import fetch (FetchUrlSources): enabled, max_bytes, timeout_sec of import.url, and the SSRF protection of safe_fetch.ts.
 * Feature services never become a zip, so they are not accepted. Returns the fetched file (download.zip if a zip, otherwise download.bin) and its size
 */
export const FetchUrlFile = async (
    source: ImportUrlSource, workDir: string,
    options: { signal: AbortSignal, progress: (received: number, total: number | null) => void },
): Promise<{ path: string, zip: boolean, size: number }> => {
    if (URL_FEATURE_SERVICES.includes(source.service)) { throw new IngestError("invalid_plan", "feature services cannot be fetched as a file") }
    const config = GetImportConfig().url
    if (!config.enabled) { throw new IngestError("url_fetch_disabled") }
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(config.timeout_ms)])
    let total: number | null = null
    let last = 0
    const counter = {
        received: 0, maxBytes: config.max_bytes,
        onBytes: () => {
            if (Date.now() - last < PROGRESS_INTERVAL_MS) { return }
            last = Date.now()
            options.progress(counter.received, total)
        },
    }
    options.progress(0, null)
    const { part, zip } = await downloadFile(source, workDir, { policy: FetchPolicyOf(config), signal }, counter, t => { total = t }, signal)
    options.progress(counter.received, total)
    const dest = path.join(workDir, zip ? "download.zip" : "download.bin")
    await rename(part, dest)
    return { path: dest, zip, size: counter.received }
}

// ------------------------------------------------------------------ Preview sample (POST /imports/sample)

/** Line-based text (the head alone is enough for a preview) */
const LINE_FORMAT_EXTENSIONS = ["csv", "tsv", "txt", "tab", "ndjson", "jsonl"]

export interface UrlSample {
    data: Buffer
    /** The name used for display and format guessing (for feature services, <resource>.geojson / .gml) */
    filename: string
    /** Head only (cut by the limit, or only the first page) */
    truncated: boolean
    /** The original size (if known) */
    size: number | null
}

/**
 * The preview sample. One file is read up to maxBytes (line-based text is cut at the last newline and only the head is kept; other formats give preview_too_large);
 * a feature service gives the first page (SAMPLE_FEATURES features) as GeoJSON (GML if the WFS has no GeoJSON)
 */
export const FetchUrlSample = async (
    source: Pick<ImportUrlSource, "url" | "service" | "resource">,
    options: UrlFetchOptions & { maxBytes: number },
): Promise<UrlSample> => {
    const s = { type: "url" as const, ...source }
    if (URL_FEATURE_SERVICES.includes(s.service)) {
        const f: FeatureFetch = { options, counter: { received: 0, maxBytes: options.maxBytes }, sample: true }
        const name = (s.resource ?? "features").replace(/[^\p{L}\p{N}_.-]+/gu, "_").slice(0, 100) || "features"
        if (s.service === "wfs") {
            const caps = await fetchWfsCapabilities(WfsLocationOf(s.url)?.base ?? s.url, options)
            const format = wfsJsonFormat(caps) ? "geojson" : "gml"
            const sink = new GeoJsonMemorySink()
            const out: { sink: FeatureSink, dir: null, files: string[], sampleData?: Buffer } = { sink, dir: null, files: [] }
            const more = await fetchWfs(s, format, f, out)
            return { data: out.sampleData ?? sink.toBuffer(), filename: `${name}${ImportFormatExtension(format)}`, truncated: more, size: null }
        }
        const sink = new GeoJsonMemorySink()
        const more = s.service === "arcgis_feature_server" ? await fetchArcGIS(s, sink, f) : await fetchOgc(s, sink, f)
        return { data: sink.toBuffer(), filename: `${name}.geojson`, truncated: more, size: null }
    }
    const fileUrl = await resolveFileUrl(s, options)
    const { res, url } = await SafeFetch(fileUrl, options)
    const size = ContentLengthOf(res)
    let filename = UrlFilename(url, res.headers.get("content-type"), res.headers.get("content-disposition"))
    if (s.service === "google_sheets" && !/\.csv$/i.test(filename)) { filename = `${filename.replace(/\.[^.]*$/, "")}.csv` }
    const ext = /\.([^.]+)$/.exec(filename)?.[1]?.toLowerCase() ?? ""
    const { data, truncated } = await ReadBody(res, options.maxBytes, options.signal, true)
    if (!truncated) { return { data, filename, truncated: false, size } }
    if (!LINE_FORMAT_EXTENSIONS.includes(ext)) {
        throw new IngestError("preview_too_large", `${size ?? `> ${options.maxBytes}`} bytes`)
    }
    const end = data.lastIndexOf(0x0a)
    return { data: end > 0 ? data.subarray(0, end + 1) : data, filename, truncated: true, size }
}
