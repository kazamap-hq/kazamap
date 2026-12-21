// Writes src/guide-icons.json: the SVG of the icons the guides mark as :icon-name:.
// The names and the icons come from webui/src/components/guide_icon_slots.ts (the in-app guide draws the same icons):
// each name is a meaning name of webui/src/resources/icons/index.ts (Icon.Table…), followed to its Material Symbols path
// (ms_paths.ts, viewBox "0 -960 960 960") or to its own drawing (custom_svgs.ts, viewBox "0 0 24 24").
// Run it (npm run icons) when that table or an icon changes; collect fails while the JSON is behind.
// The JSON is checked in, so building the docs site doesn't need webui.
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "../..")
const iconsDir = join(root, "webui/src/resources/icons")

export type GuideIcon = { viewBox: string, svg: string }

/** name → meaning name (Icon.X), read from GUIDE_ICONS in guide_icon_slots.ts */
export const ReadGuideIconNames = (): Record<string, string> => {
    const source = readFileSync(join(root, "webui/src/components/guide_icon_slots.ts"), "utf8")
    const table = source.match(/GUIDE_ICONS[^=]*=\s*\{([\s\S]*?)\n\}/)?.[1]
    if (!table) { throw new Error("GUIDE_ICONS not found in guide_icon_slots.ts") }
    const names: Record<string, string> = {}
    for (const m of table.matchAll(/^\s*(?:"([^"]+)"|([\w]+)):\s*Icon\.(\w+),/gm)) {
        names[m[1] ?? m[2]] = m[3]
    }
    return names
}

/** meaning name → the SVG, following index.ts (MsIcon("x") / CustomIcon("X") / another meaning name) */
const resolveIcon = (meaning: string): GuideIcon => {
    const index = readFileSync(join(iconsDir, "index.ts"), "utf8")
    const msPaths = readFileSync(join(iconsDir, "ms_paths.ts"), "utf8")
    const custom = readFileSync(join(iconsDir, "custom_svgs.ts"), "utf8")
    const seen = new Set<string>()
    let name = meaning
    for (;;) {
        if (seen.has(name)) { throw new Error(`icons/index.ts: ${meaning} refers to itself`) }
        seen.add(name)
        const def = index.match(new RegExp(`^export const ${name} = (.+)$`, "m"))?.[1]
        if (!def) { throw new Error(`icons/index.ts: no ${name}`) }
        const ms = def.match(/^(?:MsIcon|RotatedMsIcon)\("([a-z0-9_]+)"/)?.[1]
        if (ms) {
            const d = msPaths.match(new RegExp(`^\\s*${ms}: "([^"]+)",$`, "m"))?.[1]
            if (!d) { throw new Error(`ms_paths.ts: no ${ms} (run node bin/ms_icons.mjs in webui)`) }
            return { viewBox: "0 -960 960 960", svg: `<path d="${d}"/>` }
        }
        const own = def.match(/^CustomIcon\("(\w+)"/)?.[1]
        if (own) {
            const svg = custom.match(new RegExp(`^\\s*${own}: \`([^\`]+)\`,$`, "m"))?.[1]
            if (!svg) { throw new Error(`custom_svgs.ts: no ${own}`) }
            // The mask ids (__ID__) only have to be unique on the page: name them after the guide name
            return { viewBox: "0 0 24 24", svg: svg.replace(/__ID__/g, `guide-${own}`) }
        }
        const alias = def.match(/^(\w+)$/)?.[1]
        if (!alias) { throw new Error(`icons/index.ts: can't read ${name} = ${def}`) }
        name = alias
    }
}

const main = () => {
    const icons: Record<string, GuideIcon> = {}
    for (const [name, meaning] of Object.entries(ReadGuideIconNames())) { icons[name] = resolveIcon(meaning) }
    const out = join(root, "docs-site/src/guide-icons.json")
    writeFileSync(out, JSON.stringify(icons, null, 2) + "\n")
    console.info(`wrote ${Object.keys(icons).length} icons to ${out}`)
}

if (import.meta.url === `file://${process.argv[1]}`) { main() }
