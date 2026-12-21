// Table mapping kazamap style keys to official spec names.
// Built once from the style-spec latest when the module loads (there is no code generation step).
//
// A key is: if the property name starts with `<type>-`, drop that prefix, split on `-` and make lower camelCase (`text-halo-color` -> `textHaloColor`).
// The prefix is kept (also in camelCase) when the dropped name collides with:
//   - another property of the same type (after dropping)
//   - a layer-level key (id / source / filter and others of latest.layer)
// However, if the colliding one is "the property of the same name without a prefix" and the definition (excluding doc and sdk-support) is the same,
// the prefixed one is read as an old name of that one (raster-resampling of raster -> resampling; the spec itself moved toward resampling).
// No hand-written exceptions; the basis is that the spec's definitions are the same.
//
// The only exception is the table of names made by joining words (JOINED_WORDS). Word breaks cannot be seen from spec names, so they are kept by hand.
// If a spec upgrade adds keys without `-`, the golden test (01 of style.ts) fails, and a person decides whether to add them to the table.
//
// Besides camelCase keys, reading also accepts the official spec names (`fill-color`, `minzoom`, `source-layer`) and
// older kazamap keys (kebab-case with the prefix dropped, such as `outline-color`) (FindStyleProperty / RootKeyOf).
// enum values keep the spec value as the normal form. A camelCase value ("topLeft") is converted only when it is in that property's value set.

import _ from "ansuko"
import { latest } from "@maplibre/maplibre-gl-style-spec"
import type { StyleLayerType } from "./types"

type Box = "paint" | "layout"

/** Spec names made by joining words -> camelCase */
export const JOINED_WORDS: Readonly<Record<string, string>> = {
    minzoom: "minZoom",
    maxzoom: "maxZoom",
}

/** Spec name (kebab-case or joined words) -> lower camelCase */
export const ToCamelCase = (name: string): string =>
    JOINED_WORDS[name] ?? name.split("-").map((w, i) => i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1)).join("")

export interface StyleProperty {
    /** kazamap key */
    key: string
    /** Official spec name */
    spec: string
    box: Box
    /** Spec definition (for `<name>-transition`, the definition of the original property) */
    def: any
    /** `<name>-transition` */
    transition: boolean
    /** Value set of an enum (and of an enum array) (spec values; normal form and completion candidates). Empty if not an enum. */
    values: readonly string[]
    /** camelCase enum value -> spec value (only those spelled differently from the spec value) */
    valueAliases: ReadonlyMap<string, string>
}

interface TypeTable {
    /** kazamap key -> property (output order follows the spec: layout -> paint) */
    byKey: Map<string, StyleProperty>
    /** Readable name (official spec name, old name, older kebab-case key) -> property */
    byName: Map<string, StyleProperty>
}

/** Layer-level keys (excluding paint / layout; in spec order): spec name and kazamap key */
const ROOT = Object.keys(latest.layer).filter(k => !["paint", "layout"].includes(k)).map(spec => ({ spec, key: ToCamelCase(spec) }))
/** Layer-level kazamap keys (in spec order: id / type / metadata / source / sourceLayer / minZoom / maxZoom / filter) */
export const ROOT_KEYS = ROOT.map(r => r.key)
/** Layer types (in spec order) */
export const LAYER_TYPES = Object.keys(latest.layer.type.values) as StyleLayerType[]

/** How a layer-level key is written (kazamap key or spec name) -> kazamap key. Undefined if not a layer-level key. */
export const RootKeyOf = (name: string): string | undefined => ROOT.find(r => r.key === name || r.spec === name)?.key
/** Layer-level kazamap key -> spec name */
export const RootSpecNameOf = (key: string): string | undefined => ROOT.find(r => r.key === key)?.spec

/** enum value sets, and the mapping of camelCase spellings (not built if spec values collide) */
const enumValuesOf = (def: any): Pick<StyleProperty, "values" | "valueAliases"> => {
    const values = def?.type === "enum" || (def?.type === "array" && def?.value === "enum") ? Object.keys(def.values ?? {}) : []
    const aliases = new Map<string, string>()
    for (const v of values) {
        const camel = ToCamelCase(v)
        if (camel === v) continue
        if (values.includes(camel) || aliases.has(camel)) throw new Error(`[style] camelCase of enum values collides: ${camel}`)
        aliases.set(camel, v)
    }
    return { values, valueAliases: aliases }
}

/** camelCase mapping of layer types (values of root type) ("fillExtrusion" -> "fill-extrusion") */
const TYPE_ALIASES = enumValuesOf(latest.layer.type).valueAliases

const specDefsOf = (box: Box, type: string): Record<string, any> => (latest as any)[`${box}_${type}`] ?? {}
/** Definition comparison ignores the description and supported versions */
const sameDefinition = (a: any, b: any) => _.isEqual(_.omit(a, ["doc", "sdk-support", "example"]), _.omit(b, ["doc", "sdk-support", "example"]))

const buildTable = (type: StyleLayerType): TypeTable => {
    const prefix = `${type}-`
    const entries: { spec: string, box: Box, def: any, transition: boolean }[] = []
    for (const box of ["layout", "paint"] as const) {
        for (const [spec, def] of Object.entries(specDefsOf(box, type))) {
            // visibility becomes a layer-level boolean (handled in layers.ts)
            if (spec === "visibility") continue
            entries.push({ spec, box, def, transition: false })
            if (box === "paint" && def.transition) entries.push({ spec: `${spec}-transition`, box, def, transition: true })
        }
    }
    const strip = (spec: string) => spec.startsWith(prefix) ? spec.slice(prefix.length) : spec
    const groups = _.groupBy(entries, e => strip(e.spec))
    // Compare after camelCase (so a property like `min-zoom` is seen colliding with minZoom)
    const reserved = [...ROOT_KEYS, "visibility"]

    const byKey = new Map<string, StyleProperty>()
    const byName = new Map<string, StyleProperty>()
    const aliases: [string, string][] = []
    /** Older kazamap keys (before camelCase) -> kazamap key */
    const legacy: [string, string][] = []
    for (const e of entries) {
        const short = strip(e.spec)
        const group = groups[short]
        let name = short
        if (reserved.includes(ToCamelCase(short)) && short !== e.spec) {
            name = e.spec
        } else if (group.length > 1) {
            const plain = group.find(g => g.spec === short)
            if (plain && plain !== e && plain.box === e.box && plain.transition === e.transition && sameDefinition(plain.def, e.def)) {
                aliases.push([e.spec, short])
                continue
            }
            name = e.spec
        }
        const key = ToCamelCase(name)
        if (byKey.has(key)) throw new Error(`[style] kazamap key collides: ${type}.${key}`)
        const prop: StyleProperty = { key, spec: e.spec, box: e.box, def: e.def, transition: e.transition, ...enumValuesOf(e.transition ? undefined : e.def) }
        byKey.set(key, prop)
        byName.set(e.spec, prop)
        if (name !== key) legacy.push([name, key])
    }
    for (const [spec, to] of aliases) byName.set(spec, byName.get(to)!)
    for (const [name, key] of legacy) {
        const prop = byKey.get(key)!
        const other = byName.get(name) ?? byKey.get(name)
        if (other && other !== prop) throw new Error(`[style] old kazamap key collides with another property: ${type}.${name}`)
        byName.set(name, prop)
    }
    return { byKey, byName }
}

const TABLES = new Map(LAYER_TYPES.map(t => [t, buildTable(t)]))

export const IsLayerType = (type: unknown): type is StyleLayerType => typeof type === "string" && TABLES.has(type as StyleLayerType)

/** Layer type spelling (spec value or camelCase) -> spec value. Returned as is if not a layer type. */
export const LayerTypeOf = (type: unknown): unknown => typeof type === "string" ? TYPE_ALIASES.get(type) ?? type : type

/** All properties of a type (in spec order: layout -> paint; visibility not included) */
export const StyleProperties = (type: StyleLayerType): StyleProperty[] => [...TABLES.get(type)!.byKey.values()]

/** Looks up a property from a kazamap key, an official spec name (including old names), or an older kebab-case key. If box is given, only that box's. */
export const FindStyleProperty = (type: StyleLayerType, name: string, box?: Box): StyleProperty | undefined => {
    const table = TABLES.get(type)
    if (!table) return undefined
    const prop = table.byKey.get(name) ?? table.byName.get(name)
    return prop && (!box || prop.box === box) ? prop : undefined
}

/** Official spec name -> kazamap key (for UI hover and for remapping validation error positions). Includes layer-level keys. */
export const KazaKeyOf = (type: StyleLayerType, spec: string): string | undefined =>
    spec === "visibility" ? "visibility" : TABLES.get(type)?.byName.get(spec)?.key ?? ROOT.find(r => r.spec === spec)?.key

/** kazamap key -> official spec name. Includes layer-level keys. */
export const SpecNameOf = (type: StyleLayerType, key: string): string | undefined =>
    key === "visibility" ? "visibility" : TABLES.get(type)?.byKey.get(key)?.spec ?? RootSpecNameOf(key)

/**
 * Turns a kazamap key into the list of readable spellings (kazamap key, official spec name, older kebab-case key).
 * Used to find marker positions in the JSON tab and for completion. Does not include the inside of paint / layout boxes (callers put the official spec name in the box and search).
 */
export const StyleNamesOf = (type: StyleLayerType, key: string): string[] => {
    const root = ROOT.find(r => r.key === key)
    if (root) return _.uniq([root.key, root.spec])
    const table = TABLES.get(type)
    const prop = table?.byKey.get(key)
    if (!table || !prop) return [key]
    return _.uniq([prop.key, ...[...table.byName].filter(([, p]) => p === prop).map(([n]) => n)])
}

/**
 * Turns an enum value (and an enum array) into spec values. A camelCase spelling ("topLeft") is fixed only when it is in that property's value set.
 * An array is converted only when every element is in the value set (expressions such as ["literal", ...] are left alone). Anything else is left as is.
 */
export const NormalizeEnumValue = (prop: StyleProperty, value: unknown): unknown => {
    if (prop.valueAliases.size === 0) return value
    const one = (v: unknown) => typeof v === "string" ? prop.valueAliases.get(v) ?? v : v
    if (typeof value === "string") return one(value)
    if (Array.isArray(value) && prop.def?.type === "array" && value.every(v => typeof v === "string" && (prop.values.includes(v) || prop.valueAliases.has(v)))) {
        return value.map(one)
    }
    return value
}
