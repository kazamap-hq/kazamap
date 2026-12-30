// Turns blank basemaps written by build.ts (or exported from a kazamap) into the assets of one release: checks them, gives the PMTiles names of their own, and
// prints what the region packs need. Nothing is uploaded.
//
//   cd api && npx tsx tools/basemap_release/release.ts --tag <tag> --out <dir> <description.json> [<description.json> ...]
//
//   --tag <tag>   Tag of the release (the date it is made, YYYY-MM-DD; a second one on the same day gets -2).
//   --out <dir>   A new directory for the assets.
//   --repo <r>    GitHub repository the URLs point at (default kazamap-hq/kazamap-basemaps).
//
// The PMTiles is read from the directory of its description. Written to --out:
//   <id>.json and <id>-<tag>.pmtiles for each basemap, SHA256SUMS, and next to the directory <dir>.notes.md (text of the release)
//
// A basemap is not accepted when it differs from the pack in this build (layers, masters, source boundaries): it would be marked out of date from the first day.

import { createHash } from "node:crypto"
import { constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { copyFile } from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import _ from "ansuko"
import { ParseBasemapPackage, CheckBasemapPackageTarget } from "kazamap-shared/helpers/basemap_package"
import { GeneratedBasemapEntries, MasterOf, ScenarioOf } from "kazamap-shared/plugin/registry"
import type { BasemapPackage } from "kazamap-shared/types/basemap_package"
import { PackDataDirs } from "../../src/manager/region_masters"
import { CheckBasemapPmtiles } from "../../../tile-server/src/manager/basemap_check"

const { values: options, positionals } = parseArgs({
    allowPositionals: true,
    options: { tag: { type: "string" }, out: { type: "string" }, repo: { type: "string", default: "kazamap-hq/kazamap-basemaps" } },
})
if (!options.tag || !/^\d{4}-\d{2}-\d{2}(-[2-9])?$/.test(options.tag) || !options.out || !positionals.length || !/^[\w.-]+\/[\w.-]+$/.test(options.repo)) {
    console.error("usage: npx tsx tools/basemap_release/release.ts --tag <YYYY-MM-DD> --out <new dir> <description.json> ...")
    process.exit(2)
}
const tag = options.tag
const outDir = path.resolve(options.out)
const notesFile = `${outDir}.notes.md`
for (const f of [outDir, notesFile]) {
    if (existsSync(f)) { throw new Error(`${f} already exists`) }
}
const sha256 = (v: string | Buffer) => createHash("sha256").update(v).digest("hex")

/** Reason why a basemap is out of date for the pack in this build (null: up to date). The same inputs as the staleness marker, except the dates of the layers. */
const outdated = (pkg: BasemapPackage, { def, pack }: ReturnType<typeof GeneratedBasemapEntries>[number]): string | null => {
    if (pkg.built_with.definition !== sha256(JSON.stringify(def.layers))) { return "the layers of the pack have changed" }
    for (const id of _.uniq(def.layers.map(l => l.master))) {
        const data = MasterOf(id)?.file
        const file = data && pack.dir && PackDataDirs(pack.dir).map(d => path.join(d, data)).find(f => existsSync(f))
        if (!file) { throw new Error(`the data of ${id} was not found`) }
        if (pkg.built_with.masters[id]?.sha256 !== sha256(readFileSync(file))) { return `the master ${id} has changed` }
    }
    const scenarios = _.uniq(def.layers.flatMap(l => l.detail ? [l.detail.scenario] : []))
    const changed = scenarios.find(id => pkg.built_with.details[id] !== ScenarioOf(id)?.version)
    return changed ? `the source boundaries ${changed} have changed` : null
}

// Everything is checked before anything is written
const accepted: { pkg: BasemapPackage, source: string, label: string }[] = []
for (const arg of positionals) {
    const file = path.resolve(arg)
    const fail = (reason: string): never => { throw new Error(`${file}: ${reason}`) }
    const parsed = ParseBasemapPackage(readFileSync(file, "utf8"))
    const pkg = parsed.package ?? fail(parsed.error!)
    const entry = GeneratedBasemapEntries().find(e => e.def.id === pkg.basemap_id) ?? fail(`no region pack in this build has "${pkg.basemap_id}"`)
    if (accepted.some(a => a.pkg.basemap_id === pkg.basemap_id)) { fail(`"${pkg.basemap_id}" is given twice`) }
    const source = path.join(path.dirname(file), pkg.file)
    const reason = CheckBasemapPackageTarget(pkg, entry.def) ?? await CheckBasemapPmtiles(source, pkg) ?? outdated(pkg, entry)
    if (reason) { fail(reason) }
    if (/^dev$|-dirty$/.test(pkg.generator.kazamap)) { console.warn(`warning: ${pkg.basemap_id} was built by "${pkg.generator.kazamap}", not by a committed version of kazamap`) }
    accepted.push({ pkg: { ...pkg, file: `${pkg.basemap_id}-${tag}.pmtiles`, attribution: entry.def.attribution }, source, label: entry.def.label.en_US ?? pkg.basemap_id })
}

mkdirSync(outDir, { recursive: true })
const sums: string[] = []
const snippets: string[] = []
for (const { pkg, source } of accepted) {
    const description = `${JSON.stringify(pkg, null, 2)}\n`
    // What is published goes through the reader's rules once more, with the new name
    const again = ParseBasemapPackage(description)
    if (!again.package) { throw new Error(`${pkg.basemap_id}: ${again.error}`) }
    const pmtiles = path.join(outDir, pkg.file)
    await copyFile(source, pmtiles, constants.COPYFILE_EXCL)
    const reason = await CheckBasemapPmtiles(pmtiles, pkg)
    if (reason) { throw new Error(`${pmtiles}: ${reason}`) }
    writeFileSync(path.join(outDir, `${pkg.basemap_id}.json`), description, { flag: "wx" })
    sums.push(`${sha256(description)}  ${pkg.basemap_id}.json`, `${pkg.sha256}  ${pkg.file}`)
    snippets.push(`${pkg.basemap_id}:\n${[
        "prebuilt: {",
        `    url: "https://github.com/${options.repo}/releases/download/${tag}/${pkg.basemap_id}.json",`,
        `    sha256: "${sha256(description)}",`,
        `    bytes: ${pkg.bytes},`,
        "},",
    ].join("\n")}`)
}
writeFileSync(path.join(outDir, "SHA256SUMS"), `${sums.join("\n")}\n`)

/** An attribution as plain text: links become "text (URL)" and other tags are removed (again until none is left, as removing one can form another). */
const plain = (html: string) => {
    let text = html.replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gs, "$2 ($1)")
    let previous: string
    do {
        previous = text
        text = text.replace(/<[^>]*>/g, "")
    } while (text !== previous)
    return _.unescape(text)
}
writeFileSync(notesFile, [
    "Blank basemaps for kazamap. Each one is a `.json` (description) and a `.pmtiles` (map); kazamap needs both.",
    "",
    ...accepted.flatMap(({ pkg, label }) => [
        `## ${label} (\`${pkg.basemap_id}\`)`,
        "",
        `- Attribution: ${plain(pkg.attribution)}`,
        "- Processed: areas merged per administrative unit, boundaries simplified for low zooms, converted to vector tiles. Not a product of the agency named above.",
        `- Masters: ${Object.entries(pkg.built_with.masters).map(([id, m]) => `${id}${m.as_of ? ` (as of ${m.as_of})` : ""}`).join(", ")}. Source boundaries: ${Object.entries(pkg.built_with.details).map(([id, v]) => `${id} ${v}`).join(", ") || "none"}`,
        `- Zoom ${pkg.min_zoom}-${pkg.max_zoom}, ${pkg.tile_count.toLocaleString("en-US")} tiles, ${(pkg.bytes / 1e6).toFixed(1)} MB. Built ${pkg.built_at.slice(0, 10)} with kazamap ${pkg.generator.kazamap}, pack ${pkg.generator.pack.id} ${pkg.generator.pack.version}`,
        "",
    ]),
    "```",
    ...sums,
    "```",
    "",
].join("\n"), { flag: "wx" })

console.log(`${outDir}\n${notesFile}\n\nFor the region packs (generatedBasemaps):\n\n${snippets.join("\n\n")}`)
process.exit()
