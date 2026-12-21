// Used only in the Docker build (the pack-list stage of webui/Dockerfile): deletes packs that are not part of the build
// (those excluded by KAZAMAP_PLUGINS) from the pack location (/plugins).
//
// The web UI picks up the languages, guides and UI fonts of the packs under plugins/ with import.meta.glob (src/locales/keys.ts,
// src/guides/index.ts, src/manager/ui_fonts.ts). Only packs in the build are used, but glob also makes chunks of packs that are merely present,
// so the bundle contents and names depend on what is in the location. With KAZAMAP_PLUGINS=none and packs present, the bundle differs from a pack-less build
// and no longer matches the error report manifest (built from a pack-less checkout), so every report from the screen was discarded.
//
//   node bin/prune_plugins.mjs <pack list (output of gen.mjs --list0)> <location>
//
// Keeps only the directories of packs in the list, and directories of bundle packs that contain them (packs inside a bundle that are not in the list are deleted).
// Do not run this in local development (the repository's plugins/): it deletes packs.
import fs from "node:fs"
import path from "node:path"

const [listFile, pluginsDir] = process.argv.slice(2)
if (!listFile || !pluginsDir) {
    console.error("usage: node bin/prune_plugins.mjs <packs.list0> <plugins dir>")
    process.exit(2)
}
if (!fs.existsSync(pluginsDir)) { process.exit(0) }

const root = path.resolve(pluginsDir)
const keep = fs.readFileSync(listFile, "utf8").split("\0").filter(Boolean).map(p => path.resolve(p))
/** Whether dir is a kept pack or contains one */
const holdsKept = dir => keep.some(k => k === dir || k.startsWith(dir + path.sep))
const isPack = dir => fs.existsSync(path.join(dir, "kazamap-plugin.json"))

const removed = []
for (const top of fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory())) {
    const dir = path.join(root, top.name)
    if (!holdsKept(dir)) {
        fs.rmSync(dir, { recursive: true, force: true })
        removed.push(top.name)
        continue
    }
    // A kept pack itself is left alone. For a bundle pack, delete the packs inside it that are not in the list (glob looks down to plugins/*/*/...).
    if (keep.includes(dir)) { continue }
    for (const sub of fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory())) {
        const subDir = path.join(dir, sub.name)
        if (isPack(subDir) && !holdsKept(subDir)) {
            fs.rmSync(subDir, { recursive: true, force: true })
            removed.push(`${top.name}/${sub.name}`)
        }
    }
}
console.log(`[prune_plugins] removed: ${removed.join(", ") || "(none)"}`)
