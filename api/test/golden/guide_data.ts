// Builds and checks the guide "List of open data" (data) from the scenarios of region packs. The generated md is kept in git.
//
// - outputs (all created by this script; do not edit by hand):
//   - the core English guide docs/guide/data.md and its translations (ja_JP is plugins/all_jp/ja_jp/guides/ja_JP/data.md): only the world-wide layer, plus a marker for the pack list
//     `<!-- kazamap:pack-guides data -->` (webui/src/guides and docs-site replace it with links to the guides of the packs in the build)
//   - per-pack guides `<pack id>-data` (e.g. jp-data, us-data): English goes to that pack's guides/en_US/; other languages (those in T) go to that pack,
//     or to the pack in the same bundle that has guides/<locale>/ (ja_jp for Japanese). Languages with no place are not created.
// - source: packs in plugins.gen.ts (plugin-api/gen.mjs) and the scenarios and scenarioGroups of the world-wide layer (shared/plugin/global)
// - listed: what can be chosen and fetched on screen (acquire), what is downloaded and handed over (guide), what is registered and downloaded (registration).
//   Column presets alone (e.g. the column name table of National Land Numerical Information) are not listed.
//
//   cd api && npx tsx test/golden/guide_data.ts           checks that regenerating gives the same files (fails if different)
//   cd api && UPDATE_GOLDEN=1 npx tsx test/golden/guide_data.ts   writes the files
//
// Uses no DB or Redis. When not all packs in plugins/ are in the build (core CI with gen.mjs --none, etc.), the check is skipped because the list changes.

import "ansuko/plugins/prototype"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { PLUGIN_MODULES } from "kazamap-shared/plugins.gen"
import { Packs, ScenarioEntries, ScenarioGroups } from "kazamap-shared/plugin/registry"
import type { ScenarioDef } from "kazamap-shared/plugin/types"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../..")

/** Languages and places the core guide is written to (English is the source; the Japanese version lives in the ja_jp pack's translations) */
const OUTPUTS = [
    { locale: "en_US", file: path.join(ROOT, "docs/guide/data.md") },
    { locale: "ja_JP", file: path.join(ROOT, "plugins/all_jp/ja_jp/guides/ja_JP/data.md") },
] as const
type Locale = (typeof OUTPUTS)[number]["locale"]
const LOCALES: Locale[] = OUTPUTS.map(o => o.locale)
const PLUGINS_DIR = path.join(ROOT, "plugins")

/** IDs of the region packs in plugins/ (kind region or omitted in kazamap-plugin.json; bundled packs are also searched) */
const pluginRegionIds = (): string[] => {
    const root = path.join(ROOT, "plugins")
    if (!existsSync(root)) { return [] }
    const dirs = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(root, e.name))
    const all = dirs.flatMap(d => [d, ...readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(d, e.name))])
    return all.flatMap(d => {
        const f = path.join(d, "kazamap-plugin.json")
        if (!existsSync(f)) { return [] }
        const m = JSON.parse(readFileSync(f, "utf8")) as { id?: string, kind?: string }
        return m.id && (m.kind ?? "region") === "region" ? [m.id] : []
    })
}

const T = {
    en_US: {
        title: "Public data list",
        intro: [
            "> For: anyone who wants to know which public datasets kazamap can import, and under which license.",
            "> Generated from the global layers (`shared/plugin/global`) by `api/test/golden/guide_data.ts`. Do not edit by hand; run `UPDATE_GOLDEN=1 npx tsx test/golden/guide_data.ts` in `api/` after changing them.",
            "",
            "---",
            "",
            "## 1. About this list",
            "",
            "These are the public datasets you can pick under \"Import open data\" in the import screen. Which ones appear depends on the countries and regions enabled in System settings (the global ones always appear). This page lists the global ones; each region pack lists its own in its guide (§3).",
            "",
            "- **Fetch**: kazamap downloads the data from the publisher when you import it (the administrator can turn this off with `import.scenario_fetch`)",
            "- **Download**: you download the file from the publisher yourself and hand it to kazamap. The import screen shows the steps",
            "- **Register**: the publisher requires registration before you can download",
            "",
            "Check the publisher's terms before you use or publish the data. The license class is a summary; the full terms are shown in the import screen and on the publisher's page (the data name links to it), and the publisher's terms always win.",
        ],
        columns: "| Data | Publisher | License class | How |",
        how: { acquire: "Fetch", guide: "Download", registration: "Register" },
        extension: " (extension pack)",
        global: "Global",
        packsHeading: "Region packs",
        packsBody: "Each region pack lists its public data in its own guide. The guides of the packs in this kazamap are listed here (nothing is listed when the build has none):",
        packTitle: (name: string) => `Public data list: ${name}`,
        packIntro: (name: string, id: string) => [
            `> For: anyone who wants to know which public datasets of the ${name} pack kazamap can import, and under which license.`,
            `> Generated from the \`${id}\` pack by \`api/test/golden/guide_data.ts\` in kazamap. Do not edit by hand; run \`UPDATE_GOLDEN=1 npx tsx test/golden/guide_data.ts\` in \`api/\` after changing the pack.`,
            "",
            "---",
            "",
            "## 1. About this list",
            "",
            "These are the datasets of this pack you can pick under \"Import open data\" in the import screen, when its country or region is enabled in System settings. How to read the table (Fetch, Download, Register, the license class) is in [Public data list](data.md) §1.",
        ],
        classes: {
            public_domain: "Public domain", open: "Open data", share_alike: "Share-alike", commercial_ok: "Commercial use allowed (publisher's terms)",
            noncommercial: "Non-commercial only", partial: "Some terms apply", usage_dependent: "Depends on use",
        },
        count: (n: number) => `${n} datasets.`,
    },
    ja_JP: {
        title: "公開データの一覧",
        intro: [
            "> 対象：kazamap で取り込める公開データと、そのライセンスを知りたい人。",
            "> 英語版はコアの [`docs/guide/data.md`](../../../../../docs/guide/data.md)。どちらも全世界の層（`shared/plugin/global`）から `api/test/golden/guide_data.ts` が作る。直接編集せず、全世界の層を変えたら `api/` で `UPDATE_GOLDEN=1 npx tsx test/golden/guide_data.ts` を流すこと。",
            "",
            "---",
            "",
            "## 1. この一覧について",
            "",
            "取り込みの画面の「公開データを取り込む」で選べるデータの一覧です。出てくるのは、システム設定で選んだ国・地域のデータです（全世界のデータはいつも出ます）。このページは全世界のデータだけで、地域のパックのデータはそれぞれのパックの手引きにあります（§3）。",
            "",
            "- **取得**：取り込むときに、kazamap が配布元から取ってきます（管理者は `import.scenario_fetch` で止められます）",
            "- **ダウンロード**：配布元からファイルを自分でダウンロードして、kazamap に渡します。手順は取り込みの画面に出ます",
            "- **登録**：ダウンロードの前に、配布元での登録が要ります",
            "",
            "使う前・公開する前に、配布元の利用条件を確認してください。ライセンスの区分は目安です。条件の全文は取り込みの画面と配布元のページ（データの名前のリンク）にあり、配布元の条件が優先します。",
        ],
        columns: "| データ | 配布元 | ライセンスの区分 | 取り方 |",
        how: { acquire: "取得", guide: "ダウンロード", registration: "登録" },
        extension: "（拡張パック）",
        global: "全世界",
        packsHeading: "地域のパック",
        packsBody: "地域のパックの公開データは、それぞれのパックの手引きにあります。この kazamap に入っているパックの手引きを下に並べます（入っていなければ何も出ません）：",
        packTitle: (name: string) => `公開データの一覧：${name}`,
        packIntro: (name: string, id: string) => [
            `> 対象：${name}のパックで kazamap が取り込める公開データと、そのライセンスを知りたい人。`,
            `> kazamap の \`api/test/golden/guide_data.ts\` が \`${id}\` のパックから作る。直接編集せず、パックを変えたら \`api/\` で \`UPDATE_GOLDEN=1 npx tsx test/golden/guide_data.ts\` を流すこと。`,
            "",
            "---",
            "",
            "## 1. この一覧について",
            "",
            "システム設定でこのパックの国・地域を選んだとき、取り込みの画面の「公開データを取り込む」で選べるデータの一覧です。表の読み方（取得・ダウンロード・登録・ライセンスの区分）は[公開データの一覧](data.md)の §1 にあります。",
        ],
        classes: {
            public_domain: "パブリックドメイン", open: "オープンデータ", share_alike: "継承", commercial_ok: "商用で使える（配布元の約款）",
            noncommercial: "非商用のみ", partial: "一部に利用条件あり", usage_dependent: "使い方によって条件あり",
        },
        count: (n: number) => `${n} 件。`,
    },
} satisfies Record<Locale, unknown>

const localized = (text: Record<string, string> | undefined, locale: Locale): string =>
    text?.[locale] ?? text?.en_US ?? Object.values(text ?? {})[0] ?? ""

const howOf = (s: ScenarioDef): keyof typeof T.en_US.how | null =>
    s.acquire ? "acquire" : s.registration ? "registration" : s.guide ? "guide" : null

/** Characters allowed in a table cell (removes | and line breaks) */
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim()

const regionName = (id: string, locale: Locale) =>
    id === "global" ? T[locale].global : localized(Packs().find(p => p.manifest.id === id)?.manifest.name, locale) || id

/** Table of a region (pack id or global), from "## n. name" */
const renderRegion = (region: string, n: number, locale: Locale): string[] => {
    const t = T[locale]
    const groups = ScenarioGroups()
    const rows = ScenarioEntries().flatMap(e => { const how = howOf(e.scenario); return how && e.region === region ? [{ ...e, how }] : [] })
    const lines = ["", `## ${n}. ${regionName(region, locale)}`, "", t.count(rows.length), "", t.columns, "|---|---|---|---|"]
    for (const { scenario: s, how } of rows) {
        const group = groups.find(g => g.id === s.group)
        const title = `${group ? `${localized(group.label, locale)} › ` : ""}${localized(s.title, locale)}`
        const ext = s.extension || group?.extension ? t.extension : ""
        const link = /^https?:\/\//.test(s.homepage) ? `[${cell(title)}](${s.homepage})` : cell(title)
        // The license text (s.license) is long and has no translation, so only the class is shown. See the original on the import screen and the distributor's page.
        lines.push(`| ${link}${ext} | ${cell(localized(s.publisher, locale))} | ${t.classes[s.licenseClass]} | ${t.how[how]} |`)
    }
    return lines
}

/** Core guide: the world-wide layer and the marker for pack guides */
const renderCore = (locale: Locale): string => {
    const t = T[locale]
    return [`# ${t.title}`, "", ...t.intro, ...renderRegion("global", 2, locale),
        "", `## 3. ${t.packsHeading}`, "", t.packsBody, "", "<!-- kazamap:pack-guides data -->"].join("\n") + "\n"
}

/** Pack guide (<pack id>-data) */
const renderPack = (id: string, locale: Locale): string => {
    const t = T[locale]
    const name = regionName(id, locale)
    return [`# ${t.packTitle(name)}`, "", ...t.packIntro(name, id), ...renderRegion(id, 2, locale)].join("\n") + "\n"
}

/** Where pack guides go (dir relative to plugins/ -> guides/<locale>/). en_US goes to that pack; others go to that pack or to a pack in the same bundle that has guides/<locale>/ */
const packGuideFile = (dir: string, id: string, locale: Locale): string | null => {
    const file = (d: string) => path.join(PLUGINS_DIR, d, "guides", locale, `${id}-data.md`)
    if (locale === "en_US" || existsSync(path.join(PLUGINS_DIR, dir, "guides", locale))) { return file(dir) }
    const bundle = dir.includes("/") ? dir.split("/")[0] : null
    if (!bundle) { return null }
    const sibling = readdirSync(path.join(PLUGINS_DIR, bundle), { withFileTypes: true })
        .filter(e => e.isDirectory() && existsSync(path.join(PLUGINS_DIR, bundle, e.name, "guides", locale))).map(e => `${bundle}/${e.name}`).sort()[0]
    return sibling ? file(sibling) : null
}

const built = new Set(PLUGIN_MODULES.map(m => String((m.manifest as { id?: string }).id)))
const missing = pluginRegionIds().filter(id => !built.has(id))
if (missing.length) {
    console.info("[GOLDEN]", `guide_data: not all packs in plugins/ are in the build (${missing.join(", ")}); skipping the check. Run node ../plugin-api/gen.mjs to include them all, then run again`)
    process.exit(0)
}

// Outputs: the core guide (per language) and the guides of packs that have scenarios (per language; only languages that have a place)
const packsWithData = [...new Set(ScenarioEntries().filter(e => e.region !== "global" && howOf(e.scenario)).map(e => e.region))]
const files: { file: string, text: string }[] = [
    ...OUTPUTS.map(({ locale, file }) => ({ file, text: renderCore(locale) })),
    ...packsWithData.flatMap(id => {
        const dir = Packs().find(p => p.manifest.id === id)?.dir
        if (typeof dir !== "string") { return [] }
        return LOCALES.flatMap(locale => {
            const file = packGuideFile(dir, id, locale)
            return file ? [{ file, text: renderPack(id, locale) }] : []
        })
    }),
]

let failed = false
for (const { file, text } of files) {
    const rel = path.relative(ROOT, file)
    if (process.env.UPDATE_GOLDEN === "1" || !existsSync(file)) {
        mkdirSync(path.dirname(file), { recursive: true })
        writeFileSync(file, text)
        console.info("[GOLDEN]", `written: ${rel}`)
    } else if (readFileSync(file, "utf8") !== text) {
        writeFileSync(file.replace(/\.md$/, ".actual.md"), text)
        console.error("[GOLDEN]", `mismatch: ${rel} (differs from what is rebuilt from the packs; write it with UPDATE_GOLDEN=1)`)
        failed = true
    } else {
        console.info("[GOLDEN]", `ok ${rel}`)
    }
}
process.exit(failed ? 1 : 0)
