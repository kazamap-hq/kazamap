// Who reads each guide: the groups of docs/guide/index.yaml, and the site's locales.
// Used by astro.config.mjs (the sidebar), scripts/collect.mts (the top page) and scripts/shots.mts.
//
// The core is English (the root of the site). The other locales come from the language packs in plugins/:
// a pack that has guides/<guide locale>/docs-site.json adds that locale. The file says what the site needs besides the guides:
//   { "site": "ja", "lang": "ja", "label": "日本語",
//     "groups": { "user": "…", "admin": "…", "reference": "…" },   (the sidebar and the top page; a missing group stays English)
//     "title": "…", "intro": "…" }                                   (the top page)
import { globSync, readFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** The groups of index.yaml, in sidebar order (English) */
export const GROUPS = [
    { key: "user", label: "Using kazamap" },
    { key: "admin", label: "Running kazamap" },
    { key: "reference", label: "Technical reference" },
]

/** The English top page (the root) */
export const ROOT_TOP = { title: "kazamap documentation", intro: "How to use and run kazamap." }

const root = join(dirname(fileURLToPath(import.meta.url)), "../..")

/**
 * The site's locales other than English, from the language packs in plugins/ (also inside a bundle).
 * guide = the folder under the pack's guides/ (ja_JP). Sorted by site; the same site in two packs stops the build
 */
const readLocales = () => {
    const files = globSync(["plugins/*/guides/*/docs-site.json", "plugins/*/*/guides/*/docs-site.json"], { cwd: root }).sort()
    const locales = files.map(file => {
        const json = JSON.parse(readFileSync(join(root, file), "utf8"))
        for (const key of ["site", "lang", "label"]) {
            if (typeof json[key] !== "string" || json[key] === "") { throw new Error(`${file}: "${key}" is missing`) }
        }
        if (!/^[a-z]{2,3}(-[a-z0-9]+)*$/.test(json.site)) { throw new Error(`${file}: "site" must be a lowercase path segment like "ja" or "pt-br"`) }
        return { ...json, guide: basename(dirname(file)), groups: json.groups ?? {}, file }
    }).sort((a, b) => a.site.localeCompare(b.site))
    const twice = locales.find((l, i) => locales.findIndex(m => m.site === l.site) !== i)
    if (twice) { throw new Error(`the site locale "${twice.site}" is in more than one pack: ${locales.filter(l => l.site === twice.site).map(l => l.file).join(", ")}`) }
    return locales
}

/** The site's locales other than English (root). guide = the folder under plugins/<pack>/guides/ */
export const LOCALES = readLocales()

/** The label of a group in a site locale (null = English) */
export const GroupLabel = (group, site) => (site && LOCALES.find(l => l.site === site)?.groups[group.key]) || group.label

/** The sidebar translations of a group (Starlight's translations: site locale → label) */
export const GroupTranslations = group =>
    Object.fromEntries(LOCALES.filter(l => l.groups[group.key]).map(l => [l.site, l.groups[group.key]]))
