import { CheckUiFontFaces, type UiFontFace } from "kazamap-shared/plugin/types"
import { Packs } from "kazamap-shared/plugin/registry"

// UI fonts of language packs (uiFonts of RegionPack; ja_jp: M PLUS Rounded 1c).
// The font list JSON (an array of UiFontFace) in the pack's data/ui_fonts/ and the woff2 files are bundled at build time and registered with FontFace.
// For faces with a unicode-range, the browser loads only the glyphs shown on screen (bundled; no CDN). Packs do not carry CSS.
// Paths are relative to webui/src/manager and point to the same place in development (the repository) and in the Docker builder (/app, /plugins), same as guides.
// Files of packs excluded by KAZAMAP_PLUGINS are also matched by glob (they only become assets and are never registered). Only packs in the build that passed validation (Packs) are used.
const LISTS = import.meta.glob<unknown>(["../../../plugins/*/data/ui_fonts/*.json", "../../../plugins/*/*/data/ui_fonts/*.json"], { import: "default" })
const FILES = import.meta.glob<string>(["../../../plugins/*/data/ui_fonts/*.woff2", "../../../plugins/*/*/data/ui_fonts/*.woff2"], { query: "?url", import: "default", eager: true })

/** glob key (pack directory dir under plugins/, and the path inside the pack) */
const keyOf = (dir: string, file: string) => `../../../plugins/${dir}/${file}`

/** Declared UI fonts of packs (in the order of packs in the build) */
const declared = () => Packs().flatMap(p => typeof p.dir === "string" ? (p.pack.uiFonts ?? []).map(def => ({ def, dir: p.dir as string })) : [])

/** Names to put in the CSS font-family (pack fonts followed by their OS fallbacks, quoted). Placed after the core Latin font of the theme. */
export const UiFontFamilies = (): string[] =>
    [...new Set(declared().flatMap(({ def }) => [def.family, ...def.fallbacks ?? []]))].map(n => `"${n}"`)

/** Registers the packs' UI fonts in document.fonts (once at startup; a list that cannot be read is skipped with a warning). */
export const RegisterUiFonts = async (): Promise<void> => {
    if (typeof FontFace === "undefined" || !document.fonts) { return }
    for (const { def, dir } of declared()) {
        const load = LISTS[keyOf(dir, def.file)]
        if (!load) { console.warn(`[ui_fonts] ${dir}/${def.file} not found`); continue }
        // If a list cannot be read (e.g. a network failure), skip only that font and keep registering the fonts of later packs
        const faces = await load().catch((e: unknown) => { console.warn(`[ui_fonts] ${dir}/${def.file}: ${String(e)}`); return undefined })
        if (faces === undefined) { continue }
        const error = CheckUiFontFaces(faces)
        if (error) { console.warn(`[ui_fonts] ${dir}/${def.file}: ${error}`); continue }
        const base = def.file.slice(0, def.file.lastIndexOf("/") + 1)
        for (const face of faces as UiFontFace[]) {
            const url = FILES[keyOf(dir, base + face.file)]
            if (!url) { console.warn(`[ui_fonts] ${dir}/${base}${face.file} not found`); continue }
            document.fonts.add(new FontFace(def.family, `url("${url}") format("woff2")`, {
                weight: String(face.weight),
                style: face.style ?? "normal",
                display: "swap",
                ...face.unicodeRange ? { unicodeRange: face.unicodeRange } : {},
            }))
        }
    }
}
