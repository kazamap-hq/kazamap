// Golden test for error code -> guide location (shared/helpers/guide_refs.ts).
//
// - sections of table locations (e.g. "existing-db#7") exist as headings in the guide (docs/guide/<id>.md); renumbering a section makes this fail
// - section numbers of translations (plugins/<pack>/guides/<locale>/<id>.md) match the English version (links on screen jump by number; webui/src/guides).
//   Translations without an English version are skipped as drafts (not published to the docs site either). Guides a pack owns under its own name (<pack id>-<topic>)
//   are checked for section numbers across languages.
// - grouping and order (docs/guide/index.yaml): audiences are only user, admin and reference; ids exist in docs/guide; every docs/guide/*.md is listed exactly once; GUIDE_IDS has the same order
// - codes in the "Common errors" and "When it stops" tables of the guides are not missing from the mapping
// - extracting the code from an exception message ("CODE: text", JSON reason) and the one line printed by the CLI
//
//   cd api && npx tsx test/golden/guide_refs.ts
//
// Uses no DB or Redis. Translations are checked from everything in plugins/, regardless of the packs in the build (included in golden:common).
// Core CI runs with an empty plugins/, so the translation result is not written to the golden file; a mismatch only fails.

import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import yaml from "js-yaml"
import { compareGolden } from "./common"
import { ErrorCodeOf, GUIDE_IDS, GUIDE_REFS, GuideHintLine, GuideRefOf, ParseGuideRef, UPGRADE_GUIDE_REFS, WithGuideRef } from "kazamap-shared/helpers/guide_refs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../..")
const GOLDEN_PATH = path.join(HERE, "guide_refs.golden.json")

/** Section number at the start of a heading (read the same way as GuideSectionId in the web UI) */
const sectionsOf = (markdown: string): string[] =>
    markdown.split("\n").flatMap(l => l.match(/^#{1,6}\s+(\d+(?:\.\d+)*)\.?\s/)?.[1] ?? [])

/** Code in the first column of rows of tables whose first column heading is "Code" (error tables): | `DB_CONNECT_ERROR` | ... (reason is lower case: | `connect_failed` | ...). Permission tables and the like are not checked. */
const tableCodesOf = (markdown: string): string[] => {
    let inCodeTable = false
    let prevTable = false
    return markdown.split("\n").flatMap(l => {
        const isTable = l.startsWith("|")
        if (isTable && !prevTable) { inCodeTable = /^\|[^|]*\bCode\b/i.test(l) }
        prevTable = isTable
        return isTable && inCodeTable ? l.match(/^\|\s*`([A-Za-z][A-Za-z0-9_]+)`\s*\|/)?.[1] ?? [] : []
    })
}

/** Directories holding translations (plugins/<pack>/guides/<locale> and plugins/<pack>/<sub>/guides/<locale>; the same 2 levels as the glob in webui/src/guides) */
const translationDirs = (): string[] => {
    const plugins = path.join(ROOT, "plugins")
    if (!existsSync(plugins)) { return [] }
    const subdirs = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(dir, e.name))
    return subdirs(plugins).flatMap(pack => [pack, ...subdirs(pack)])
        .map(dir => path.join(dir, "guides"))
        .filter(existsSync)
        .flatMap(subdirs)
}

const translationsOf = (id: string): { file: string, markdown: string }[] =>
    translationDirs().flatMap(dir => {
        const file = path.join(dir, `${id}.md`)
        return existsSync(file) ? [{ file: path.relative(ROOT, file), markdown: readFileSync(file, "utf8") }] : []
    })

const failures: string[] = []

/** Whether the section numbers of a translation match the English version */
const checkTranslations = (id: string, sections: string[]) => {
    for (const t of translationsOf(id)) {
        if (JSON.stringify(sectionsOf(t.markdown)) !== JSON.stringify(sections)) { failures.push(`${t.file}: section numbers differ from docs/guide/${id}.md`) }
    }
}

// grouping and order (docs/guide/index.yaml)
const GUIDE_DIR = path.join(ROOT, "docs/guide")
const AUDIENCES = ["user", "admin", "reference"] as const
const guideFiles = readdirSync(GUIDE_DIR).filter(f => f.endsWith(".md")).map(f => f.replace(/\.md$/, "")).sort()
const indexRaw = yaml.load(readFileSync(path.join(GUIDE_DIR, "index.yaml"), "utf8")) as Record<string, unknown> | null
const index = Object.fromEntries(AUDIENCES.map(a => [a, Array.isArray(indexRaw?.[a]) ? (indexRaw[a] as unknown[]).map(String) : []]))
for (const key of Object.keys(indexRaw ?? {})) {
    if (!(AUDIENCES as readonly string[]).includes(key)) { failures.push(`docs/guide/index.yaml: no audience ${key} (only ${AUDIENCES.join(", ")})`) }
}
for (const a of AUDIENCES) {
    if (!Array.isArray(indexRaw?.[a])) { failures.push(`docs/guide/index.yaml: ${a} is not a list`) }
}
const indexIds = Object.values(index).flat()
for (const id of new Set(indexIds)) {
    if (indexIds.filter(x => x === id).length > 1) { failures.push(`docs/guide/index.yaml: ${id} is listed more than once`) }
    if (!guideFiles.includes(id)) { failures.push(`docs/guide/index.yaml: docs/guide/${id}.md for ${id} does not exist`) }
}
for (const id of guideFiles) {
    if (!indexIds.includes(id)) { failures.push(`docs/guide/${id}.md is not listed in docs/guide/index.yaml`) }
}
for (const id of GUIDE_IDS) {
    if (!indexIds.includes(id)) { failures.push(`${id} in GUIDE_IDS is not listed in docs/guide/index.yaml`) }
}
// GUIDE_IDS has the same order as index.yaml (in-guide links open inside the screen's guide panel)
if (JSON.stringify(GUIDE_IDS) !== JSON.stringify(indexIds)) { failures.push("GUIDE_IDS differs from the order of ids in docs/guide/index.yaml") }

// Guides not in GUIDE_IDS also have their translation section numbers checked
for (const id of guideFiles.filter(id => !(GUIDE_IDS as readonly string[]).includes(id))) {
    checkTranslations(id, sectionsOf(readFileSync(path.join(GUIDE_DIR, `${id}.md`), "utf8")))
}

// Guides a pack owns under its own name (`<pack id>-<topic>`; same shape as PACK_GUIDE_ID_RE in plugin-api/gen.mjs) are not treated as drafts
// even when the core has no English version. Section numbers are compared across languages (the base is en_US if present, otherwise the first language;
// pack authors may write in their own language only, so a missing en_US does not fail). Depends on the packs, so it is not written to the golden file.
// The prefix must be the id of some pack (a pack manifest in the location). This keeps old translations left in a pack after a core guide was renamed or deleted
// (e.g. map-search, whose core guide name also contains a hyphen) from being mistaken for pack guides.
const PACK_GUIDE_ID_RE = /^[a-z][a-z0-9_]{0,31}-[a-z0-9]+(?:-[a-z0-9]+)*$/
const packIdsOnDisk = (): Set<string> => {
    const plugins = path.join(ROOT, "plugins")
    if (!existsSync(plugins)) { return new Set() }
    const subdirs = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(dir, e.name))
    return new Set(subdirs(plugins).flatMap(pack => [pack, ...subdirs(pack)])
        .map(dir => path.join(dir, "kazamap-plugin.json"))
        .filter(existsSync)
        .flatMap(f => { const id = (JSON.parse(readFileSync(f, "utf8")) as { id?: unknown }).id; return typeof id === "string" ? [id] : [] }))
}
const packIds = packIdsOnDisk()
const isPackGuideId = (id: string) => PACK_GUIDE_ID_RE.test(id) && packIds.has(id.slice(0, id.indexOf("-")))
const packGuideIds = [...new Set(translationDirs().flatMap(dir => readdirSync(dir)
    .filter(f => f.endsWith(".md")).map(f => f.replace(/\.md$/, ""))
    .filter(id => !guideFiles.includes(id) && isPackGuideId(id))))].sort()
for (const id of packGuideIds) {
    const versions = translationsOf(id).sort((a, b) => Number(!a.file.includes("/guides/en_US/")) - Number(!b.file.includes("/guides/en_US/")))
    const base = versions[0]
    for (const t of versions.slice(1)) {
        if (JSON.stringify(sectionsOf(t.markdown)) !== JSON.stringify(sectionsOf(base.markdown))) { failures.push(`${t.file}: section numbers differ from ${base.file}`) }
    }
}
// Translations that match neither a core guide nor the shape of a pack guide are drafts (skipped). Depends on the packs, so it is not written to the golden file.
const drafts = translationDirs().flatMap(dir => readdirSync(dir)
    .filter(f => f.endsWith(".md") && !guideFiles.includes(f.replace(/\.md$/, "")) && !packGuideIds.includes(f.replace(/\.md$/, "")))
    .map(f => path.relative(ROOT, path.join(dir, f))))
if (drafts.length) { console.info("[GOLDEN] guide_refs drafts (skipped because there is no English version):", drafts.join(", ")) }
if (packGuideIds.length) { console.info("[GOLDEN] guide_refs pack guides (section numbers were compared between languages):", packGuideIds.join(", ")) }

const guides = GUIDE_IDS.map(id => {
    const markdown = readFileSync(path.join(GUIDE_DIR, `${id}.md`), "utf8")
    const sections = sectionsOf(markdown)
    checkTranslations(id, sections)
    const tableCodes = tableCodesOf(markdown)
    const missing = tableCodes.filter(code => !GUIDE_REFS[code])
    if (missing.length) { failures.push(`codes in the table of docs/guide/${id}.md are missing from the mapping: ${missing.join(", ")}`) }
    return { id, sections, table_codes: tableCodes, table_codes_missing: missing }
})

const refs = [...Object.entries(GUIDE_REFS), ...Object.entries(UPGRADE_GUIDE_REFS).map(([code, ref]) => [`${code} (upgrade)`, ref] as const)].map(([code, ref]) => {
    const { guide, section } = ParseGuideRef(ref)
    const found = !!section && !!guides.find(g => g.id === guide)?.sections.includes(section)
    if (!found) { failures.push(`${code}: the section ${ref} is not in the guide`) }
    return { code, ref, found }
})

const messages = [
    "SU_USER_IS_APP_USER: kazamap_app は db.yaml の普段のユーザです",
    "db_owner_role_cannot_set: kazamap_setup は kazamap_abc に SET ROLE できません",
    "db_schema_owner_mismatch: スキーマ kazamap_abc の持ち主が db.yaml の system_role ではありません",
    JSON.stringify({ position: "DB_HELPER", reason: "connect_failed", message: "password authentication failed" }),
    JSON.stringify({ position: "DB_MIGRATE", reason: "db_version_too_new", dbVersion: "0.1.0", apiVersion: "0.0.9" }),
    "DB_CONFIG_FILE_NOT_FOUND",
    "connect ECONNREFUSED 127.0.0.1:5432",
]

if (failures.length) {
    console.error("[GOLDEN] guide_refs", failures.join("\n"))
    process.exit(1)
}

compareGolden(GOLDEN_PATH, {
    failures,
    index,
    guides,
    refs,
    lookups: ["DB_CONNECT_ERROR", "migrate_error:relation exists", "DONE", "", null].map(code => ({ code, ref: GuideRefOf(code) ?? null, response: WithGuideRef(code) })),
    messages: messages.map(message => ({ message, code: ErrorCodeOf(message) ?? null, hint: GuideHintLine(message) ?? null, upgrade_hint: GuideHintLine(message, { upgrade: true }) ?? null })),
})
