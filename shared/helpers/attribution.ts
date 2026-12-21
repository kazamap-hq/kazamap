/**
 * Normalizes an attribution string into a form that is safe to emit.
 * Attribution is conventionally written as HTML, and MapLibre and Leaflet render the attribution in tiles.json and style sources as HTML.
 * Whether it comes from an import, a region pack or an admin-added basemap, only text and http(s) links are kept, so that a script
 * cannot run on other sites that read the distributed output (same approach as AttributionText in the web UI map corner).
 * Other tags are dropped and their text kept; script, style and similar are dropped together with their contents.
 * Applied at the style export and at the tile-server tiles.json output; the region pack check (plugin-api/check.ts) fails if anything was removed.
 */

/** Tags dropped together with their contents (emitting the inner text would show the code as is) */
const DROP_WITH_CONTENT = /<(script|style|iframe|object|embed|template|noscript|textarea|title|xmp)\b[^>]*>[\s\S]*?<\/\1\s*>/gi
const ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi
const TAG = /<\/?[A-Za-z!?][^>]*>/g
const ATTRIBUTE = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
/** Attributes allowed on a link (dropped, but not counted as removed) */
const HARMLESS_ANCHOR_ATTRIBUTES = ["href", "target", "rel", "title"]
const SAFE_HREF = /^https?:\/\/[^\s"'<>`]+$/i

const escapeText = (s: string): string => s.replace(/</g, "&lt;").replace(/>/g, "&gt;")
/** Attribute value (entity references already written are kept as is) */
const escapeAttribute = (s: string): string =>
    s.replace(/&(?![A-Za-z]+;|#\d+;|#x[0-9A-Fa-f]+;)/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

export interface SanitizedAttribution {
    /** HTML reduced to text and http(s) links only */
    html: string
    /** What was removed (tags, unsafe link attributes, non-http(s) links). Used by the region pack check */
    removed: string[]
}

export const SanitizeAttribution = (text: string): SanitizedAttribution => {
    const removed: string[] = []
    const stripTags = (s: string): string => escapeText(s.replace(TAG, tag => { removed.push(tag); return "" }))
    const source = text.replace(DROP_WITH_CONTENT, m => { removed.push(m); return "" })
    const parts: string[] = []
    let last = 0
    for (const m of source.matchAll(ANCHOR)) {
        parts.push(stripTags(source.slice(last, m.index)))
        last = m.index + m[0].length
        let href = ""
        for (const a of m[1].matchAll(ATTRIBUTE)) {
            const name = a[1].toLowerCase()
            if (name === "href") { href = (a[2] ?? a[3] ?? a[4] ?? "").trim() }
            if (!HARMLESS_ANCHOR_ATTRIBUTES.includes(name)) { removed.push(`${a[0]} (<a>)`) }
        }
        const inner = stripTags(m[2])
        if (SAFE_HREF.test(href)) {
            parts.push(`<a href="${escapeAttribute(href)}">${inner}</a>`)
        } else {
            removed.push(`<a href="${href}">`)
            parts.push(inner)
        }
    }
    parts.push(stripTags(source.slice(last)))
    return { html: parts.join(""), removed }
}

/** Attribution that is safe to emit (the html of SanitizeAttribution) */
export const SafeAttribution = (text: string): string => SanitizeAttribution(text).html
