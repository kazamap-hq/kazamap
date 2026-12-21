// Generates shared/plugin/global/worldpop_data.ts, the list of countries of WorldPop population grids (R2025A, 100 m, per country).
// The output is committed to git (builds do not fetch it). Regenerate when the release (now R2025A) changes.
//
//   cd api && npx tsx ../shared/plugin/global/tools/worldpop.mts
//
// Needs network access (hub.worldpop.org and data.worldpop.org). No npm dependencies (Node standard library only).
//
// Steps:
// 1. Collects country and year pairs from the WorldPop REST API (hub.worldpop.org/rest/data/pop/G2_CN_POP_R25A_100m): 242 countries x 2015 to 2030 at the time of writing.
//    Checks that every country has all years (the years are a range independent of country).
// 2. For each country, checks that the file URL for the reference year (REFERENCE_YEAR) follows the scenario template and gets the size with HEAD (sizes are about the same for other years).
//    The value (the code in the URL) is the file's own, which can differ from the REST iso3 (Kosovo: KOS -> XKX).

import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(HERE, "..", "worldpop_data.ts")
const REST = "https://hub.worldpop.org/rest/data/pop/G2_CN_POP_R25A_100m"
/** Year used to get sizes */
const REFERENCE_YEAR = "2026"
/** Same form as the scenario template (worldpop.ts) */
const urlOf = (iso3: string, year: string) =>
    `https://data.worldpop.org/GIS/Population/Global_2015_2030/R2025A/${year}/${iso3}/v1/100m/constrained/${iso3.toLowerCase()}_pop_${year}_CN_100m_R2025A_v1.tif`

const retry = async <T,>(f: () => Promise<T>, times = 3): Promise<T> => {
    for (let i = 1; ; i++) {
        try { return await f() } catch (e) { if (i >= times) { throw e } }
    }
}

const getJson = async (url: string): Promise<any> => retry(async () => {
    const res = await fetch(url)
    if (!res.ok) { throw new Error(`${res.status} ${url}`) }
    return res.json()
})

const sizeOf = async (url: string): Promise<number> => retry(async () => {
    const res = await fetch(url, { method: "HEAD" })
    const length = Number(res.headers.get("content-length"))
    if (!res.ok || !Number.isFinite(length) || length <= 0) { throw new Error(`${res.status} ${url}`) }
    return length
})

const main = async () => {
    const list: { id: string, iso3: string, popyear: string }[] = (await getJson(REST)).data
    const years = [...new Set(list.map(x => x.popyear))].sort()
    const byCountry = new Map<string, Set<string>>()
    for (const x of list) { (byCountry.get(x.iso3) ?? byCountry.set(x.iso3, new Set()).get(x.iso3)!).add(x.popyear) }
    const partial = [...byCountry].filter(([, ys]) => ys.size !== years.length).map(([iso3]) => iso3)
    if (partial.length > 0) { throw new Error(`countries without every year: ${partial.join(", ")}`) }
    const isos = [...byCountry.keys()].filter(iso3 => /^[A-Z]{3}$/.test(iso3)).sort()

    // English name per country, and whether the reference year's file URL follows the template (the detail of one REST entry)
    const rows: [string, number, string][] = []
    const queue = [...isos]
    const worker = async () => {
        for (let iso3 = queue.shift(); iso3; iso3 = queue.shift()) {
            const item = list.find(x => x.iso3 === iso3 && x.popyear === REFERENCE_YEAR)!
            const detail = (await getJson(`${REST}?id=${item.id}`)).data
            const d = Array.isArray(detail) ? detail[0] : detail
            // The file's code can differ from the REST iso3 (Kosovo: KOS -> XKX). The value uses the file's code
            const code = /\/R2025A\/\d{4}\/([A-Z]{3})\//.exec(d.files?.[0] ?? "")?.[1]
            const url = code ? urlOf(code, REFERENCE_YEAR) : ""
            if (!code || d.files.length !== 1 || d.files[0] !== url) { throw new Error(`unexpected file for ${iso3}: ${d.files}`) }
            rows.push([code, await sizeOf(url), String(d.country ?? iso3)])
            process.stderr.write(".")
        }
    }
    await Promise.all(Array.from({ length: 8 }, worker))
    rows.sort((a, b) => a[0].localeCompare(b[0]))
    process.stderr.write("\n")

    const out = `// List of countries of WorldPop population grids (R2025A, 100 m, constrained, per country). Generated (do not edit by hand).
// Built by shared/plugin/global/tools/worldpop.mts from the WorldPop REST API (G2_CN_POP_R25A_100m).

/** Years (every country has all years) */
export const WORLDPOP_YEARS: readonly string[] = ${JSON.stringify(years)}

/** [alpha-3, file size for ${REFERENCE_YEAR} (bytes), English name (WorldPop wording)] */
export const WORLDPOP_COUNTRIES: readonly (readonly [iso3: string, bytes: number, name: string])[] = [
${rows.map(r => `    ${JSON.stringify(r)},`).join("\n")}
]
`
    writeFileSync(OUT, out)
    console.log(`${rows.length} countries, ${years.length} years → ${OUT}`)
}

await main()
