// Finds gaps in the mapbox-json mapping table (shared/style/export/mapbox_table.ts).
// Lists what the MapLibre spec (latest.json) has but v8.json of ISC-licensed @mapbox/mapbox-gl-style-spec 13.28.0 lacks, or where the type or accepted expressions differ,
// and reports anything missing from the table as a violation. Conversely it also reports entries in the table that MapLibre no longer has or that Mapbox also has (not needed in the table).
// Mapbox 14.x is not used because of its proprietary license (what Mapbox added after 13.28.0 goes in mapboxLater in the table).
//
// Usage: npx tsx tools/check_mapbox_table.ts (run it when the MapLibre spec is upgraded). Exits with 1 on a violation.
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { MAPBOX_TABLE } from "kazamap-shared/style/export"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const mapbox = require("@mapbox/mapbox-gl-style-spec").v8 as Record<string, any>
// The MapLibre latest (the JS export) has no expression_name, so the latest.json of the version shared installs is read.
const maplibreEntry = createRequire(path.resolve(HERE, "../../shared/package.json")).resolve("@maplibre/maplibre-gl-style-spec")
const maplibre = JSON.parse(readFileSync(path.join(path.dirname(maplibreEntry), "latest.json"), "utf8")) as Record<string, any>

const keys = (o: unknown) => Object.keys(o ?? {})

/** What only MapLibre has or where it differs (in the form of the table keys). */
const found = {
    root: new Set<string>(),
    layerTypes: new Set<string>(),
    properties: new Set<string>(),
    operators: new Set<string>(),
    sources: new Set<string>(),
}

for (const key of keys(maplibre.$root)) {
    if (!(key in mapbox.$root) || maplibre.$root[key].type !== mapbox.$root[key].type) { found.root.add(key) }
}
// projection has different inner keys ({ type } vs { name })
if (keys(maplibre.projection).some(k => !(k in (mapbox.projection ?? {})))) { found.root.add("projection") }

const layerTypes = keys(maplibre.layer.type.values)
for (const t of layerTypes) {
    if (!(t in mapbox.layer.type.values)) { found.layerTypes.add(t) }
}

const params = (p: any) => JSON.stringify((p?.expression?.parameters ?? []).filter((x: string) => x !== "global-state"))
for (const group of keys(maplibre).filter(k => /^(paint|layout)_/.test(k))) {
    const type = group.replace(/^(paint|layout)_/, "")
    if (found.layerTypes.has(type)) { continue }
    for (const prop of keys(maplibre[group])) {
        const a = maplibre[group][prop]
        const b = mapbox[group]?.[prop]
        const key = `${type}.${prop}`
        if (!b) { found.properties.add(key); continue }
        const extraValues = a.values && b.values ? keys(a.values).filter(v => !(v in b.values)) : []
        // Cases where MapLibre accepts a feature value and Mapbox does not (the reverse is harmless)
        const featureOnlyInMaplibre = params(a).includes("feature") && !params(b).includes("feature")
        if (a.type !== b.type || extraValues.length > 0 || featureOnlyInMaplibre) { found.properties.add(key) }
    }
}

for (const op of keys(maplibre.expression_name.values)) {
    if (!(op in mapbox.expression_name.values)) { found.operators.add(op) }
}

for (const group of keys(maplibre).filter(k => /^source_/.test(k))) {
    const type = group.replace(/^source_/, "").replace(/_/g, "-")
    for (const prop of keys(maplibre[group])) {
        if (prop === "*") { continue }
        const a = maplibre[group][prop]
        const b = mapbox[group]?.[prop]
        const extraValues = a.values && b?.values ? keys(a.values).filter(v => !(v in b.values)) : []
        if (!b || extraValues.length > 0) { found.sources.add(`${type}.${prop}`) }
    }
}

const table = {
    root: new Set(keys(MAPBOX_TABLE.root)),
    layerTypes: new Set<string>(MAPBOX_TABLE.layerTypes),
    properties: new Set(keys(MAPBOX_TABLE.properties)),
    operators: new Set<string>([...MAPBOX_TABLE.operators, ...MAPBOX_TABLE.mapboxLater.operators]),
    sources: new Set(keys(MAPBOX_TABLE.sources)),
}

const missing: string[] = []
const extra: string[] = []
for (const section of keys(found) as (keyof typeof found)[]) {
    for (const k of found[section]) { if (!table[section].has(k)) { missing.push(`${section}: ${k}`) } }
    for (const k of table[section]) { if (!found[section].has(k)) { extra.push(`${section}: ${k}`) } }
}
// mapboxLater should not be in 13.28.0 (if it is, remove it from the table)
for (const op of MAPBOX_TABLE.mapboxLater.operators) {
    if (op in mapbox.expression_name.values) { extra.push(`mapboxLater.operators: ${op} (also in 13.28.0)`) }
}
// text-rotation-alignment differs only in the viewport-glyph value and the hillshade-* arrays only in type (the table uses convert). Entries in the table that no longer differ show up in extra.

if (missing.length > 0) { console.error("[Missing from the table (add to mapbox_table.ts)]\n  " + missing.join("\n  ")) }
if (extra.length > 0) { console.error("[In the table but no longer different (check and remove)]\n  " + extra.join("\n  ")) }
if (missing.length > 0 || extra.length > 0) { process.exit(1) }
const version = (JSON.parse(readFileSync(path.join(path.dirname(maplibreEntry), "../package.json"), "utf8")) as { version: string }).version
console.info(`[OK] mapbox_table (MapLibre spec ${version} and Mapbox 13.28.0)`)
