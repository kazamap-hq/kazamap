// Markdown rendered as HTML on screen (AI replies and guides). These are the only two places that render HTML from Markdown.
//
// SECURITY (HTML rendering / XSS): AI text can be produced from instructions hidden in external documents or row values, so it is never trusted.
// - Raw HTML is shown as text. Links are only http(s) and open in a new tab (links to other chapters inside a guide open in the same dialog; other links become plain text).
//   Images are not rendered but shown as the text "alt (URL)" (guide screenshots show only the alt text).
//   An image with conversation contents in its URL would make the browser send them out just by opening it. Guides can come from packs too.
// - DOMPurify runs last and keeps only the allowed tags and attributes.
// - marked may pass href as entity references (the <https://...> form). Decode first, then re-escape once (never twice).
//   When changing: keep the final DOMPurify pass, and keep the URL scheme check (http / https only).

export type MarkdownKind = "ai" | "guide"

export interface RenderMarkdownOptions {
    /** Heading id (to scroll to a guide section; "3.2" -> id). No id is added when omitted. */
    headingId?: (text: string) => string | null
}

const TAGS = ["p", "br", "strong", "em", "del", "code", "pre", "ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "a", "table", "thead", "tbody", "tr", "th", "td"]
const ATTRS = ["href", "title"]
/** Extras for guides only (section ids, wbr for break points in code, GFM checkboxes, and the place for :icon-name:). */
const GUIDE_TAGS = ["wbr", "input", "span"]
const GUIDE_ATTRS = ["id", "type", "checked", "disabled", "data-icon", "data-guide", "data-guide-section"]
/** Form of guide screenshot paths (the same as SHOT_RE in docs-site/scripts/collect.mts). */
const GUIDE_SHOT_RE = /^shots\/light\/[a-z0-9-]+\.webp$/
/** Links between guides ("maps.md", "./users.md#sec-8"). Only the id form and the section id form pass. */
// Pack guide ids may contain _ (ja_jp-...; PACK_GUIDE_ID_RE in webui/src/guides).
const GUIDE_LINK_RE = /^(?:\.\/)?([a-z0-9_-]+)\.md(?:#(sec-[0-9]+(?:-[0-9]+)*))?$/

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const unescapeHtml = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? _m)

type Lib = { Marked: typeof import("marked").Marked, purify: typeof import("dompurify").default }
let lib: Promise<Lib> | null = null
/** marked and DOMPurify are loaded when first used. */
const loadLib = () => lib ??= Promise.all([import("marked"), import("dompurify")]).then(([{ Marked }, { default: purify }]) => ({ Marked, purify }))

/** :icon-name: in guides becomes <span data-icon> (guide_icons.tsx renders the icon). Inside code it is not replaced. */
const ICON_RE = /^:icon-([a-z0-9]+(?:-[a-z0-9]+)*):/
const iconExtension: import("marked").TokenizerAndRendererExtension = {
    name: "icon",
    level: "inline",
    start(src) {
        const i = src.indexOf(":icon-")
        return i < 0 ? undefined : i
    },
    tokenizer(src) {
        const m = ICON_RE.exec(src)
        return m ? { type: "icon", raw: m[0], name: m[1] } : undefined
    },
    renderer(token) {
        return `<span data-icon="${escapeHtml(String(token.name))}">${escapeHtml(token.raw)}</span>`
    },
}

const markedOf = (Marked: Lib["Marked"], kind: MarkdownKind, options: RenderMarkdownOptions) => new Marked({
    gfm: true,
    extensions: kind === "guide" ? [iconExtension] : [],
    breaks: kind === "ai",
    renderer: {
        heading({ tokens, depth, text }) {
            const id = options.headingId?.(text)
            return `<h${depth}${id ? ` id="${escapeHtml(id)}"` : ""}>${this.parser.parseInline(tokens)}</h${depth}>\n`
        },
        html({ text }) {
            return escapeHtml(text)
        },
        // Codes in guides (such as DB_CONNECT_ERROR) are not broken in the middle of a word but after _ (narrow table columns; text is already escaped by marked)
        codespan({ text }) {
            return `<code>${kind === "guide" ? text.replace(/_/g, "_<wbr>") : text}</code>`
        },
        link({ href, title, tokens }) {
            const inner = this.parser.parseInline(tokens)
            const url = unescapeHtml(href)
            // A link to another chapter in a guide ("maps.md", "users.md#sec-8") only gets a marker to open in the same dialog ("#" is added to href after DOMPurify).
            // GuideDialog opens it, and only chapters in GUIDE_IDS.
            const guide = kind === "guide" ? url.match(GUIDE_LINK_RE) : null
            if (guide) { return `<a data-guide="${guide[1]}"${guide[2] ? ` data-guide-section="${guide[2]}"` : ""}>${inner}</a>` }
            if (!/^https?:\/\//i.test(url)) { return inner }
            return `<a href="${escapeHtml(url)}"${title ? ` title="${escapeHtml(unescapeHtml(title))}"` : ""}>${inner}</a>`
        },
        image({ href, text }) {
            const url = unescapeHtml(href)
            // Guide screenshots (shots/light/name.webp, images next to the guides) are shown as images only on the docs site and GitHub (docs-site/scripts/collect.mts).
            // On screen only the alt text is shown.
            if (kind === "guide" && GUIDE_SHOT_RE.test(url)) { return escapeHtml(unescapeHtml(text)) }
            return escapeHtml(text ? `${unescapeHtml(text)} (${url})` : url)
        },
    },
})

/** A Marked without options is reused per kind (AI replies are rendered many times during a conversation). */
const markedCache = new Map<MarkdownKind, import("marked").Marked>()

/** Markdown to HTML for the screen (only the allowed tags and attributes). For guides, heading ids come from options. */
export const RenderMarkdown = async (markdown: string, kind: MarkdownKind, options: RenderMarkdownOptions = {}): Promise<string> => {
    const { Marked, purify } = await loadLib()
    let marked = options.headingId ? undefined : markedCache.get(kind)
    if (!marked) {
        marked = markedOf(Marked, kind, options)
        if (!options.headingId) { markedCache.set(kind, marked) }
    }
    const html = marked.parse(markdown, { async: false })
    const fragment = purify.sanitize(html, {
        ALLOWED_TAGS: kind === "guide" ? [...TAGS, ...GUIDE_TAGS] : TAGS,
        ALLOWED_ATTR: kind === "guide" ? [...ATTRS, ...GUIDE_ATTRS] : ATTRS,
        ALLOWED_URI_REGEXP: /^https?:/i,
        // ALLOWED_URI_REGEXP also applies to attribute values that are not URIs (type="checkbox" would be dropped), so type is allowed as URI-safe for the checkbox.
        ...(kind === "guide" ? { ADD_URI_SAFE_ATTR: ["type"] } : {}),
        RETURN_DOM_FRAGMENT: true,
    })
    // Since DOMPurify 3.5 the type is DocumentFragment | null (null when the input could not be parsed; show nothing).
    if (!fragment) { return "" }
    // Links open in a new tab (DOMPurify drops target, so it is set after sanitizing. Opening in the same tab would lose the conversation).
    fragment.querySelectorAll("a").forEach(a => {
        // Links to other guide chapters open in the same dialog (only href is set so that they can be pressed)
        if (a.dataset.guide) { a.href = "#"; return }
        a.target = "_blank"
        a.rel = "noopener noreferrer"
    })
    const box = document.createElement("div")
    box.append(fragment)
    return box.innerHTML
}
