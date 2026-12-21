import { toString } from "hast-util-to-string"
import { visit } from "unist-util-visit"

// Gives a numbered heading ("3.2 App user", "3.2. …") the id sec-3-2, the same as the in-app guide
// (webui/src/components/guide.tsx and GuideSectionId in webui/src/guides). The id doesn't depend on the language,
// so a link to a section works in every translation. Headings without a number keep Astro's slug.
export const RehypeSectionIds = () => tree => {
    visit(tree, "element", node => {
        if (!/^h[1-6]$/.test(node.tagName)) { return }
        const section = toString(node).match(/^(\d+(?:\.\d+)*)\.?\s/)?.[1]
        if (section) { node.properties.id = `sec-${section.replace(/\./g, "-")}` }
    })
}
