// Golden test for the order of SetSavedLayerVisibility (api/src/manager/table_layer.ts). Runs regardless of packs (golden:common).
// Uses no DB and no tile server: fetch is replaced by a recorder that answers GET /layers?ids= and each PATCH /layers/:id.
//
// - making private looks the layer up first, then PATCHes the overview levels and the layer last; making public PATCHes the layer first
// - a failure part way while making private leaves the layer itself untouched (never a private layer with public levels)
// - the layer itself missing gives false; making private then touches no level. A missing level is skipped
//
//   cd api && npx tsx test/golden/layer_visibility.ts

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "layer_visibility.golden.json")

// A config directory with a simple-mode db.yaml only, so the loose-tile-server check (strict only) does not call the tile server.
// host, user and database are required by the reader but never connected to
const configDir = mkdtempSync(path.join(os.tmpdir(), "golden-visibility-"))
writeFileSync(path.join(configDir, "db.yaml"), "host: golden-visibility-db.invalid\nuser: golden\ndatabase: golden\nsql_mode: simple\n")
process.env.CONFIG_DIR = configDir
process.env.TILE_SERVER_INTERNAL_URL = "http://golden-visibility-tile.invalid:3030"
process.env.TILE_SERVER_API_KEY = "golden-visibility-key"

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
let result: Record<string, unknown> = {}
// The config directory is removed even when a case throws
try {
    const { SetSavedLayerVisibility, SavedOverviewLayerIds } = await import("../../src/manager/table_layer")

    const UID = "GOLDEN-VISIBILITY-UID"
    const LEVELS = SavedOverviewLayerIds(UID)

    /**
     * Replaces fetch: records the calls and answers with the status statusOf gives (200 by default). The lookup (GET /layers?ids=) is
     * "lookup" in statusOf; a 404 for the layer also leaves it out of the lookup's rows.
     */
    const run = async (visibility: "public" | "private", statusOf: (id: string) => number = () => 200) => {
        const calls: string[] = []
        const original = globalThis.fetch
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(String(input))
            if (init?.method === "GET" && url.pathname === "/layers") {
                calls.push("GET lookup")
                const status = statusOf("lookup")
                const rows = statusOf(UID) === 404 ? [] : [{ layer_id: UID }]
                return new Response(JSON.stringify(status < 300 ? { rows } : { reason: "golden" }), { status, headers: { "Content-Type": "application/json" } })
            }
            const id = decodeURIComponent(url.pathname.replace(/^\/layers\//, ""))
            calls.push(`${init?.method} ${id === UID ? "layer" : `level ${LEVELS.indexOf(id)}`}`)
            const status = statusOf(id)
            return new Response(JSON.stringify(status < 300 ? { rows: [{}] } : { reason: "golden" }), { status, headers: { "Content-Type": "application/json" } })
        }) as typeof fetch
        try {
            const result = await SetSavedLayerVisibility(UID, visibility).then(r => r, (e: { reason?: string, statusCode?: number }) => `${e.statusCode} ${e.reason}`)
            return { result, calls }
        } finally {
            globalThis.fetch = original
        }
    }

    result = {
        "private: levels first, the layer last": await run("private"),
        "public: the layer first, then the levels": await run("public"),
        "private, the second level fails (the layer is not changed)": await run("private", id => id === LEVELS[1] ? 500 : 200),
        "private, the layer itself is missing": await run("private", id => id === UID ? 404 : 200),
        "public, the layer itself is missing (levels are not touched)": await run("public", id => id === UID ? 404 : 200),
        "private, a level is missing (skipped)": await run("private", id => id === LEVELS[0] ? 404 : 200),
        "private, the lookup fails (nothing is changed)": await run("private", id => id === "lookup" ? 500 : 200),
    }

    const r = result as Record<string, { result: unknown, calls: string[] }>
    check("private ends with the layer", r["private: levels first, the layer last"].calls.at(-1) === "PATCH layer")
    check("public starts with the layer", r["public: the layer first, then the levels"].calls[0] === "PATCH layer")
    check("a failed level while making private never reaches the layer",
        !r["private, the second level fails (the layer is not changed)"].calls.includes("PATCH layer")
        && r["private, the second level fails (the layer is not changed)"].result === "502 tile_server_error")
    check("a missing layer gives false", r["private, the layer itself is missing"].result === false && r["public, the layer itself is missing (levels are not touched)"].result === false)
    check("making private a missing layer touches no level", r["private, the layer itself is missing"].calls.every(c => !c.startsWith("PATCH")))
    check("a failed lookup changes nothing", r["private, the lookup fails (nothing is changed)"].calls.every(c => !c.startsWith("PATCH"))
        && r["private, the lookup fails (nothing is changed)"].result === "502 tile_server_error")
    check("a missing level is skipped", r["private, a level is missing (skipped)"].result === true)
} finally {
    rmSync(configDir, { recursive: true, force: true })
}
if (failures.length) {
    console.error("[GOLDEN] check failed:", failures)
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
