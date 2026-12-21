// Copies the guides into src/content/docs/ for Starlight.
//   docs/guide/<id>.md                         → src/content/docs/<id>.md      (English, the source of truth)
//   plugins/*/guides/<locale>/<id>.md
//   plugins/*/*/guides/<locale>/<id>.md         → src/content/docs/<site locale>/<id>.md
// Only the guides listed in docs/guide/index.yaml are published (a translation without an English version is a draft).
// A pack's own guide (an id that is not in docs/guide, named "<pack id>-<topic>", e.g. jp-search) is published too:
//   the English page is the pack's en_US one, or else the language the pack wrote it in (its first file); other locales are translations as above.
//   It goes in the sidebar group of the core guide that lists it (<!-- kazamap:pack-guides <topic> --> in that guide; "reference" when none does).
//   The mark itself becomes a list of links to the pack guides whose id ends with "-<topic>" (the in-app guide does the same: webui/src/guides).
//   The sidebar is written to src/sidebar.gen.json for astro.config.mjs.
// A guide without a translation is left to Starlight's fallback (the English page with a "not translated" note).
// The source files stay as they are (the in-app guide shows the same Markdown); this only rewrites what a web page needs:
//   - "# Title" → frontmatter title
//   - the leading blockquote keeps its first line ("For: …") and the "have a person review" warnings; the rest is for maintainers
//   - :icon-name: → the icon (src/guide-icons.json, written by scripts/icons.mts)
//   - links between guides (existing-db.md#…, ../../docs/guide/x.md) → the site's URL; other relative links (files in the repo) → plain text
//   - ![alt](shots/light/name.webp) → the screenshot in light and dark. The pictures sit next to the guides
//     (docs/guide/shots/<theme>/ for English, <the translation's folder>/shots/<theme>/ for a translation; scripts/shots.mts takes them),
//     so GitHub and editors show the light one as it is. The in-app guide shows only the alt text (webui components/markdown.ts)
import { cpSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { GROUPS, GroupLabel, LOCALES, ROOT_TOP } from "../src/groups.mjs"
import { type GuideIcon, ReadGuideIconNames } from "./icons.mts"

const siteDir = join(dirname(fileURLToPath(import.meta.url)), "..")
const root = join(siteDir, "..")
const outDir = join(siteDir, "src/content/docs")
/** The screenshots are served from public/shots/<guide locale>/<theme>/ (ShotResolver copies the ones the pages use) */
const shotsOutDir = join(siteDir, "public/shots")
/** The locale of the English screenshots (the guide locales of the translations are in src/groups.mjs) */
export const SHOT_SOURCE_LOCALE = "en_US"
/** How a guide shows a screenshot: the light one, next to the guide (a path GitHub and editors can show) */
const SHOT_RE = /!\[([^\]]*)\]\(shots\/light\/([a-z0-9-]+)\.webp\)/g
/**
 * The folder of a guide locale's screenshots (scripts/shots.mts writes there): docs/guide/shots for English; for a translation, shots/
 * in the folder of that locale's guides (the first pack that has one, as findTranslation). null when no pack has that locale
 */
export const ShotsDirOf = (guideLocale: string): string | null => {
    if (guideLocale === SHOT_SOURCE_LOCALE) { return join(root, "docs/guide/shots") }
    const dir = globSync([`plugins/*/guides/${guideLocale}`, `plugins/*/*/guides/${guideLocale}`], { cwd: root }).sort()[0]
    return dir ? join(root, dir, "shots") : null
}
export const SHOT_THEMES = ["light", "dark"] as const
/** The screenshots are taken at twice the CSS pixels (scripts/shots.mts); the page shows them at their CSS size */
export const SHOT_SCALE = 2

/** id lists per group, from docs/guide/index.yaml (golden guide_refs.ts checks its shape and that every id exists) */
export const ReadIndex = (): Record<string, string[]> => {
    const index = parse(readFileSync(join(root, "docs/guide/index.yaml"), "utf8")) as Record<string, string[]>
    for (const key of Object.keys(index)) {
        if (!GROUPS.some(g => g.key === key)) { throw new Error(`index.yaml: unknown group ${key} (add it to src/groups.mjs)`) }
    }
    return index
}

const readIcons = (): Record<string, GuideIcon> => {
    const icons = JSON.parse(readFileSync(join(siteDir, "src/guide-icons.json"), "utf8")) as Record<string, GuideIcon>
    const want = Object.keys(ReadGuideIconNames()).sort().join(",")
    if (Object.keys(icons).sort().join(",") !== want) {
        throw new Error("src/guide-icons.json is behind webui/src/components/guide_icon_slots.ts: run npm run icons")
    }
    return icons
}

const iconHtml = (icon: GuideIcon) =>
    `<span class="ui-icon"><svg viewBox="${icon.viewBox}" aria-hidden="true">${icon.svg}</svg></span>`

/** Applies fn to the parts of a line outside `code spans` */
const outsideCode = (line: string, fn: (text: string) => string) =>
    line.split(/(`+[^`]*`+)/).map((part, i) => i % 2 === 1 ? part : fn(part)).join("")

/** The size of a WebP (VP8・VP8L・VP8X), for width/height on the <img> (no layout shift while it loads) */
export const WebpSize = (b: Buffer): { width: number, height: number } | null => {
    if (b.length < 30 || b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") { return null }
    const chunk = b.toString("ascii", 12, 16)
    if (chunk === "VP8X") { return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) } }
    if (chunk === "VP8 ") { return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff } }
    if (chunk === "VP8L") {
        const bits = b.readUInt32LE(21)
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }
    }
    return null
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

/**
 * The HTML of a screenshot: one <img> per theme, and site.css shows the one for Starlight's theme (data-theme on <html>;
 * a <picture> with prefers-color-scheme would follow only the OS, not the theme picker). files: theme → the URL and the WebP
 */
export const ShotHtml = (alt: string, files: Record<(typeof SHOT_THEMES)[number], { url: string, webp: Buffer }>) =>
    `<span class="shot">${SHOT_THEMES.map(theme => {
        const size = WebpSize(files[theme].webp)
        return `<img class="shot-${theme}" src="${escapeAttr(files[theme].url)}" alt="${escapeAttr(alt)}"${size ? ` width="${Math.round(size.width / SHOT_SCALE)}" height="${Math.round(size.height / SHOT_SCALE)}"` : ""} loading="lazy" decoding="async">`
    }).join("")}</span>`

/**
 * Rewrites one guide for the site. ids = the published guides (a link to another one becomes the site's URL).
 * shot turns ![alt](shots/light/name.webp) into the screenshot's HTML (null when there is none: collect fails)
 */
export const ToSitePage = (markdown: string, ids: Set<string>, icons: Record<string, string[]>,
    shot: (name: string, alt: string) => string | null = () => null): string => {
    const lines = markdown.replace(/\r\n/g, "\n").split("\n")
    const titleAt = lines.findIndex(l => /^#\s/.test(l))
    if (titleAt < 0) { throw new Error("no # title") }
    const title = lines[titleAt].replace(/^#\s+/, "").replace(/`/g, "").trim()
    let body = lines.slice(titleAt + 1)

    // The leading blockquote: the first line, and the review warnings from the rest
    const quoteStart = body.findIndex(l => l.trim() !== "")
    if (quoteStart >= 0 && body[quoteStart].startsWith(">")) {
        let quoteEnd = quoteStart
        while (quoteEnd < body.length && body[quoteEnd].startsWith(">")) { quoteEnd++ }
        const quote = body.slice(quoteStart, quoteEnd)
        const warnings = quote.slice(1).flatMap(l => [...l.matchAll(/\*\*[^*]+\*\*/g)].map(m => m[0]).filter(b => /review|レビュー/i.test(b)))
        body = [...body.slice(0, quoteStart), quote[0], ...warnings.map(w => `> ${w}`), ...body.slice(quoteEnd)]
    }

    let fence: string | null = null
    body = body.map(line => {
        const f = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
        if (f && (fence === null || f[0] === fence[0] && f.length >= fence.length)) {
            fence = fence === null ? f : null
            return line
        }
        if (fence !== null) { return line }
        return outsideCode(line, text => text
            .replace(/:icon-([a-z0-9-]+):/g, (whole, name: string) => icons[name] ? iconHtml(icons[name]) : whole)
            .replace(SHOT_RE, (_whole, alt: string, name: string) => {
                const html = shot(name, alt)
                if (html === null) { throw new Error(`no screenshot "${name}" in docs/guide/shots (npm run shots)`) }
                return html
            })
            .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, label: string, href: string) => {
                if (/^[a-z][a-z0-9+.-]*:|^#|^\//i.test(href)) { return whole }
                const [path, hash] = href.split("#")
                const id = basename(path).replace(/\.md$/, "")
                if (path.endsWith(".md") && ids.has(id)) { return `[${label}](../${id}/${hash ? `#${hash}` : ""})` }
                return label
            }))
    })

    return `---\ntitle: ${JSON.stringify(title)}\n---\n${body.join("\n").replace(/^\n+/, "\n")}`
}

/** Translation of id for a guide locale (ja_JP), from any pack (plugins/<pack>/guides or plugins/<pack>/<sub>/guides) */
const findTranslation = (guideLocale: string, id: string): string | null => {
    const found = globSync([`plugins/*/guides/${guideLocale}/${id}.md`, `plugins/*/*/guides/${guideLocale}/${id}.md`], { cwd: root }).sort()
    // The same guide in two packs would let one replace the other by name order
    if (found.length > 1) { throw new Error(`the guide ${guideLocale}/${id}.md is in more than one pack: ${found.join(", ")}`) }
    return found[0] ?? null
}

const topPage = (index: Record<string, string[]>, titles: Map<string, string>, locale: string | null) => {
    // The top page's title and intro: the language pack's docs-site.json (src/groups.mjs), English when it has none
    const pack = LOCALES.find(l => l.site === locale)
    const top = { title: pack?.title || ROOT_TOP.title, intro: pack?.intro || ROOT_TOP.intro }
    const sections = GROUPS.filter(g => index[g.key]?.length).map(g => [
        `## ${GroupLabel(g, locale)}`,
        "",
        ...index[g.key].map(id => `- [${titles.get(id)}](./${id}/)`),
        "",
    ].join("\n"))
    return [
        "---",
        `title: ${JSON.stringify(top.title)}`,
        "---",
        "",
        top.intro,
        "",
        ...sections,
    ].join("\n")
}

/**
 * ![alt](shots/light/name.webp) for a page of guideLocale, whose Markdown is in guideDir (its shots/ is next to it). The page is at
 * <base>/<id>/ (English) or <base>/<site>/<id>/, so the URL is relative (it works with any DOCS_BASE). A screenshot the translation
 * doesn't have yet is the English one (with a note in the log). The pictures used are copied to public/shots/<locale>/<theme>/
 */
export const ShotResolver = (guideLocale: string, guideDir: string, depth: number, fallbacks: Set<string>) => (name: string, alt: string): string | null => {
    const dirs = { [guideLocale]: join(guideDir, "shots"), [SHOT_SOURCE_LOCALE]: ShotsDirOf(SHOT_SOURCE_LOCALE)! }
    const fileOf = (locale: string, theme: string) => join(dirs[locale], theme, `${name}.webp`)
    const has = (locale: string) => SHOT_THEMES.every(theme => existsSync(fileOf(locale, theme)))
    const locale = has(guideLocale) ? guideLocale : has(SHOT_SOURCE_LOCALE) ? SHOT_SOURCE_LOCALE : null
    if (locale === null) { return null }
    if (locale !== guideLocale) { fallbacks.add(name) }
    const up = "../".repeat(depth)
    return ShotHtml(alt, Object.fromEntries(SHOT_THEMES.map(theme => {
        const out = join(shotsOutDir, locale, theme, `${name}.webp`)
        mkdirSync(dirname(out), { recursive: true })
        cpSync(fileOf(locale, theme), out)
        return [theme, { url: `${up}shots/${locale}/${theme}/${name}.webp`, webp: readFileSync(fileOf(locale, theme)) }]
    })) as Parameters<typeof ShotHtml>[1])
}

/** A pack's own guide (webui/src/guides PACK_GUIDE_ID_RE, plugin-api/gen.mjs) */
const PACK_GUIDE_ID_RE = /^[a-z][a-z0-9_]{0,31}-[a-z0-9]+(?:-[a-z0-9]+)*$/
/** Where a core guide lists the pack guides of a topic (webui/src/guides PACK_GUIDES_MARK_RE) */
const PACK_GUIDES_MARK_RE = /^<!--\s*kazamap:pack-guides\s+([a-z0-9-]+)\s*-->$/gm

/** The packs' own guides: id → locale → file (relative to the repository). Ids that are core guides are translations, not here */
const readPackGuides = (coreIds: Set<string>): Map<string, Map<string, string>> => {
    const guides = new Map<string, Map<string, string>>()
    // The part before the first "-" is the id of a pack (so a translation left behind after a core guide was renamed is not taken for a pack's guide)
    const packIds = new Set(globSync(["plugins/*/kazamap-plugin.json", "plugins/*/*/kazamap-plugin.json"], { cwd: root })
        .map(f => (JSON.parse(readFileSync(join(root, f), "utf8")) as { id?: unknown }).id).filter((id): id is string => typeof id === "string"))
    for (const file of globSync(["plugins/*/guides/*/*.md", "plugins/*/*/guides/*/*.md"], { cwd: root }).sort()) {
        const id = basename(file, ".md")
        if (coreIds.has(id)) { continue }
        if (!PACK_GUIDE_ID_RE.test(id) || !packIds.has(id.slice(0, id.indexOf("-")))) {
            throw new Error(`${file}: a pack's own guide is named "<pack id>-<topic>" with the id of a pack (lowercase, e.g. jp-search). If the core guide was renamed or removed, rename or remove this translation too`)
        }
        const locale = basename(dirname(file))
        const byLocale = guides.get(id) ?? new Map<string, string>()
        if (byLocale.has(locale)) { throw new Error(`the guide ${locale}/${id}.md is in more than one pack: ${byLocale.get(locale)}, ${file}`) }
        guides.set(id, byLocale.set(locale, file))
    }
    return guides
}

/** The mark → "- [title](<id>.md)" for the pack guides of its topic (ToSitePage turns the links into the site's URLs) */
const expandPackGuides = (markdown: string, packIds: string[], titles: Map<string, string>) =>
    markdown.replace(PACK_GUIDES_MARK_RE, (_m, topic: string) =>
        packIds.filter(id => id.endsWith(`-${topic}`)).map(id => `- [${(titles.get(id) ?? id).replace(/[[\]]/g, "")}](${id}.md)`).join("\n"))

/** The "# Title" of a guide's Markdown */
const headingOf = (markdown: string, id: string) => markdown.match(/^#\s+(.+)$/m)?.[1].replace(/`/g, "").trim() ?? id

const titleOf = (page: string) => JSON.parse(page.match(/^title: (.*)$/m)![1]) as string

const main = () => {
    const index = ReadIndex()
    const coreIds = new Set(Object.values(index).flat())
    const packGuides = readPackGuides(coreIds)
    const packIds = [...packGuides.keys()].sort()
    const ids = new Set([...coreIds, ...packIds])
    const icons = readIcons()
    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(outDir, { recursive: true })
    rmSync(shotsOutDir, { recursive: true, force: true })

    // The source of a page of guideLocale: a core guide's translation (or null), a pack guide's file in that locale (or null)
    const sourceOf = (id: string, guideLocale: string | null): string | null => {
        const byLocale = packGuides.get(id)
        if (!byLocale) { return guideLocale ? findTranslation(guideLocale, id) : `docs/guide/${id}.md` }
        // English (root): en_US, else the language the pack wrote it in (its first file)
        return guideLocale ? byLocale.get(guideLocale) ?? null : byLocale.get(SHOT_SOURCE_LOCALE) ?? [...byLocale.values()][0]
    }

    const enTitles = new Map<string, string>()
    for (const id of packIds) { enTitles.set(id, headingOf(readFileSync(join(root, sourceOf(id, null)!), "utf8"), id)) }
    for (const id of ids) {
        const file = sourceOf(id, null)!
        const markdown = expandPackGuides(readFileSync(join(root, file), "utf8"), packIds, enTitles)
        const page = ToSitePage(markdown, ids, icons, ShotResolver(SHOT_SOURCE_LOCALE, dirname(join(root, file)), 1, new Set()))
        enTitles.set(id, titleOf(page))
        writeFileSync(join(outDir, `${id}.md`), page)
    }
    const sidebarIndex = withPackGuides(index, packIds)
    writeFileSync(join(outDir, "index.md"), topPage(sidebarIndex, enTitles, null))

    for (const locale of LOCALES) {
        const dir = join(outDir, locale.site)
        mkdirSync(dir, { recursive: true })
        const titles = new Map(enTitles)
        for (const id of packIds) {
            const file = sourceOf(id, locale.guide)
            if (file) { titles.set(id, headingOf(readFileSync(join(root, file), "utf8"), id)) }
        }
        const missing: string[] = []
        const englishShots = new Set<string>()
        for (const id of ids) {
            const file = sourceOf(id, locale.guide)
            if (!file) { missing.push(id); continue }
            const markdown = expandPackGuides(readFileSync(join(root, file), "utf8"), packIds, titles)
            const page = ToSitePage(markdown, ids, icons, ShotResolver(locale.guide, dirname(join(root, file)), 2, englishShots))
            titles.set(id, titleOf(page))
            writeFileSync(join(dir, `${id}.md`), page)
        }
        writeFileSync(join(dir, "index.md"), topPage(sidebarIndex, titles, locale.site))
        if (missing.length) { console.info(`${locale.site}: not translated (English is shown): ${missing.join(", ")}`) }
        if (englishShots.size) { console.info(`${locale.site}: no screenshots in ${locale.guide} (English ones are shown): ${[...englishShots].join(", ")}`) }
    }
    writeFileSync(join(siteDir, "src/sidebar.gen.json"), `${JSON.stringify(sidebarIndex, null, 4)}\n`)
    const drafts = LOCALES.flatMap(l => globSync([`plugins/*/guides/${l.guide}/*.md`, `plugins/*/*/guides/${l.guide}/*.md`], { cwd: root })
        .map(f => basename(f, ".md")).filter(id => !ids.has(id)).map(id => `${l.site}/${id}`))
    if (drafts.length) { console.info(`drafts (not published): ${drafts.join(", ")}`) }
    console.info(`collected ${coreIds.size} guides${packIds.length ? ` and ${packIds.length} pack guides (${packIds.join(", ")})` : ""} into ${outDir}`)
}

/**
 * The sidebar's groups with the pack guides: each one at the end of the group of the core guide that has its topic's mark
 * (<!-- kazamap:pack-guides <topic> -->), "reference" when no core guide has it
 */
const withPackGuides = (index: Record<string, string[]>, packIds: string[]): Record<string, string[]> => {
    const groupOf = new Map<string, string>()
    for (const [group, ids] of Object.entries(index)) {
        for (const id of ids) {
            for (const [, topic] of readFileSync(join(root, "docs/guide", `${id}.md`), "utf8").matchAll(PACK_GUIDES_MARK_RE)) {
                if (!groupOf.has(topic)) { groupOf.set(topic, group) }
            }
        }
    }
    const out = Object.fromEntries(Object.entries(index).map(([g, ids]) => [g, [...ids]]))
    for (const id of packIds) {
        const topic = [...groupOf.keys()].find(t => id.endsWith(`-${t}`))
        const group = topic ? groupOf.get(topic)! : "reference"
        ;(out[group] ??= []).push(id)
    }
    return out
}

if (import.meta.url === `file://${process.argv[1]}`) { main() }
if (!existsSync(join(root, "docs/guide"))) { throw new Error(`docs/guide not found under ${root}`) }
