import type { GuideId } from "kazamap-shared/helpers/guide_refs"
import { Packs } from "kazamap-shared/plugin/registry"

// Bundles the guides (documents for DB administrators and operators) into the web UI so on-screen hints can open them.
// The core guides are English (docs/guide/<id>.md). Other languages come from packs (plugins/<pack>/guides/<locale>/<id>.md;
// inside a bundle pack: plugins/<bundle>/<pack>/guides/...). Japanese comes from the language pack ja_jp.
// Both are lazy import.meta.glob loads (separate chunks fetched only when opened).
// Paths are relative to webui/src/guides and point to the same place in development (the repository) and in the Docker builder (/app, /docs/guide, /plugins).
// Files of packs excluded by KAZAMAP_PLUGINS are also matched by glob (they only become chunks and are never read). Only packs in the build that passed validation (Packs) are used.
// The Docker build deletes excluded packs first (pack-list stage of webui/Dockerfile, bin/prune_plugins.mjs), so the bundle does not depend on how packs are placed.
const CORE = import.meta.glob<string>("../../../docs/guide/*.md", { query: "?raw", import: "default" })
const PACKS = import.meta.glob<string>(["../../../plugins/*/guides/*/*.md", "../../../plugins/*/*/guides/*/*.md"], { query: "?raw", import: "default" })

/** The pack directory above guides (relative to plugins/; <bundle>/<pack> inside a bundle pack) */
const PACK_PATH_RE = /\/plugins\/((?:[^/]+\/)?[^/]+)\/guides\/([^/]+)\/([^/]+)\.md$/

/** Language of the core guides */
export const CORE_GUIDE_LOCALE = "en_US"

export type { GuideId }

/**
 * Id of a guide a pack owns under its own name (e.g. jp-search, `<pack id>-<topic>`). Must not collide with a core guide id
 * (gen.mjs rejects it). The topic matches the marker in the core guide's section on features added by region packs (PACK_GUIDES_MARK_RE).
 */
export type PackGuideId = `${string}-${string}`
/** A guide that can be opened on screen (a core chapter, or a guide of a pack in the build) */
export type AnyGuideId = GuideId | PackGuideId

/** Shape of a pack guide id (same as PACK_GUIDE_ID_RE in gen.mjs) */
export const PACK_GUIDE_ID_RE = /^[a-z][a-z0-9_]{0,31}-[a-z0-9]+(?:-[a-z0-9]+)*$/
/**
 * Marker in a core guide where the list of pack guides goes (`<!-- kazamap:pack-guides search -->`); lists the pack guides whose id ends with `-<topic>`.
 * It is an HTML comment, so invisible on GitHub (the surrounding text should say these are guides of packs in the build). docs-site/scripts/collect.mts reads the same marker.
 */
export const PACK_GUIDES_MARK_RE = /^<!--\s*kazamap:pack-guides\s+([a-z0-9-]+)\s*-->$/gm

/** Directories of the packs in the build (dir in plugins.gen.ts; in priority order) */
const packDirs = () => Packs().map(p => p.dir).filter((d): d is string => typeof d === "string")

/** Guide files of the packs in the build (dir, locale, id) */
const packGuideFiles = () => {
    const dirs = packDirs()
    return Object.entries(PACKS)
        .map(([path, load]) => ({ m: path.match(PACK_PATH_RE), load }))
        .filter(x => x.m && dirs.includes(x.m[1]))
        .map(x => ({ dir: x.m![1], locale: x.m![2], id: x.m![3], load: x.load }))
        .sort((a, b) => dirs.indexOf(a.dir) - dirs.indexOf(b.dir) || a.locale.localeCompare(b.locale))
}

const isCoreGuide = (id: string): id is GuideId => Object.keys(CORE).some(path => path.endsWith(`/docs/guide/${id}.md`))

/** Ids of guides owned only by packs in the build (core ids excluded) */
export const PackGuideIds = (): PackGuideId[] =>
    [...new Set(packGuideFiles().map(f => f.id))].filter((id): id is PackGuideId => !isCoreGuide(id) && PACK_GUIDE_ID_RE.test(id)
        // The prefix must be the id of a pack in the build (same rule as gen.mjs)
        && Packs().some(p => p.manifest.id === id.slice(0, id.indexOf("-"))))

/** Whether id is a guide that can be opened on screen (a core chapter or a pack guide in the build; used for links inside guides) */
export const IsGuideId = (id: string): id is AnyGuideId => isCoreGuide(id) || PackGuideIds().includes(id as PackGuideId)

/**
 * Loads a guide in the screen language. Core chapters: the pack's translation, then the core English. Pack guides: screen language,
 * then English (en_US), then the language the pack wrote (the first one), so a pack author can write only in their own language.
 * Returns null when none exists. Markers (PACK_GUIDES_MARK_RE) in a core guide are replaced with a list of links to pack guides in the build (removed if there are none).
 */
export const LoadGuide = async (id: AnyGuideId, locale: string): Promise<{ markdown: string, locale: string } | null> => {
    const g = await loadRaw(id, locale)
    return g ? { ...g, markdown: await expandPackGuides(g.markdown, locale) } : null
}

const loadRaw = async (id: AnyGuideId, locale: string): Promise<{ markdown: string, locale: string } | null> => {
    // Look up by the actual directory of packs in the build (dir in plugins.gen.ts). Deriving the pack id from the directory name would let
    // guides under plugins/a/zz/guides/... (no manifest) or in packs that are not in the build show up as those of an included pack zz.
    const files = packGuideFiles().filter(f => f.id === id)
    const translated = files.find(f => f.locale === locale)
    if (translated) { return { markdown: await translated.load(), locale } }
    const core = Object.entries(CORE).find(([path]) => path.endsWith(`/docs/guide/${id}.md`))?.[1]
    if (core) { return { markdown: await core(), locale: CORE_GUIDE_LOCALE } }
    const fallback = files.find(f => f.locale === CORE_GUIDE_LOCALE) ?? files[0]
    return fallback ? { markdown: await fallback.load(), locale: fallback.locale } : null
}

/** Replaces markers with a list of pack guides ("- [title](id.md)"; the title is the first heading of the guide in the screen language) */
const expandPackGuides = async (markdown: string, locale: string): Promise<string> => {
    const marks = [...markdown.matchAll(PACK_GUIDES_MARK_RE)]
    if (!marks.length) { return markdown }
    const ids = PackGuideIds()
    const lists = new Map<string, string>()
    for (const [, topic] of marks) {
        if (lists.has(topic)) { continue }
        const lines = await Promise.all(ids.filter(id => id.endsWith(`-${topic}`)).map(async id => {
            const g = await loadRaw(id, locale)
            const title = g?.markdown.match(/^#\s+(.+)$/m)?.[1].replace(/`/g, "").trim() ?? id
            return `- [${title.replace(/[[\]]/g, "")}](${id}.md)`
        }))
        lists.set(topic, lines.join("\n"))
    }
    return markdown.replace(PACK_GUIDES_MARK_RE, (_m, topic: string) => lists.get(topic) ?? "")
}

/** Heading id (section "3.2 ..." -> sec-3-2). Section numbers are kept identical in translations, so the screen jumps by number. */
export const GuideSectionId = (section: string) => `sec-${section.replace(/\./g, "-")}`

/**
 * Chapter opened by the account menu's guide entry (current route -> chapter). Routes not in the table fall back to getting-started.
 * My account is a dialog over the screen and the menu cannot be pressed while it is open, so it is not listed (it opens from the "?" inside the dialog).
 */
const GUIDE_OF_ROUTE: Readonly<Record<string, GuideId>> = {
    "/tables": "tables",
    "/table/$uid": "tables",
    "/import": "import",
    "/import/$id": "import",
    "/layers": "layers",
    "/layer/$uid": "layers",
    "/map": "maps",
    "/map/$uid": "maps",
    "/map/draft": "maps",
    "/sql": "sql",
    "/admin/users": "users",
    "/admin/settings": "system-settings",
}

/** The chapter for the current screen (route id) */
export const GuideOfRoute = (routeId: string | undefined): GuideId =>
    (routeId && Object.hasOwn(GUIDE_OF_ROUTE, routeId) ? GUIDE_OF_ROUTE[routeId] : undefined) ?? "getting-started"
