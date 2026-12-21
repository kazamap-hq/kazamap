// The kazamap style format. Used by both the web UI and the API.

export * from "./types"
export { JOINED_WORDS, LAYER_TYPES, ROOT_KEYS, FindStyleProperty, IsLayerType, KazaKeyOf, LayerTypeOf, NormalizeEnumValue, RootKeyOf, RootSpecNameOf, SpecNameOf, StyleNamesOf, StyleProperties, ToCamelCase } from "./names"
export type { StyleProperty } from "./names"
export { NormalizeLayer, ToMaplibreLayers, ValidateLayers } from "./layers"
export type { ToMaplibreOptions, ValidateOptions } from "./layers"
export { FontIssues, ResolveTextFont } from "./fonts"
export { RampColor, RepresentativeColor } from "./color"
export { LegendSymbolOf } from "./symbol"
export type { LegendSymbol, LegendSymbolKind } from "./symbol"
export { IsRampLiteral, ParseData, ParseZoom } from "./ramp"
export type { DataInput, DataRamp, Interpolation, RampLiteral, ZoomRamp } from "./ramp"
export { ApplyOpacity } from "./opacity"
export { OverviewHeatmapOf, StyleMinzoom } from "./overview"
export { DEFAULT_FILL_OPACITY, GeomKindOf, InitialStyle, IsGeometryType, LAYER_SIZES, LINE_TYPES, POINT_STROKE_COLOR, POINT_TYPES, POLYGON_TYPES } from "./initial"
export type { DefaultLayerOptions, GeomKind, InitialStyleOptions } from "./initial"
export { CanUseLabelPoints, IsLabelPointLayer, LABEL_LAYER_SUFFIX, LabelColumnsOf, LabelSourceLayerOf, SplitPolygonLabels, StyleColumnsOf } from "./labels"
export type { OverviewHeatmap, OverviewHeatmapLevel, OverviewLevelSource } from "./overview"
// The style-spec definitions in use (api and webui import them from here so they never load different versions of style-spec)
export { latest } from "@maplibre/maplibre-gl-style-spec"
// Style-spec functions used by the style editor in the web UI (color parsing, color interpolation for palettes, expression check, formatting); not reimplemented here
export { Color, format, interpolates, isExpression } from "@maplibre/maplibre-gl-style-spec"
// Validation of exported styles (export/maplibre.ts and golden tests)
export { validateStyleMin } from "@maplibre/maplibre-gl-style-spec"
export type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
