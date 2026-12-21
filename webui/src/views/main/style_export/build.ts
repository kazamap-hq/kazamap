import _ from "ansuko"
import { type CartoProject, type CodeSample, type CodeSdk, type ExportIssue, type ExportLayer, type ExportLayerData, CODE_SDKS, IsLayerDrawable } from "kazamap-shared/style/export"
import type { Layer, LayerDatasource, LayerPmtilesJob } from "kazamap-shared/types/layers"
import { SeedJobStatus } from "../layer/seed/api"
import { CanUseLabelPoints, LabelSourceLayerOf, ToMaplibreLayers } from "kazamap-shared/style"
import { layerStyleOf } from "../map/utils"
import type STYLE_EXPORT_EN_US from "@_src/locales/en_US/views/main/style_export"

// Non-component parts of the export dialog (./index.tsx), kept apart for Fast Refresh

/** Destination (MapLibre and Mapbox JSON, code samples that load it in Flutter and React Native, CartoCSS .mss and .mml) */
export type ExportFormat = "maplibre" | "mapbox" | "flutter" | "react_native" | "cartocss"
export const EXPORT_FORMATS: ExportFormat[] = ["maplibre", "mapbox", "flutter", "react_native", "cartocss"]

/** SDK of the code sample destination (the first in the list is the default) */
export const FORMAT_SDKS: Record<"flutter" | "react_native", CodeSdk[]> = {
    flutter: ["maplibre_gl", "maplibre", "mapbox_maps_flutter"],
    react_native: ["maplibre_react_native", "rnmapbox"],
}

/** Whether the style the destination reads is Mapbox's (the access token banner). sdk is for a code sample destination */
export const IsMapboxOutput = (format: ExportFormat, sdk: CodeSdk | null) => sdk ? CODE_SDKS[sdk].platform === "mapbox" : format === "mapbox"

/** Reader side of MapLibre (Mapbox is only mapbox) */
export type MaplibrePlatform = "web" | "native"
export const MAPLIBRE_PLATFORMS: MaplibrePlatform[] = ["web", "native"]

/**
 * Data source of a layer (Datasource of CartoCSS .mml). A table layer only when its source table is visible
 * (name null = not visible or gone: no Datasource is written and a warning is given). The geometry column of a query layer is the rebuilt name (layer.geom_column)
 */
const layerDataOf = (layer: Layer, datasource: LayerDatasource | undefined): ExportLayerData | undefined => {
    const { source } = layer
    // Column types (to match the values compared in CartoCSS selectors)
    const kinds = {
        ...datasource ? { columns: Object.fromEntries(datasource.columns.map(c => [c.name, c.kind])) } : {},
        // srs of the .mml
        ...datasource?.proj4 ? { proj4: datasource.proj4 } : {},
    }
    if (source.kind === "query") {
        // The same built SQL that is given to tile-server
        const tileSql = datasource?.sql ? { tile_sql: datasource.sql } : {}
        return { kind: "query", sql: source.sql ?? "", geom_column: layer.geom_column, srid: layer.srid, search_path: source.search_path, ...kinds, ...tileSql }
    }
    const schema = layer.table?.table_schema
    const table = layer.table?.table_name
    return schema && table ? { kind: "table", schema, table, geom_column: source.geom_column, srid: layer.srid, filter: source.filter, ...kinds } : undefined
}

/**
 * Layer (a row of GET /layers) -> layer to export. The style is the saved one (the initial style, same as the screen, if none).
 * tileUrl is for replacing the tile source (PMTiles export); datasource is the columns that go in tiles and the SQL of a query layer, for CartoCSS (GET /layers/:uid/datasource).
 * If there are zoom simplification levels, they go in overview (whether to export them is ExportOptions.overview)
 */
export const ExportLayerOf = (
    layer: Layer, fallbackColor: string, attribution: string | undefined, tileUrl?: string, datasource?: LayerDatasource,
): ExportLayer => ({
    uid: layer.uid,
    name: layer.name,
    tile_url: tileUrl ?? layer.tile_url,
    source_layer: layer.source_layer,
    style: layerStyleOf(layer, fallbackColor),
    // Area label points (same condition as the screen). Not used when based on PMTiles (the file may have been exported before the point layer was added)
    ...(!tileUrl && labelPointsOf(layer, fallbackColor) ? { label_source_layer: LabelSourceLayerOf(layer.source_layer) } : {}),
    drawable: IsLayerDrawable(layer),
    ...(attribution ? { attribution } : {}),
    data: layerDataOf(layer, datasource),
    // Zoom simplification levels (only the finished ones; colors are the layer's color, same as the screen)
    ...(layer.overview?.levels?.length && layer.overview.levels.every(l => l.ready)
        ? { overview: { levels: layer.overview.levels, color: layer.color ?? fallbackColor } }
        : {}),
})

/** Whether a point layer can place area labels (tile-server's label_columns has every column the labels use; styles that cannot be converted are not placed) */
const labelPointsOf = (layer: Layer, fallbackColor: string): boolean => {
    try {
        return CanUseLabelPoints(ToMaplibreLayers(layerStyleOf(layer, fallbackColor), { sourceId: "", sourceLayer: layer.source_layer }), layer.label_columns)
    } catch {
        return false
    }
}

/** PMTiles exports that can be the tile source (finished and served by URL; a download destination has no URL) */
export interface PmtilesSource {
    job_uid: string
    /** pmtiles://<URL> (URL is a relative /pmtiles/... or the absolute URL of a destination with base_url registered) */
    tile_url: string
    created_at: string
    min_zoom: number | null
    max_zoom: number | null
    /** Placed on the destination (S3 etc.). CORS is the destination's setting */
    external: boolean
}

export const PmtilesSourcesOf = (jobs: readonly LayerPmtilesJob[]): PmtilesSource[] => jobs.flatMap(j => {
    const url = j.job?.tile_url
    if (SeedJobStatus(j) !== "active" || !_.isString(url)) { return [] }
    const zoom = (v: unknown) => _.isNil(v) ? null : Number(v)
    return [{
        job_uid: j.job_uid,
        tile_url: `pmtiles://${url}`,
        created_at: j.created_at,
        min_zoom: zoom(j.job?.min_zoom),
        max_zoom: zoom(j.job?.max_zoom),
        external: !!j.request.destination,
    }]
})

type Locale = typeof STYLE_EXPORT_EN_US

/** Fills {key} with params (unknown ones stay as they are) */
const fill = (template: string, params: Record<string, string | number> | undefined) =>
    template.replace(/\{(\w+)\}/g, (m, key: string) => params?.[key] !== undefined ? String(params[key]) : m)

/** What a Mapbox or CartoCSS warning is about (layer, source, key) */
const detailWhat = (issue: ExportIssue): string => {
    const p = issue.params ?? {}
    return _.compact([
        issue.layer_id,
        issue.source_id ? `source ${issue.source_id}` : null,
        p.type !== undefined ? `type: ${p.type}` : null,
        issue.path?.join("."),
        p.property !== undefined && !issue.path ? String(p.property) : null,
        p.operators !== undefined ? `(${p.operators})` : null,
    ]).join(" ")
}

/** Warning text (from code and params. kind is the export unit: layer_undrawable was exported for a layer and dropped for a map) */
export const IssueText = (issue: ExportIssue, L: Locale, kind: "layer" | "map"): string => {
    const c = L.codes
    const p = issue.params
    switch (issue.code) {
        case "layer_undrawable": return c.layer_undrawable[kind]
        case "mapbox_dropped":
        case "mapbox_approximated":
        case "mapbox_converted":
        case "cartocss_dropped":
        case "cartocss_approximated":
        case "cartocss_converted":
            return fill(c[issue.code], { what: detailWhat(issue) })
        case "cartocss_note": {
            const kind = p?.kind as keyof Locale["codes"]["cartocss_note"] | undefined
            return kind && kind in c.cartocss_note ? fill(c.cartocss_note[kind], p) : issue.message
        }
        default: {
            const text = fill(c[issue.code], p)
            // Basemap font warnings carry a combined count
            return p?.count !== undefined ? text + fill(L.count, p) : text
        }
    }
}

/** Codes that also show an English explanation (reader setup, spec text and Mapbox details do not go into the Japanese text) */
export const DETAIL_CODES: ExportIssue["code"][] = [
    "protocol_kept", "spec", "mapbox_dropped", "mapbox_approximated", "mapbox_converted", "cartocss_dropped", "cartocss_approximated", "cartocss_converted",
]

/** Where a warning is from (layer name, sublayer. A font warning with no layer is the basemap's) */
export const IssueWhere = (issue: ExportIssue, L: Locale, names: ReadonlyMap<string, string>): string | null => {
    if (issue.layer_uid) {
        return _.compact([
            fill(L.where.layer, { name: names.get(issue.layer_uid) ?? issue.layer_uid }),
            issue.sublayer !== undefined ? fill(L.where.sublayer, { n: issue.sublayer + 1 }) : null,
        ]).join(" · ")
    }
    return issue.code.startsWith("font_") ? L.where.basemap : null
}

/** Download file name (characters unusable in file names and control characters become _). suffix is e.g. "maplibre.json" or "maplibre_gl.dart" */
export const ExportFileName = (name: string, suffix: string) =>
    `${[...name].map(c => /[\\/:*?"<>|]/.test(c) || c.charCodeAt(0) < 0x20 ? "_" : c).join("").trim() || "style"}.${suffix}`

/** Which one is shown when the code sample is a separate file, and for CartoCSS (for CartoCSS, code is .mss and style is .mml) */
export type ShownPart = "code" | "style"

/** What is shown (editor, copy, download). output is style for a JSON destination, CodeSample for a code sample, CartoProject for CartoCSS */
export const ShownFile = (output: unknown, format: ExportFormat, sdk: CodeSdk | null, part: ShownPart, name: string) => {
    if (format === "cartocss") {
        const project = output as CartoProject
        // .mss keeps the name the .mml reads (kazamap.mss)
        return part === "style"
            ? { text: JSON.stringify(project.mml, null, 2), language: "json" as const, fileName: ExportFileName(name, "mml"), mime: "application/json" }
            : { text: project.mss, language: "cartocss" as const, fileName: project.mss_file, mime: "text/plain" }
    }
    if (!sdk) {
        return { text: JSON.stringify(output, null, 2), language: "json" as const, fileName: ExportFileName(name, `${format}.json`), mime: "application/json" }
    }
    const sample = output as CodeSample
    if (part === "style" && sample.style) {
        // The same name the code reads (kazamap_style.json for assets/kazamap_style.json)
        return { text: sample.style.json, language: "json" as const, fileName: sample.style.file.split("/").pop()!, mime: "application/json" }
    }
    const language = CODE_SDKS[sdk].language
    return { text: sample.code, language, fileName: ExportFileName(name, `${sdk}.${language}`), mime: "text/plain" }
}

/** Download a string as a file */
export const DownloadText = (text: string, fileName: string, type: string) => {
    const url = URL.createObjectURL(new Blob([text], { type }))
    const a = document.createElement("a")
    a.href = url
    a.download = fileName
    a.click()
    URL.revokeObjectURL(url)
}
