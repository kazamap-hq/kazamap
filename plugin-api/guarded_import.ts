// Loads a pack's shared/ from a copy rewritten by the run-time guard (guard_keys.mjs).
// Lets check.ts and the contract test harness run packs outside plugins/ with the same rewritten code as the build.
// The copy is in a temp directory (with a package.json of type: module, so tsx loads it as ESM) and is removed when the process exits
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { GUARD_MARKER, GuardPackShared, LoadTypeScript } from "./guard_keys.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Imports shared/index.ts from the copy. default is the pack (expected to be a RegionPack); guarded is the copy's marker */
export const ImportGuardedPack = async (packDir: string): Promise<{ default: unknown, guarded: boolean }> => {
    const ts = LoadTypeScript(HERE)
    if (!ts) { throw new Error("TypeScript not found (api or webui devDependencies)") }
    const root = mkdtempSync(path.join(os.tmpdir(), "kz-guarded-"))
    process.on("exit", () => rmSync(root, { recursive: true, force: true }))
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }))
    GuardPackShared(ts, path.join(path.resolve(packDir), "shared"), path.join(root, "shared"))
    const m = await import(pathToFileURL(path.join(root, "shared/index.ts")).href) as Record<string, unknown>
    return { default: m.default, guarded: m[GUARD_MARKER] === true }
}
