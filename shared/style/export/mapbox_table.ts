// The mapbox-json mapping table (hand-written). It holds only what MapLibre has and Mapbox lacks, or writes differently.
// When the MapLibre spec is upgraded, omissions are caught by api/tools/check_mapbox_table.ts (it compares MapLibre's latest.json
// with v8.json of the ISC-licensed @mapbox/mapbox-gl-style-spec 13.28.0). Mapbox 14.x has its own license, so it is not used.
//
// - drop: dropped with a warning (mapbox_dropped)
// - convert: converted to Mapbox's form (mapbox.ts; info if the meaning is the same, warning if only close)
// - constant: Mapbox does not accept feature values here (data-constant). An expression that reads feature values is dropped with a warning

export type MapboxRule = "drop" | "convert" | "constant"

export const MAPBOX_TABLE = {
    /** Top level of a style */
    root: {
        centerAltitude: "drop",
        roll: "drop",
        state: "drop",
        "font-faces": "drop",
        // MapLibre's sky is mapped to Mapbox's fog as an approximation (the roles of the colors do not fully correspond)
        sky: "convert",
        // An array (several sprites) does not exist in Mapbox. Make it one
        sprite: "convert",
        // MapLibre has { type }, Mapbox has { name }
        projection: "convert",
    },
    /** Layer types (a layer of such a type is dropped) */
    layerTypes: ["color-relief"],
    /** Layer properties (<layer type>.<property>) */
    properties: {
        "symbol.icon-overlap": "convert",
        "symbol.text-overlap": "convert",
        "symbol.icon-padding": "convert",
        "symbol.text-rotation-alignment": "convert",
        "symbol.text-variable-anchor-offset": "drop",
        "line.line-miter-limit": "constant",
        "line.line-round-limit": "constant",
        "raster.resampling": "convert",
        "hillshade.resampling": "drop",
        "hillshade.hillshade-method": "drop",
        "hillshade.hillshade-illumination-altitude": "drop",
        "hillshade.hillshade-illumination-direction": "convert",
        "hillshade.hillshade-shadow-color": "convert",
        "hillshade.hillshade-highlight-color": "convert",
    },
    /** Expression operators (properties and filters that use them are dropped) */
    operators: ["global-state", "elevation", "join"],
    /** Source settings (<source type>.<key>) */
    sources: {
        // mvt (the default): the key is only removed. mlt cannot be read by Mapbox, so the whole source is dropped
        "vector.encoding": "convert",
        // custom does not exist in Mapbox, so the whole source is dropped
        "raster-dem.encoding": "convert",
        "raster-dem.redFactor": "drop",
        "raster-dem.greenFactor": "drop",
        "raster-dem.blueFactor": "drop",
        "raster-dem.baseShift": "drop",
    },
    /**
     * Not in v8.json of 13.28.0 but present in later Mapbox versions (excluded by the check script).
     * Not dropped on export
     */
    mapboxLater: {
        operators: ["split"],
    },
} as const satisfies {
    root: Record<string, MapboxRule>
    layerTypes: readonly string[]
    properties: Record<string, MapboxRule>
    operators: readonly string[]
    sources: Record<string, MapboxRule>
    mapboxLater: { operators: readonly string[] }
}
