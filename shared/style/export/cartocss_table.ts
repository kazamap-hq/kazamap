// Mapping table for CartoCSS: MapLibre layer types and properties -> Mapnik symbolizer properties. Written by hand, common to Mapnik 3.0.22 and 4.2 (the 4 properties added in 4.x are not used).
// The golden test (style_export) checks names, types, enums and whether expressions are accepted against mapnik-reference's reference.json (3.0.22 and 4.2.0).
// Properties not in the table are dropped with a warning (SILENT ones are meaningless for Mapnik's 2D rendering, so they are dropped silently)

import type { StyleLayerType } from "@kazamap/style"

/** Target Mapnik version (the default is 3.0.22, which carto 1.2.0 can verify down to the XML) */
export type MapnikVersion = "3.0.22" | "4.2.0"
export const MAPNIK_VERSIONS: readonly MapnikVersion[] = ["3.0.22", "4.2.0"]

/**
 * How a Mapnik value is written (the type in reference.json; keyword is an enum, fonts is the list of fonts for text-face-name, functions is geometry-transform)
 */
export type CartoType = "color" | "float" | "unsigned" | "boolean" | "keyword" | "numbers" | "functions" | "fonts"

export interface CartoProperty {
    /** CartoCSS name */
    css: string
    /** MapLibre spec name (either paint or layout) */
    from: string
    type: CartoType
    /** Other MapLibre properties to read (e.g. text-size for em -> px). Their values are passed as the second argument of convert, in the same order */
    uses?: readonly string[]
    /**
     * Evaluated value (a spec Color for colors, a string for enums) -> Mapnik value. undefined: not written (meaningless in that case);
     * null: cannot be written (dropped with a warning)
     */
    convert?: (value: unknown, uses: readonly unknown[]) => unknown
    /**
     * Data interpolate can be written as a linear Mapnik expression ([column] * a + b). Numeric properties without convert can.
     * With convert, set true only if convert is linear
     */
    linear?: boolean
    /** Write MapLibre's default even if not written (it differs from Mapnik's, or a symbolizer needs it to be created) */
    always?: boolean
    /** A notice that the form was changed (English; cartocss_converted is info, cartocss_approximated if level: warning) */
    note?: string
    level?: "info" | "warning"
}

export interface CartoLayerRule {
    properties: readonly CartoProperty[]
    /** Always written (reproduces MapLibre's fixed behavior in Mapnik) */
    constants?: Readonly<Record<string, string>>
}

/** A move [x, y] -> geometry-transform (not written if 0) */
const translate = (v: unknown) => {
    if (!Array.isArray(v) || v.length !== 2 || !v.every(n => typeof n === "number")) { return null }
    return v[0] === 0 && v[1] === 0 ? undefined : `translate(${v[0]}, ${v[1]})`
}
const numberOr = (v: unknown, fallback: number) => typeof v === "number" ? v : fallback
/** em -> px (multiplied by text-size) */
const em = (v: unknown, [size]: readonly unknown[]) => typeof v === "number" ? v * numberOr(size, 16) : null

/**
 * text-anchor -> horizontal-alignment / vertical-alignment. MapLibre says which part of the text sits on the point, Mapnik says which side of the point it goes on, so they are opposite
 * (left = the left edge of the text on the point = placed to the right of the point)
 */
const ANCHOR: Readonly<Record<string, [string, string]>> = {
    "center": ["middle", "middle"],
    "left": ["right", "middle"],
    "right": ["left", "middle"],
    "top": ["middle", "bottom"],
    "bottom": ["middle", "top"],
    "top-left": ["right", "bottom"],
    "top-right": ["left", "bottom"],
    "bottom-left": ["right", "top"],
    "bottom-right": ["left", "top"],
}

/** Whether symbol-placement is line (to tell text-spacing and text-wrap-width apart) */
const isLine = (placement: unknown) => placement === "line" || placement === "line-center"

export const CARTO_TABLE: {
    layers: Partial<Record<StyleLayerType, CartoLayerRule>>
    /** Meaningless for Mapnik's 2D rendering, so dropped silently (pitch, rotation reference, translate reference, z order, optional) */
    silent: ReadonlySet<string>
} = {
    layers: {
        fill: {
            properties: [
                { css: "polygon-fill", from: "fill-color", type: "color", always: true },
                { css: "polygon-opacity", from: "fill-opacity", type: "float" },
                { css: "polygon-geometry-transform", from: "fill-translate", type: "functions", convert: translate },
                // MapLibre draws a 1px edge if fill-outline-color is set (when fill-antialias is true). Approximated with a line on the same attachment
                {
                    css: "line-color", from: "fill-outline-color", type: "color", level: "warning",
                    note: "fill-outline-color is drawn as a 1px line (line-color / line-width: 1)",
                },
                { css: "line-width", from: "fill-outline-color", type: "float", convert: () => 1 },
            ],
        },
        line: {
            properties: [
                { css: "line-color", from: "line-color", type: "color" },
                { css: "line-width", from: "line-width", type: "float" },
                { css: "line-opacity", from: "line-opacity", type: "float" },
                { css: "line-join", from: "line-join", type: "keyword" },
                { css: "line-cap", from: "line-cap", type: "keyword" },
                { css: "line-miterlimit", from: "line-miter-limit", type: "float" },
                // Mapnik: positive is left of the direction of travel; MapLibre: positive is right
                { css: "line-offset", from: "line-offset", type: "float", convert: v => typeof v === "number" ? -v : null, linear: true, note: "line-offset: the sign is reversed (Mapnik: positive is left)" },
                // MapLibre dashes are multiples of the line width; Mapnik's are px
                {
                    css: "line-dasharray", from: "line-dasharray", type: "numbers", uses: ["line-width"],
                    convert: (v, [width]) => Array.isArray(v) && v.every(n => typeof n === "number") ? v.map(n => n * numberOr(width, 1)) : null,
                    note: "line-dasharray: multiplied by line-width (Mapnik takes pixels)",
                },
                { css: "line-geometry-transform", from: "line-translate", type: "functions", convert: translate },
            ],
        },
        circle: {
            properties: [
                { css: "marker-fill", from: "circle-color", type: "color", always: true },
                { css: "marker-fill-opacity", from: "circle-opacity", type: "float" },
                // radius -> diameter
                { css: "marker-width", from: "circle-radius", type: "float", convert: v => typeof v === "number" ? v * 2 : null, linear: true, always: true, note: "circle-radius → marker-width / marker-height (diameter)" },
                { css: "marker-height", from: "circle-radius", type: "float", convert: v => typeof v === "number" ? v * 2 : null, linear: true, always: true },
                // Mapnik's default is 0.5 (MapLibre's is 0)
                { css: "marker-line-width", from: "circle-stroke-width", type: "float", always: true },
                { css: "marker-line-color", from: "circle-stroke-color", type: "color" },
                { css: "marker-line-opacity", from: "circle-stroke-opacity", type: "float" },
                { css: "marker-geometry-transform", from: "circle-translate", type: "functions", convert: translate },
            ],
            // A MapLibre circle does not disappear when it collides with others (round is the default marker-type, which is deprecated in carto 1.2.0)
            constants: { "marker-allow-overlap": "true", "marker-ignore-placement": "true" },
        },
        // Building extrusion is approximated with Mapnik building. The height (m -> px) is heightCases in cartocss.ts (divided by the ground resolution per zoom)
        "fill-extrusion": {
            properties: [
                { css: "building-fill", from: "fill-extrusion-color", type: "color", always: true },
                { css: "building-fill-opacity", from: "fill-extrusion-opacity", type: "float" },
            ],
        },
        // symbol is text only (icons are dropped because they need a sprite). text-field becomes text-name via textNameOf in cartocss.ts
        symbol: {
            properties: [
                { css: "text-face-name", from: "text-font", type: "fonts", always: true },
                { css: "text-size", from: "text-size", type: "float", always: true },
                { css: "text-fill", from: "text-color", type: "color" },
                { css: "text-opacity", from: "text-opacity", type: "float" },
                { css: "text-halo-fill", from: "text-halo-color", type: "color" },
                { css: "text-halo-radius", from: "text-halo-width", type: "float" },
                { css: "text-transform", from: "text-transform", type: "keyword" },
                {
                    css: "text-placement", from: "symbol-placement", type: "keyword",
                    convert: v => v === "line-center" ? "line" : v,
                },
                // Spacing of text along a line (MapLibre's default is 250; Mapnik's default 0 gives just one)
                { css: "text-spacing", from: "symbol-spacing", type: "unsigned", uses: ["symbol-placement"], always: true, convert: (v, [p]) => isLine(p) ? v : undefined },
                // MapLibre wraps at 10em by default (Mapnik does not wrap)
                {
                    css: "text-wrap-width", from: "text-max-width", type: "unsigned", uses: ["text-size", "symbol-placement"], always: true,
                    convert: (v, [size, p]) => isLine(p) ? undefined : em(v, [size]), note: "text-max-width: em → px (× text-size)",
                },
                { css: "text-character-spacing", from: "text-letter-spacing", type: "float", uses: ["text-size"], convert: em, note: "text-letter-spacing: em → px (× text-size)" },
                {
                    css: "text-line-spacing", from: "text-line-height", type: "float", uses: ["text-size"], level: "warning",
                    convert: (v, uses) => typeof v === "number" ? em(v - 1.2, uses) : null, note: "text-line-height: (em - 1.2) × text-size as extra pixels between lines",
                },
                { css: "text-dx", from: "text-offset", type: "float", uses: ["text-size"], convert: (v, uses) => Array.isArray(v) ? em(v[0], uses) : null, note: "text-offset: em → px (× text-size)" },
                { css: "text-dy", from: "text-offset", type: "float", uses: ["text-size"], convert: (v, uses) => Array.isArray(v) ? em(v[1], uses) : null },
                { css: "text-horizontal-alignment", from: "text-anchor", type: "keyword", convert: v => typeof v === "string" ? ANCHOR[v]?.[0] ?? null : null, note: "text-anchor → horizontal / vertical alignment" },
                { css: "text-vertical-alignment", from: "text-anchor", type: "keyword", convert: v => typeof v === "string" ? ANCHOR[v]?.[1] ?? null : null },
                { css: "text-align", from: "text-justify", type: "keyword" },
                { css: "text-orientation", from: "text-rotate", type: "float" },
                { css: "text-max-char-angle-delta", from: "text-max-angle", type: "float" },
                { css: "text-margin", from: "text-padding", type: "float", convert: v => Array.isArray(v) ? Math.max(...v.filter(n => typeof n === "number")) : v },
                { css: "text-allow-overlap", from: "text-allow-overlap", type: "boolean" },
                { css: "text-avoid-edges", from: "symbol-avoid-edges", type: "boolean" },
            ],
        },
    },
    silent: new Set([
        "visibility",
        "fill-translate-anchor", "line-translate-anchor", "circle-translate-anchor", "text-translate-anchor", "icon-translate-anchor",
        "circle-pitch-scale", "circle-pitch-alignment", "text-pitch-alignment", "icon-pitch-alignment",
        "text-rotation-alignment", "icon-rotation-alignment", "text-keep-upright", "icon-keep-upright",
        "symbol-z-order", "text-optional", "icon-optional",
    ]),
}

/** text-field is outside the table (the expression becomes a Mapnik expression string; cartocss.ts) */
export const CARTO_TEXT_FIELD = { css: "text-name", from: "text-field" } as const
/** fill-extrusion-height is also outside the table (m -> px per zoom; heightCases in cartocss.ts) */
export const CARTO_BUILDING_HEIGHT = { css: "building-height", from: "fill-extrusion-height" } as const
