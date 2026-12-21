// The docs site. Content is written into src/content/docs by scripts/collect.mts (npm run build runs it first).
// Versions: each release tag is built on its own and stacked under a path.
//   DOCS_BASE=/v0.1/ npm run build   → links and assets under /v0.1/ (the latest is also built with the default base "/")
import { readFileSync } from "node:fs"
import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"
import { GROUPS, GroupTranslations, LOCALES } from "./src/groups.mjs"
import { RehypeSectionIds } from "./src/rehype-section-ids.mjs"

// docs/guide/index.yaml with the packs' own guides (scripts/collect.mts writes it; npm run dev and build run collect first)
const index = JSON.parse(readFileSync(new URL("./src/sidebar.gen.json", import.meta.url), "utf8"))

export default defineConfig({
    site: process.env.DOCS_SITE ?? "https://docs.kazamap.com",
    base: process.env.DOCS_BASE ?? "/",
    trailingSlash: "always",
    markdown: { rehypePlugins: [RehypeSectionIds] },
    integrations: [
        starlight({
            title: "kazamap",
            defaultLocale: "root",
            locales: {
                root: { label: "English", lang: "en" },
                ...Object.fromEntries(LOCALES.map(l => [l.site, { label: l.label, lang: l.lang }])),
            },
            sidebar: GROUPS.filter(g => index[g.key]?.length).map(g => ({
                label: g.label,
                translations: GroupTranslations(g),
                items: index[g.key],
            })),
            customCss: ["./src/site.css"],
            lastUpdated: false,
            pagination: false,
        }),
    ],
})
