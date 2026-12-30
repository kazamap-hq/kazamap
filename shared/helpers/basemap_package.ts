import { z } from "zod"
import { GENERATED_BASEMAP_ID_RE, GENERATED_LAYERS_MAX, GENERATED_MAX_ZOOM, MASTER_NAME_RE, PREBUILT_BASEMAP_MAX_BYTES, SHA256_RE } from "../plugin/types"
import type { BasemapPackage } from "../types/basemap_package"

// Checks the description of a ready-made basemap (BasemapPackage).
// SECURITY (basemap packages): the description may come from outside (a file handed over by an administrator, or a download), and its values reach file names,
// URLs and the database. Keep the object strict, keep file a bare name, and check the text before JSON.parse for size.

/** Maximum size of the description file. */
export const BASEMAP_PACKAGE_MAX_BYTES = 256 * 1024
/** Name of the PMTiles: lowercase, no directory, no leading dot. */
const FILE_RE = /^[a-z0-9][a-z0-9_-]{0,99}(?:\.[a-z0-9_-]{1,40}){0,4}\.pmtiles$/

// PostgreSQL has no year 0
const date = z.iso.date().refine(v => v >= "0001-01-01", "the year must be 0001 or later")
/** Free text. jsonb does not take U+0000 or half of a surrogate pair. */
const freeText = (max: number) => z.string().max(max).regex(/^[^\p{Cc}\p{Cs}]*$/u, "control characters are not allowed")
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const zoom = z.number().int().min(0).max(GENERATED_MAX_ZOOM)
const sha256 = z.string().regex(SHA256_RE)

const Schema = z.strictObject({
    format: z.literal("kazamap-basemap"),
    version: z.literal(1),
    basemap_id: z.string().regex(GENERATED_BASEMAP_ID_RE),
    file: z.string().regex(FILE_RE),
    sha256,
    bytes: z.number().int().min(1).max(PREBUILT_BASEMAP_MAX_BYTES),
    tile_count: z.number().int().min(1),
    min_zoom: zoom,
    max_zoom: zoom,
    layers: z.array(z.string().regex(MASTER_NAME_RE)).min(1).max(GENERATED_LAYERS_MAX),
    built_with: z.strictObject({
        definition: sha256,
        masters: z.record(id, z.strictObject({ sha256, as_of: freeText(32).nullable() })),
        details: z.record(id, freeText(128)),
        days: z.record(z.string().regex(MASTER_NAME_RE), date),
    }),
    built_at: z.iso.datetime(),
    attribution: z.string().min(1).max(2000),
    generator: z.strictObject({ kazamap: freeText(64).min(1), pack: z.strictObject({ id, version: freeText(64).min(1) }) }),
}).refine(v => v.min_zoom <= v.max_zoom, { path: ["min_zoom"], message: "min_zoom is greater than max_zoom" })
    .refine(v => new Set(v.layers).size === v.layers.length, { path: ["layers"], message: "duplicate layers" })
    .refine(v => Object.keys(v.built_with.days).sort().join() === [...v.layers].sort().join(), { path: ["built_with", "days"], message: "days must have exactly the layers" })

export type BasemapPackageResult = { package: BasemapPackage, error: null } | { package: null, error: string }

/** Reads the text of a description file. Returns the first reason when invalid. */
export const ParseBasemapPackage = (text: string): BasemapPackageResult => {
    const fail = (error: string): BasemapPackageResult => ({ package: null, error })
    if (new TextEncoder().encode(text).length > BASEMAP_PACKAGE_MAX_BYTES) { return fail(`larger than ${BASEMAP_PACKAGE_MAX_BYTES} bytes`) }
    let raw: unknown
    try {
        raw = JSON.parse(text)
    } catch {
        return fail("not JSON")
    }
    const r = Schema.safeParse(raw)
    if (r.success) { return { package: r.data satisfies BasemapPackage, error: null } }
    const issue = r.error.issues[0]
    return fail(`${issue.path.join(".") || "(root)"}: ${issue.message}`)
}

/**
 * Checks that a package can be used for a basemap definition of the enabled packs. Returns the reason when it cannot.
 * A package made from older layers is accepted (the basemap gets the staleness marker), but it must have at least one layer the definition still has; otherwise nothing would be drawn.
 */
export const CheckBasemapPackageTarget = (pkg: BasemapPackage, def: { id: string, layers: readonly { id: string }[] }): string | null => {
    if (pkg.basemap_id !== def.id) { return `the package is for "${pkg.basemap_id}", not "${def.id}"` }
    if (!def.layers.some(l => pkg.layers.includes(l.id))) { return `the package has none of the layers of "${def.id}"` }
    return null
}

/** URL of the PMTiles: next to the description file. */
export const BasemapPackageFileUrl = (descriptionUrl: string, pkg: Pick<BasemapPackage, "file">): string => new URL(pkg.file, descriptionUrl).toString()
