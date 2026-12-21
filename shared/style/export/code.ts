// Code samples that load an exported style in Flutter and React Native.
// Every SDK reads style JSON as is, so the exported style (platform: "native" maplibre-json for MapLibre SDKs, mapbox-json for Mapbox SDKs)
// is embedded in the code (or put in a separate file) and the widget/component that loads it is written in a few lines. No per-SDK addLayer code is generated.
//
// - The SDK choice and syntax were verified per SDK; the verified versions are in CODE_SDKS
// - Comment text comes from the core in English (CODE_TEXTS). If a language pack has a translation in texts[locale].styleExportCode, that language is used
// - The style is embedded (Dart as r'''...''', TSX as an object literal) or put in a separate file (an asset for Flutter, a neighboring JSON for RN).
//   When embedded, ' in the JSON becomes \u0027 (the same value as JSON; so it does not close Dart's ''')
// - The style's viewpoint (center / zoom / bearing / pitch) is also written as the SDK's initial camera if chosen (written by default)
// - The Mapbox access token is a placeholder (no value is written)

import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import { TextPlaceholders, TextsFor } from "../../plugin/registry"
import { type MapboxStyle, BuildMapboxStyle } from "./mapbox"
import { BuildMaplibreStyle } from "./maplibre"
import type { ExportOptions, ExportResult, ExportTarget } from "./types"

export type CodeSdk = "maplibre_gl" | "maplibre" | "mapbox_maps_flutter" | "maplibre_react_native" | "rnmapbox"

export interface CodeSdkInfo {
    framework: "flutter" | "react_native"
    /** The style to embed (MapLibre Native: native of maplibre-json; Mapbox: mapbox-json) */
    platform: "native" | "mapbox"
    language: "dart" | "tsx"
    /** Package name and the verified version */
    package: string
    version: string
    /** The native SDK inside (written in the comment) */
    engine: string
}

export const CODE_SDKS: Record<CodeSdk, CodeSdkInfo> = {
    maplibre_gl: { framework: "flutter", platform: "native", language: "dart", package: "maplibre_gl", version: "0.27.1", engine: "MapLibre Native Android 13.5.0 / iOS 6.28.0" },
    maplibre: { framework: "flutter", platform: "native", language: "dart", package: "maplibre", version: "0.3.6", engine: "MapLibre Native; Dart 3.12 / Flutter 3.44+" },
    mapbox_maps_flutter: { framework: "flutter", platform: "mapbox", language: "dart", package: "mapbox_maps_flutter", version: "3.33.0", engine: "Mapbox Maps SDK v11" },
    maplibre_react_native: { framework: "react_native", platform: "native", language: "tsx", package: "@maplibre/maplibre-react-native", version: "11.5.0", engine: "MapLibre Native Android 13.6.1 / iOS 6.31.0" },
    rnmapbox: { framework: "react_native", platform: "mapbox", language: "tsx", package: "@rnmapbox/maps", version: "10.3.11", engine: "Mapbox Maps SDK 11.23.1" },
}

/**
 * Comment text of the code samples (the core is English). A language pack's texts[locale].styleExportCode overrides it with the same keys (the {...} placeholders must match;
 * checked by the contract test harness and the golden test style_export). carto_* are the comments of the CartoCSS .mss (cartocss.ts)
 */
export const CODE_TEXTS = {
    title: "kazamap style export: {name}",
    title_unnamed: "kazamap style export",
    headers: "Request headers (e.g. auth in front of the tile server): {api}",
    no_headers: "This package has no API for request headers (use maplibre_gl if the tiles need them).",
    style_inline: "The exported style ({kind} style JSON). It can also be put in a separate file.",
    style_file: "The exported style ({kind} style JSON) is in {file}.",
    flutter_asset: "Put {file} in the app and list it under flutter: assets: in pubspec.yaml.",
    rn_file: "Put {file} next to this file.",
    token_setup: "Call once before runApp (the access token is not included in the export).",
    token: "The access token is not included in the export.",
    older: "Older versions: {code}",
    rn_v10: "v10: {code}",
    carto_title: "{name}: exported from kazamap as CartoCSS (a lossy approximation of the MapLibre style). Mapnik {version}",
    carto_sublayer: "{name} · sublayer {n} ({id})",
    carto_dropped: "Dropped {property}: {value}",
    carto_filter_removed: "Removed from the filter (more features are drawn): {filter}",
} as const

export type CodeTextKey = keyof typeof CODE_TEXTS

/** Placeholders in a text ({name} etc.; returned sorted) */
export const CodeTextPlaceholders = TextPlaceholders

/** The texts for a locale (only the language pack translations whose keys exist in the core and whose placeholders match; English otherwise) */
export const CodeTextsFor = (locale: string | null | undefined): Record<CodeTextKey, string> => TextsFor(CODE_TEXTS, locale, t => t.styleExportCode)

export interface CodeOptions {
    /** Language of the comments (the locale of a language pack's texts; English if omitted or untranslated) */
    locale?: string | null
    /** Put the style JSON in a separate file (the code reads it from an asset or a neighboring file) */
    styleFile?: boolean
    /** Also write the style's viewpoint as the SDK's initial camera (only if the style has a center; written if omitted) */
    camera?: boolean
}

export interface CodeSample {
    code: string
    /** With styleFile: the name of the file in the app (Flutter: under assets/) and its contents */
    style: { file: string, json: string } | null
}

/** Names when put in a separate file */
const FLUTTER_STYLE_FILE = "assets/kazamap_style.json"
const RN_STYLE_FILE = "kazamap_style.json"
const TOKEN_PLACEHOLDER = "<YOUR_MAPBOX_ACCESS_TOKEN>"
const INDENT = 2

interface View {
    center: [number, number]
    zoom: number
    bearing: number
    pitch: number
}

/** The style's viewpoint (none if there is no center; the rest default to the spec's) */
const viewOf = (style: Record<string, unknown>): View | null => {
    const c = style.center
    if (!Array.isArray(c) || c.length < 2 || !c.every(v => typeof v === "number")) { return null }
    const num = (v: unknown, d: number) => typeof v === "number" ? v : d
    return { center: [c[0], c[1]], zoom: num(style.zoom, 0), bearing: num(style.bearing, 0), pitch: num(style.pitch, 0) }
}

/** The JSON to embed (' becomes \u0027: the same value in JSON, and it does not close Dart's r'''...''') */
const inlineJson = (style: object) => JSON.stringify(style, null, INDENT).replace(/'/g, "\\u0027")

/** A string for one comment line (control characters such as newlines become spaces) */
const commentText = (s: unknown) => typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").trim() : ""

const fill = (text: string, params: Record<string, string>) => text.replace(/\{(\w+)\}/g, (m, k: string) => params[k] ?? m)
/** Fills placeholders in a text (cartocss.ts uses it too) */
export const FillCodeText = fill

/** What the code writers use */
interface Ctx {
    style: Record<string, unknown>
    /** The viewpoint to write (null if none) */
    view: View | null
    /** Whether to use a separate file */
    file: boolean
    t: Record<CodeTextKey, string>
    /** The style kind (for comments) */
    kind: string
}

const header = (sdk: CodeSdk, ctx: Ctx, extra: string[]): string => {
    const info = CODE_SDKS[sdk]
    const name = commentText(ctx.style.name)
    return [
        name ? fill(ctx.t.title, { name }) : ctx.t.title_unnamed,
        `${info.package} ${info.version} (${info.engine})`,
        ...extra,
    ].map(l => `// ${l}`).join("\n")
}

/** A Dart number (integers as is; an int literal is fine for a double argument) */
const n = (v: number) => String(v)

const dartWidget = (body: string[]) => [
    "class KazamapMap extends StatelessWidget {",
    "  const KazamapMap({super.key});",
    "",
    "  @override",
    "  Widget build(BuildContext context) {",
    ...body,
    "  }",
    "}",
].join("\n")

/** The Flutter style constant (embedded, the asset path, or a Future that loads the asset) */
const dartStyle = (ctx: Ctx, asset: "path" | "load") => {
    if (!ctx.file) {
        return [`/// ${fill(ctx.t.style_inline, { kind: ctx.kind })}`, "const kazamapStyle = r'''", inlineJson(ctx.style), "''';"].join("\n")
    }
    return [
        `/// ${fill(ctx.t.style_file, { kind: ctx.kind, file: FLUTTER_STYLE_FILE })}`,
        asset === "path" ? `const kazamapStyle = '${FLUTTER_STYLE_FILE}';` : `final kazamapStyle = rootBundle.loadString('${FLUTTER_STYLE_FILE}');`,
    ].join("\n")
}

const flutterImports = (ctx: Ctx, asset: "path" | "load", pkg: string) => [
    ...asset === "load" && ctx.file ? ["import 'package:flutter/services.dart';"] : [],
    "import 'package:flutter/widgets.dart';",
    `import 'package:${pkg}/${pkg}.dart';`,
].join("\n")

const pubspec = (sdk: CodeSdk, ctx: Ctx) => [
    `pubspec.yaml: ${CODE_SDKS[sdk].package}: ^${CODE_SDKS[sdk].version}`,
    ...ctx.file ? [fill(ctx.t.flutter_asset, { file: FLUTTER_STYLE_FILE })] : [],
]

const maplibreGl = (ctx: Ctx): string => {
    const { view } = ctx
    return [
        header("maplibre_gl", ctx, [
            ...pubspec("maplibre_gl", ctx),
            fill(ctx.t.headers, { api: "setHttpHeaders (top level) / MapLibreMapController.setCustomHeaders" }),
        ]),
        // styleString also reads asset paths (see styleString in maplibre_gl)
        flutterImports(ctx, "path", "maplibre_gl"),
        "",
        dartStyle(ctx, "path"),
        "",
        dartWidget([
            "    return MapLibreMap(",
            "      styleString: kazamapStyle,",
            ...view ? [
                "      initialCameraPosition: const CameraPosition(",
                `        target: LatLng(${n(view.center[1])}, ${n(view.center[0])}),`,
                `        zoom: ${n(view.zoom)},`,
                `        bearing: ${n(view.bearing)},`,
                `        tilt: ${n(view.pitch)},`,
                "      ),",
            ] : [],
            "    );",
        ]),
        "",
    ].join("\n")
}

const maplibreFlutter = (ctx: Ctx): string => {
    const { view } = ctx
    // initStyle takes only JSON or a URL (not an asset path), so with a separate file it is loaded first and then passed
    const map = (style: string, indent: string) => [
        `${indent}return MapLibreMap(`,
        `${indent}  options: MapOptions(`,
        `${indent}    initStyle: ${style},`,
        // The default of initZoom is 0 (the style's zoom is not used)
        ...view ? [
            `${indent}    initCenter: Geographic(lon: ${n(view.center[0])}, lat: ${n(view.center[1])}),`,
            `${indent}    initZoom: ${n(view.zoom)},`,
            `${indent}    initBearing: ${n(view.bearing)},`,
            `${indent}    initPitch: ${n(view.pitch)},`,
        ] : [],
        `${indent}  ),`,
        `${indent});`,
    ]
    return [
        header("maplibre", ctx, [...pubspec("maplibre", ctx), ctx.t.no_headers]),
        flutterImports(ctx, "load", "maplibre"),
        "",
        dartStyle(ctx, "load"),
        "",
        dartWidget(ctx.file ? [
            "    return FutureBuilder<String>(",
            "      future: kazamapStyle,",
            "      builder: (context, snapshot) {",
            "        final style = snapshot.data;",
            "        if (style == null) return const SizedBox.shrink();",
            ...map("style", "        "),
            "      },",
            "    );",
        ] : map("kazamapStyle", "    ")),
        "",
    ].join("\n")
}

const mapboxFlutter = (ctx: Ctx): string => {
    const { view } = ctx
    return [
        header("mapbox_maps_flutter", ctx, [
            ...pubspec("mapbox_maps_flutter", ctx),
            fill(ctx.t.headers, { api: "mapboxMap.httpService.setCustomHeadersForHost" }),
        ]),
        flutterImports(ctx, "load", "mapbox_maps_flutter"),
        "",
        `/// ${ctx.t.token_setup}`,
        `void setUpMapbox() => MapboxOptions.setAccessToken('${TOKEN_PLACEHOLDER}');`,
        "",
        dartStyle(ctx, "load"),
        "",
        dartWidget([
            "    return MapWidget(",
            `      onMapCreated: (mapboxMap) ${ctx.file ? "async " : ""}{`,
            `        // ${fill(ctx.t.older, { code: "mapboxMap.style.setStyleJSON" })}`,
            `        mapboxMap.setStyleJSON(${ctx.file ? "await kazamapStyle" : "kazamapStyle"});`,
            ...view ? [
                "        mapboxMap.setCamera(CameraOptions(",
                `          center: Point(coordinates: Position(${n(view.center[0])}, ${n(view.center[1])})),`,
                `          zoom: ${n(view.zoom)},`,
                `          bearing: ${n(view.bearing)},`,
                `          pitch: ${n(view.pitch)},`,
                "        ));",
            ] : [],
            "      },",
            "    );",
        ]),
        "",
    ].join("\n")
}

/** The RN style constant (embedded, or an import of the neighboring JSON) */
const tsxStyle = (ctx: Ctx, type: string | null) => ctx.file
    ? [`/** ${fill(ctx.t.style_file, { kind: ctx.kind, file: RN_STYLE_FILE })} */`, `import kazamapStyle from "./${RN_STYLE_FILE}"`].join("\n")
    : [`/** ${fill(ctx.t.style_inline, { kind: ctx.kind })} */`, `const kazamapStyle${type ? `: ${type}` : ""} = ${inlineJson(ctx.style)}`].join("\n")

/** The RN map element (with a Camera child if there is a viewpoint) */
const tsxMap = (open: string, close: string, camera: string[] | null) => camera
    ? [`  ${open}>`, "    <Camera", ...camera.map(l => `      ${l}`), "    />", `  ${close}`]
    : [`  ${open} />`]

const maplibreReactNative = (ctx: Ctx): string => {
    const { view } = ctx
    // JSON from a separate file has widened types ("type": string), so it is passed as a string (Map also passes objects through JSON.stringify, so the result is the same)
    const mapStyle = ctx.file ? "JSON.stringify(kazamapStyle)" : "kazamapStyle"
    return [
        header("maplibre_react_native", ctx, [
            ...ctx.file ? [fill(ctx.t.rn_file, { file: RN_STYLE_FILE })] : [],
            fill(ctx.t.rn_v10, { code: "import { MapView } from \"@maplibre/maplibre-react-native\" + <MapView mapStyle={kazamapStyle} />" }),
            fill(ctx.t.headers, { api: "TransformRequestManager.addHeader({ name, value, match })" }),
        ]),
        `import { ${view ? "Camera, " : ""}Map${ctx.file ? "" : ", type MapProps"} } from "@maplibre/maplibre-react-native"`,
        "",
        tsxStyle(ctx, "Extract<MapProps[\"mapStyle\"], object>"),
        "",
        "export const KazamapMap = () => (",
        ...tsxMap(`<Map style={{ flex: 1 }} mapStyle={${mapStyle}}`, "</Map>", view ? [
            "initialViewState={{",
            `  center: [${n(view.center[0])}, ${n(view.center[1])}],`,
            `  zoom: ${n(view.zoom)},`,
            `  bearing: ${n(view.bearing)},`,
            `  pitch: ${n(view.pitch)},`,
            "}}",
        ] : null),
        ")",
        "",
    ].join("\n")
}

const rnmapbox = (ctx: Ctx): string => {
    const { view } = ctx
    return [
        header("rnmapbox", ctx, [
            ...ctx.file ? [fill(ctx.t.rn_file, { file: RN_STYLE_FILE })] : [],
            fill(ctx.t.headers, { api: "Mapbox.addCustomHeader(name, value, { urlRegexp })" }),
        ]),
        `import Mapbox, { ${view ? "Camera, " : ""}MapView } from "@rnmapbox/maps"`,
        // An import of a separate file goes with the leading imports
        ...ctx.file ? [tsxStyle(ctx, null)] : [],
        "",
        `// ${ctx.t.token}`,
        `Mapbox.setAccessToken("${TOKEN_PLACEHOLDER}")`,
        "",
        ...ctx.file ? [] : [tsxStyle(ctx, null), ""],
        "export const KazamapMap = () => (",
        ...tsxMap("<MapView style={{ flex: 1 }} styleJSON={JSON.stringify(kazamapStyle)}", "</MapView>", view ? [
            "defaultSettings={{",
            `  centerCoordinate: [${n(view.center[0])}, ${n(view.center[1])}],`,
            `  zoomLevel: ${n(view.zoom)},`,
            `  heading: ${n(view.bearing)},`,
            `  pitch: ${n(view.pitch)},`,
            "}}",
        ] : null),
        ")",
        "",
    ].join("\n")
}

const WRITERS: Record<CodeSdk, (ctx: Ctx) => string> = {
    maplibre_gl: maplibreGl,
    maplibre: maplibreFlutter,
    mapbox_maps_flutter: mapboxFlutter,
    maplibre_react_native: maplibreReactNative,
    rnmapbox,
}

/** Exported style -> a code sample that loads it in the SDK (MapLibre SDKs get the native maplibre-json; Mapbox SDKs get mapbox-json) */
export const CodeSampleOf = (sdk: CodeSdk, style: StyleSpecification | MapboxStyle, options: CodeOptions = {}): CodeSample => {
    const s = style as unknown as Record<string, unknown>
    const file = !!options.styleFile
    const ctx: Ctx = {
        style: s,
        view: options.camera === false ? null : viewOf(s),
        file,
        t: CodeTextsFor(options.locale),
        kind: CODE_SDKS[sdk].platform === "mapbox" ? "Mapbox" : "MapLibre",
    }
    const name = CODE_SDKS[sdk].framework === "flutter" ? FLUTTER_STYLE_FILE : RN_STYLE_FILE
    return { code: WRITERS[sdk](ctx), style: file ? { file: name, json: JSON.stringify(style, null, INDENT) + "\n" } : null }
}

/** Layer or map -> the SDK loading code sample plus warnings (the warnings of the embedded style as is) */
export const BuildCodeSample = (
    sdk: CodeSdk, target: ExportTarget, options: Omit<ExportOptions, "platform">, code: CodeOptions = {},
): ExportResult<CodeSample> => {
    const built = CODE_SDKS[sdk].platform === "mapbox"
        ? BuildMapboxStyle(target, options)
        : BuildMaplibreStyle(target, { ...options, platform: "native" })
    return { output: CodeSampleOf(sdk, built.output, code), issues: built.issues }
}
