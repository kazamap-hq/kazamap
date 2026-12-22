// The kazamap style format. Used by both the web UI and the API.

// The format itself (names, normalization, conversion, validation) is the package @kazamap/style; what is about kazamap's own tiles stays here
export * from "@kazamap/style"
export { OverviewHeatmapOf, StyleMinzoom } from "./overview"
export { CanUseLabelPoints, IsLabelPointLayer, LABEL_LAYER_SUFFIX, LabelColumnsOf, LabelSourceLayerOf, SplitPolygonLabels, StyleColumnsOf } from "./labels"
export type { OverviewHeatmap, OverviewHeatmapLevel, OverviewLevelSource } from "./overview"
// The style-spec definitions in use (api and webui import them from here so they never load different versions of style-spec)
export { latest } from "@maplibre/maplibre-gl-style-spec"
// Style-spec functions used by the style editor in the web UI (color parsing, color interpolation for palettes, expression check, formatting); not reimplemented here
export { Color, format, interpolates, isExpression } from "@maplibre/maplibre-gl-style-spec"
// Validation of exported styles (export/maplibre.ts and golden tests)
export { validateStyleMin } from "@maplibre/maplibre-gl-style-spec"
export type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
