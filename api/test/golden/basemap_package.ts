// Golden test for ready-made basemap packages (uses no DB).
// - ParseBasemapPackage and CheckBasemapPackageTarget (shared/helpers/basemap_package.ts): the description file
// - CheckBasemapPmtiles (tile-server/src/manager/basemap_check.ts): the PMTiles against the description. A small file is made here and broken one way per case;
//   that a file from the real writer passes is checked in tile_basemaps.ts
//
//   cd api && npx tsx test/golden/basemap_package.ts

import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { BASEMAP_PACKAGE_MAX_BYTES, BasemapPackageFileUrl, CheckBasemapPackageTarget, ParseBasemapPackage } from "kazamap-shared/helpers/basemap_package"
import type { BasemapPackage } from "kazamap-shared/types/basemap_package"
import { CheckBasemapPmtiles } from "../../../tile-server/src/manager/basemap_check"
import { gz, META, pmtiles } from "./basemap_fixture"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } }
const result: Record<string, unknown> = {}
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")

const good = pmtiles()
const pkg: BasemapPackage = {
    format: "kazamap-basemap", version: 1, basemap_id: "zz_blank", file: "zz_blank-2026-01-01.pmtiles", sha256: sha(good), bytes: good.length, tile_count: 1, min_zoom: 0, max_zoom: 14,
    layers: ["state", "label"],
    built_with: { definition: sha("d"), masters: { "zz.area": { sha256: sha("m"), as_of: "2026-01-01" } }, details: { "zz.county": "1" }, days: { state: "2026-01-01", label: "2026-01-01" } },
    built_at: "2026-01-02T03:04:05.000Z", attribution: "Example", generator: { kazamap: "0.1.0", pack: { id: "zz", version: "0.1.0" } },
}

// ---- The description
const parse = (change: Record<string, unknown>) => ParseBasemapPackage(JSON.stringify({ ...pkg, ...change })).error
const descriptions = {
    ok: parse({}),
    not_json: ParseBasemapPackage("{").error,
    array: ParseBasemapPackage("[]").error,
    too_large: ParseBasemapPackage(" ".repeat(BASEMAP_PACKAGE_MAX_BYTES + 1)).error,
    version: parse({ version: 2 }),
    unknown_key: parse({ url: "https://example.com/" }),
    basemap_id: parse({ basemap_id: "../x" }),
    file_directory: parse({ file: "a/b.pmtiles" }),
    file_parent: parse({ file: "../b.pmtiles" }),
    file_dots: parse({ file: "..pmtiles" }),
    file_url: parse({ file: "https://example.com/b.pmtiles" }),
    file_extension: parse({ file: "b.zip" }),
    sha256: parse({ sha256: "A".repeat(64) }),
    bytes: parse({ bytes: 3 * 1024 ** 3 }),
    zooms: parse({ min_zoom: 5, max_zoom: 4 }),
    max_zoom: parse({ max_zoom: 15 }),
    duplicate_layers: parse({ layers: ["state", "state"] }),
    days_missing: parse({ layers: ["state", "label", "ward"] }),
    built_with: parse({ built_with: { ...pkg.built_with, extra: 1 } }),
    // PostgreSQL cannot store these
    year_zero: parse({ built_with: { ...pkg.built_with, days: { state: "0000-01-01", label: "2026-01-01" } } }),
    nul: parse({ built_with: { ...pkg.built_with, details: { "zz.county": "1\u0000" } } }),
    half_surrogate: parse({ generator: { ...pkg.generator, kazamap: "\ud800" } }),
}
result["descriptions"] = descriptions
check("a valid description passes", descriptions.ok === null)
check("every broken description is rejected", Object.entries(descriptions).every(([k, v]) => k === "ok" || v !== null))
check("the contents are returned unchanged", JSON.stringify(ParseBasemapPackage(JSON.stringify(pkg)).package) === JSON.stringify(pkg))
result["file_url"] = BasemapPackageFileUrl("https://example.com/releases/download/v1/zz_blank.json", pkg)

const layers = (...ids: string[]) => ids.map(id => ({ id }))
result["target"] = {
    same: CheckBasemapPackageTarget(pkg, { id: "zz_blank", layers: layers("state", "label") }),
    older_layers: CheckBasemapPackageTarget(pkg, { id: "zz_blank", layers: layers("state", "ward") }),
    other_id: CheckBasemapPackageTarget(pkg, { id: "yy_blank", layers: layers("state") }),
    no_common_layer: CheckBasemapPackageTarget(pkg, { id: "zz_blank", layers: layers("ward") }),
}

// ---- The PMTiles. The description gets the sha256 and size of the broken file, so the other checks are reached
const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-basemap-package-"))
try {
    const file = path.join(dir, "x.pmtiles")
    const run = async (body: Buffer, expected: Partial<BasemapPackage> = {}) => {
        writeFileSync(file, body)
        return CheckBasemapPmtiles(file, { ...pkg, sha256: sha(body), bytes: body.length, ...expected })
    }
    const flipped = Buffer.from(good)
    flipped[flipped.length - 1] ^= 1
    const files = {
        ok: await run(good),
        layers_in_another_order: await run(good, { layers: ["label", "state"] }),
        size: await run(good, { bytes: good.length + 1 }),
        sha256: await run(flipped, { sha256: pkg.sha256 }),
        short: await run(Buffer.from("PMTiles")),
        magic: await run(pmtiles({ magic: "PMTilez" })),
        version: await run(pmtiles({ version: 2 })),
        png: await run(pmtiles({ type: 2 })),
        compression: await run(pmtiles({ compression: 1 })),
        zoom: await run(pmtiles({ maxZoom: 12 })),
        tile_count: await run(pmtiles({ tiles: 2 })),
        section_outside: await run(pmtiles({ metadataOffset: 1_000_000 })),
        section_beyond_2_53: await run(pmtiles({ metadataOffset: 2 ** 60 })),
        root_length: await run(pmtiles({ rootLength: 0 })),
        metadata_not_gzip: await run(pmtiles({ metadata: Buffer.from("{}") })),
        metadata_expands_too_much: await run(pmtiles({ metadata: gzipSync(Buffer.alloc(8 * 1024 * 1024, 32)) })),
        metadata_attribution: await run(pmtiles({ metadata: gz({ ...META, attribution: "<img src=x onerror=alert(1)>" }) })),
        metadata_name: await run(pmtiles({ metadata: gz({ ...META, name: "other" }) })),
        metadata_layers: await run(pmtiles({ metadata: gz({ ...META, vector_layers: META.vector_layers.slice(0, 1) }) })),
        metadata_layer_key: await run(pmtiles({ metadata: gz({ ...META, vector_layers: META.vector_layers.map(l => ({ ...l, description: "x" })) }) })),
    }
    result["files"] = files
    const passing = ["ok", "layers_in_another_order"]
    check("only the good files pass", Object.entries(files).every(([k, v]) => (v === null) === passing.includes(k)))
} finally {
    rmSync(dir, { recursive: true, force: true })
}

if (failures.length) {
    console.error("[GOLDEN] failed:\n" + failures.map(f => `  - ${f}`).join("\n"))
    console.error(JSON.stringify(result, null, 2))
    process.exit(1)
}
compareGolden(path.join(HERE, "basemap_package.golden.json"), result)
