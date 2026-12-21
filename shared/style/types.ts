// Types of the kazamap style format, derived from the types of @maplibre/maplibre-gl-style-spec (not copied by hand).
//
// - paint and layout are flattened (Flatten).
// - The same prefix as type is dropped (StripPrefix: `line-color` -> `color`; symbol's text-* / icon-* stay).
// - Keys become lower camelCase (CamelKeys: `text-halo-color` -> `textHaloColor`, `minzoom` -> `minZoom`).
// - visibility is boolean (the spec's "visible" / "none" are also accepted when loading). Expressions can be written as is.
// - source / sourceLayer may be omitted (a saved layer's sublayers draw that layer's tiles; ToMaplibreLayers fills them in).
//
// Keys not in the spec are not errors (they cannot be written in the type, but at run time they are kept and ToMaplibreLayers drops them).
// The run-time name table is built by names.ts from latest. Names that collide when the prefix is dropped (raster's resampling)
// just overlap into one in the type, so they are left as is. Names made by joining words (JOINED_WORDS) have the same table in the type too.

import type { ExpressionSpecification, LayerSpecification, TransitionSpecification } from "@maplibre/maplibre-gl-style-spec"

export type { LayerSpecification } from "@maplibre/maplibre-gl-style-spec"

/** Layer types of the spec ("line" / "fill-extrusion" and so on) */
export type StyleLayerType = LayerSpecification["type"]

type Flatten<L> = L extends { paint?: infer P, layout?: infer Q }
    ? Omit<L, "paint" | "layout"> & NonNullable<P> & NonNullable<Q>
    : never

type StripPrefix<T, P extends string> = {
    [K in keyof T as K extends `${P}-${infer R}` ? R : K]: T[K]
}

/** Same as ToCamelCase of names.ts (including JOINED_WORDS) */
type CamelCase<S extends string> =
    S extends "minzoom" ? "minZoom"
        : S extends "maxzoom" ? "maxZoom"
            : S extends `${infer H}-${infer T}` ? `${H}${Capitalize<CamelCase<T>>}` : S

type CamelKeys<T> = {
    [K in keyof T as K extends string ? CamelCase<K> : K]: T[K]
}

type KazaLayerOf<L extends LayerSpecification> =
    Omit<CamelKeys<StripPrefix<Flatten<L>, L["type"]>>, "visibility" | "source" | "sourceLayer">
    & {
        source?: string
        sourceLayer?: string
        visibility?: boolean | ExpressionSpecification
    }
    // paint `<name>-transition` (not in the spec's types, but validate accepts it)
    & { [K in `${string}Transition`]?: TransitionSpecification }

/** A layer in kazamap format (a union discriminated by type) */
export type KazaLayer = LayerSpecification extends infer L
    ? L extends LayerSpecification ? KazaLayerOf<L> : never
    : never

/**
 * A problem found by normalization or validation. path is the position inside the layer (kazamap format keys, e.g. ["color"], ["width", 3], ["filter"], ["minZoom"]).
 * Used for the red line in the UI, markers in the JSON tab, and the API's 400 invalid_style.
 */
export interface StyleIssue {
    /** Position in the input array */
    layer: number
    path: (string | number)[]
    /**
     * - duplicate: the same property is written in two or more ways (even if the values are the same)
     * - missing_type / unknown_type: type is missing or not in the spec (without type the meaning of keys cannot be decided)
     * - invalid: not an object, or paint / layout is not an object
     * - spec: an error from validateStyleMin (message is the spec's as is)
     * - font: text-font is not a served font, or two or more are listed (only when fonts is passed to ValidateLayers; fonts.ts)
     */
    code: "duplicate" | "missing_type" | "unknown_type" | "invalid" | "spec" | "font"
    message: string
}

export class StyleError extends Error {
    issues: StyleIssue[]

    constructor(issues: StyleIssue[]) {
        super(issues.map(i => `layers[${i.layer}]${i.path.map(p => typeof p === "number" ? `[${p}]` : `.${p}`).join("")}: ${i.message}`).join("\n"))
        this.name = "StyleError"
        this.issues = issues
    }
}
