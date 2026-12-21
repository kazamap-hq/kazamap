// Golden test for the "?" of settings items (HELP_REFS in shared/helpers/help_refs.ts).
//
// - the guide of each table location (e.g. "system-settings#6.1") is in GUIDE_IDS and the section exists as a heading in the guide (docs/guide/<id>.md); renumbering a section makes this fail.
//   Whether translation section numbers match English is checked by the guide_refs golden.
// - core help.texts (webui/src/locales/en_US/help.ts) is not empty and its ids are in HELP_REFS. Missing or extra translations are checked by the language pack check (plugin-api/check.ts).
// - every id in HELP_REFS is used somewhere in webui/src (ids that are no longer used are not kept)
// - an id not in help.texts is passed with its sentence by the caller (the settings screen uses existing sentences in views/setup). Which ones is written to the golden file.
//
//   cd api && npx tsx test/golden/help_refs.ts
//
// Uses no DB or Redis (included in golden:common).

import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { GUIDE_IDS, ParseGuideRef } from "kazamap-shared/helpers/guide_refs"
import { HELP_REFS } from "kazamap-shared/helpers/help_refs"
import HELP_EN_US from "../../../webui/src/locales/en_US/help"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../..")
const GOLDEN_PATH = path.join(HERE, "help_refs.golden.json")
const WEBUI_SRC = path.join(ROOT, "webui/src")

/** Section number at the start of a heading (read the same way as GuideSectionId in the web UI; same as the guide_refs golden) */
const sectionsOf = (markdown: string): string[] =>
    markdown.split("\n").flatMap(l => l.match(/^#{1,6}\s+(\d+(?:\.\d+)*)\.?\s/)?.[1] ?? [])

const failures: string[] = []
const sectionsCache = new Map<string, string[]>()
const sectionsOfGuide = (id: string): string[] => {
    if (!sectionsCache.has(id)) { sectionsCache.set(id, sectionsOf(readFileSync(path.join(ROOT, "docs/guide", `${id}.md`), "utf8"))) }
    return sectionsCache.get(id)!
}

// the .ts and .tsx of webui/src (locales excluded; ids must be written as plain strings)
const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { return p === path.join(WEBUI_SRC, "locales") ? [] : sourceFiles(p) }
    return /\.tsx?$/.test(e.name) ? [p] : []
})
const sources = sourceFiles(WEBUI_SRC).map(file => ({ file: path.relative(ROOT, file), text: readFileSync(file, "utf8") }))

const LOCALES = { en_US: HELP_EN_US.texts } as Record<string, Record<string, string>>
const helpIds = Object.keys(HELP_REFS)

const refs = Object.entries(HELP_REFS as Record<string, string | null>).map(([id, ref]) => {
    let found: boolean | null = null
    if (ref) {
        const { guide, section } = ParseGuideRef(ref as Parameters<typeof ParseGuideRef>[0])
        if (!(GUIDE_IDS as readonly string[]).includes(guide)) {
            failures.push(`${id}: the guide ${guide} of ${ref} is not in GUIDE_IDS`)
            found = false
        } else {
            found = !!section && sectionsOfGuide(guide).includes(section)
            if (!found) { failures.push(`${id}: the section ${ref} is not in docs/guide/${guide}.md`) }
        }
    }
    const usedIn = sources.filter(s => s.text.includes(`"${id}"`)).map(s => s.file).sort()
    if (!usedIn.length) { failures.push(`${id}: not used anywhere in webui/src`) }
    const text = Object.keys(LOCALES).every(locale => id in LOCALES[locale]) ? "help.texts" : "caller"
    return { id, ref, found, text, used_in: usedIn }
})

// ids and sentences of help.texts
for (const [locale, texts] of Object.entries(LOCALES)) {
    for (const [id, text] of Object.entries(texts)) {
        if (!helpIds.includes(id)) { failures.push(`${locale} help.texts.${id}: not in HELP_REFS`) }
        if (!text.trim()) { failures.push(`${locale} help.texts.${id}: the text is empty`) }
    }
}
for (const [locale, help] of Object.entries({ en_US: HELP_EN_US })) {
    if (!help.aria.includes("{label}")) { failures.push(`${locale} help.aria has no {label}`) }
    if (!help.more.trim()) { failures.push(`${locale} help.more is empty`) }
}

if (failures.length) {
    console.error("[GOLDEN] help_refs", failures.join("\n"))
    process.exit(1)
}

compareGolden(GOLDEN_PATH, {
    failures,
    refs,
    texts: Object.fromEntries(Object.entries(LOCALES).map(([locale, texts]) => [locale, Object.keys(texts).sort()])),
})
