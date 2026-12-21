// Bundles the bridge (stdio <-> kazamap /mcp) into one file: dist/kazamap-mcp.js (includes the SDK v2 client) and
// dist/THIRD_PARTY_NOTICES.txt.
//
//   cd mcp && npm run build
//
// The bridge holds no tool definitions, guides or region packs (tools and guides come from the kazamap server). The build stops
// if the bundle contains anything outside src/ and node_modules (shared, plugins, etc.).
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const dist = path.join(root, "dist")
fs.rmSync(dist, { recursive: true, force: true })
execFileSync("npx", ["tsc", "--noEmit"], { cwd: root, stdio: "inherit" })

const result = await esbuild.build({
    entryPoints: [path.join(root, "src/index.ts")],
    outfile: path.join(dist, "kazamap-mcp.js"),
    bundle: true,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node20",
    // so that CJS dependencies bundled into esm can call require
    banner: { js: "#!/usr/bin/env node\nimport { createRequire as __kzCreateRequire } from \"node:module\"; const require = __kzCreateRequire(import.meta.url);" },
    metafile: true,
    absWorkingDir: root,
})
const foreign = Object.keys(result.metafile.inputs).filter(f => !/(^|\/)node_modules\//.test(f) && !f.startsWith("src/"))
if (foreign.length) { throw new Error(`the bridge must not bundle files outside src/ and node_modules: ${foreign.slice(0, 5).join(", ")}`) }
fs.chmodSync(path.join(dist, "kazamap-mcp.js"), 0o755)
const meta = path.join(dist, "meta.json")
fs.writeFileSync(meta, JSON.stringify(result.metafile))
execFileSync("node", [path.join(root, "../shared/tools/third_party_notices.mjs"), "--metafile", meta, "--target", "mcp", "--out", path.join(dist, "THIRD_PARTY_NOTICES.txt")], { cwd: root, stdio: "inherit" })
fs.rmSync(meta)
