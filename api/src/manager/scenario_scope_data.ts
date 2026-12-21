// Loads the data file lists of open-data scopes (list.data) into the registry. Large lists (e.g. 30k building-outline tiles) are kept out of
// the web UI bundle and held only by the api (the web UI fetches them with GET /scenarios/:id/scopes/:scope).
// Pack lists are JSON in the pack directory (same search location as region masters); world-wide layers use the core list (shared/plugin/global/scope_data.ts)
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { GLOBAL_PACK_ID } from "kazamap-shared/plugin/global/index"
import { GLOBAL_SCOPE_DATA } from "kazamap-shared/plugin/global/scope_data"
import { UseScopeDataLoader } from "kazamap-shared/plugin/registry"
import { PackDataDirs } from "./region_masters"

/** Pack id/directory and list file (SCENARIO_SCOPE_DATA_FILE_RE shape, already checked at registration) -> list of values (JSON.parse result). Throws when unreadable. */
export const ReadScenarioScopeData = (pack: { id: string, dir?: string }, file: string): unknown => {
    if (pack.id === GLOBAL_PACK_ID) {
        const values = Object.hasOwn(GLOBAL_SCOPE_DATA, file) ? GLOBAL_SCOPE_DATA[file] : undefined
        if (!values) { throw new Error("not in the core list") }
        return values()
    }
    if (pack.dir === undefined) { throw new Error("the pack has no directory (plugins.gen.ts is older than the list)") }
    const found = PackDataDirs(pack.dir).map(d => path.join(d, file)).find(f => existsSync(f))
    if (!found) { throw new Error("file not found") }
    return JSON.parse(readFileSync(found, "utf8"))
}

/** Loads the data file lists into the registry. Call once before using packs (before api starts accepting requests; at the start of golden). */
export const UseScenarioScopeData = () => UseScopeDataLoader(ReadScenarioScopeData)
