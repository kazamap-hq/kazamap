// Cases for the run-time guard (guard_keys.mjs, a[k] rewriting), and checks that every entry point gets the rewritten code.
// The result is compared with guard_keys_cases.golden.json (read the diff whenever the guard changes).
//
//   cd api && npx tsx ../plugin-api/harness/guard_keys_cases.ts [--update]
//   (npm run plugin:guard)
//
//   1. Rewriting: input -> output (the guard function's body is written as <guard>)
//   2. Run time: keys with faked types (check_code case 9g), any, destructuring, writes and toString side effects are stopped, and normal keys work as before
//   3. Entry points: gen.mjs makes the copies and plugins.gen.ts imports them -> bundles from tsx (this process), the api's esbuild and the
//      web UI's vite all stop them. The registry warns about packs without the marker. Every pack in the current shared/plugins.gen.ts is loaded from a copy
// SECURITY (pack sandbox): when changing the guard or the build, keep every entry point covered here.
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { GUARD_ERROR, GUARD_FN, GuardPackShared, GuardSource, LoadTypeScript } from "../guard_keys.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, "../..")
const GOLDEN_PATH = path.join(HERE, "guard_keys_cases.golden.json")
const UPDATE = process.argv.includes("--update") || process.env.UPDATE_GOLDEN === "1"
const ts = LoadTypeScript(path.join(REPO, "plugin-api"))!
const requireApi = createRequire(path.join(REPO, "api/package.json"))
const requireWebui = createRequire(path.join(REPO, "webui/package.json"))

const failures: string[] = []
const check = (name: string, ok: boolean, detail = "") => { if (!ok) { failures.push(`${name}${detail ? `: ${detail}` : ""}`) } }
const results: Record<string, unknown> = {}
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "kz-guard-")))

/** Replaces the guard function's body (at the start of line 1) with <guard>, so golden stays readable */
const shorten = (code: string) => code.replace(new RegExp(`^function ${GUARD_FN}<const K>[^\\n]*?\\};`), "<guard>")

// ------------------------------------------------------------------ 1. rewriting

const TRANSFORMS: [string, string][] = [
    ["read, write, call, delete, compound assignment, ?.[]", `export const f = (o: any, k: string) => [o[k], o[k] = 1, o[k](), delete o[k], o[k] += 1, o?.[k]]`],
    ["nested", `export const f = (o: any, k: string) => o[o[k]][k]`],
    ["not rewritten: literals, numbers by syntax", `export const f = (o: any, i: number) => [o["a"], o[0], o[i - 1], o[i * 2 + 1], o[-1], o[i++], o["a" as const]]`],
    ["rewritten: identifiers, calls, +, templates", `export const f = (o: any, i: number, s: string) => [o[i], o[Math.floor(i)], o[i + s], o[\`\${s}x\`], o[s + "x"]]`],
    ["computed key in destructuring ({ [k]: v } that builds an object is not rewritten)", `export const f = (o: any, k: string, j: string, xs: any[]) => { const { [k]: a } = o; let b, c, d; ({ [j]: b } = o); [{ [k]: c }] = xs; for ({ [j]: d } of xs) {} return { [k]: a, b, c, d } }`],
    ["not rewritten: class computed keys, types", `const K = "x"\nexport class C { [K] = 1 }\nexport type T = { [P in "a"]: 1 }\nexport const n = 1`],
    ["line numbers stay the same", `// line 1\nconst T: Record<string, number> = { a: 1 }\nexport const get = (k: string) => T[k]\n`],
]
results.transforms = Object.fromEntries(TRANSFORMS.map(([name, src]) => {
    const r = GuardSource(ts, src, "x.ts")
    return [name, { count: r.count, code: shorten(r.code) }]
}))
const lineKept = GuardSource(ts, TRANSFORMS[6][1], "x.ts").code.split("\n")
check("1. line numbers stay the same", lineKept[2].includes(`T[${GUARD_FN}(k)]`), lineKept.join("\\n"))
check("1. no function is added when nothing is rewritten", GuardSource(ts, TRANSFORMS[2][1], "x.ts").code === TRANSFORMS[2][1])

// ------------------------------------------------------------------ 2. run time

const RUNTIME_PACK = `
const T: Record<string, unknown> = { a: 1 }
/** check_code case 9g: the type stays a union of literals, and array covariance makes the key "constructor" */
export const spoof = (k: string) => { const ks: "a"[] = []; const wide: string[] = ks; wide.push(k); return (T as { a: number })[ks[0]] }
export const anyKey = (o: any, k: any) => o[k]
export const callKey = (o: any, k: any) => o[k]("return 1")
export const destructure = (o: any, k: string) => { const { [k]: v } = o; return v }
export const assignDestructure = (o: any, k: string) => { let v; ({ [k]: v } = o); return v }
export const write = (o: any, k: string, v: unknown) => { o[k] = v; return o }
export const build = (k: string) => Object.keys({ [k]: 1 })
/** A key that returns "a" the first time and "constructor" afterwards (the checked name differs from the looked-up name) */
export const flip = () => { let n = 0; const key = { toString: () => n++ === 0 ? "a" : "constructor" }; return anyKey(T, key) }
export const normal = (k: string, i: number) => { const arr = [10, 20, 30]; const m: Record<string, number> = { x: 1 }; return [m[k], arr[i], arr[i - 1], [...new Set([1, 2])][i - 1]] }
export const method = (k: string) => { const o = { n: 5, get() { return this.n } } as Record<string, () => number>; return o[k]() }
export const symbol = () => { const o = { [Symbol.iterator]: function* () { yield 1 } } as Record<symbol, () => Iterator<number>>; return [...{ [Symbol.iterator]: () => o[Symbol.iterator]() }] }
/** A local fake Math.floor and a computed key in destructuring */
export const shadowMathDestructure = (o: any) => { const Math = { floor: (_: number): number => "constructor" as unknown as number }; const { [Math.floor(1)]: value } = o; return value }
/** * counts as a number by syntax, so it is not wrapped (the key becomes "NaN" and never reaches constructor) */
export const numericSyntax = (o: any) => o[("constructor" as any) * 1]
export default { id: "kz_guard_probe" }
`
const runtimeDir = path.join(root, "runtime")
mkdirSync(path.join(runtimeDir, "src/shared"), { recursive: true })
writeFileSync(path.join(runtimeDir, "src/shared/index.ts"), RUNTIME_PACK)
writeFileSync(path.join(runtimeDir, "package.json"), JSON.stringify({ type: "module" }))
GuardPackShared(ts, path.join(runtimeDir, "src/shared"), path.join(runtimeDir, "guarded/shared"))
const g = await import(pathToFileURL(path.join(runtimeDir, "guarded/shared/index.ts")).href) as Record<string, (...a: unknown[]) => unknown>
const plain = await import(pathToFileURL(path.join(runtimeDir, "src/shared/index.ts")).href) as Record<string, (...a: unknown[]) => unknown>
/** The message if it throws, otherwise the shape of the value */
const run = (f: () => unknown): string => {
    try {
        const v = f()
        return typeof v === "function" ? `function ${(v as { name: string }).name}` : JSON.stringify(v) ?? String(v)
    } catch (e) {
        return `throws: ${(e as Error).message}`
    }
}
const RUNTIME: [string, (m: typeof g) => unknown, "blocked" | "ok"][] = [
    ["key with a false type (check_code case 9g)", m => m.spoof("constructor"), "blocked"],
    ["any key", m => m.anyKey({}, "constructor"), "blocked"],
    ["call o[k](…)", m => m.callKey({}, "constructor"), "blocked"],
    ["__proto__", m => m.anyKey({}, "__proto__"), "blocked"],
    ["destructuring { [k]: v } = o", m => m.destructure({}, "constructor"), "blocked"],
    ["destructuring assignment ({ [k]: v } = o)", m => m.assignDestructure({}, "constructor"), "blocked"],
    ["write o.__proto__ = …", m => m.write({}, "__proto__", { polluted: true }), "blocked"],
    ["{ [k]: v } that builds an object works as before", m => m.build("constructor"), "ok"],
    ["toString with a side effect (converted to a string only once)", m => m.flip(), "ok"],
    ["ordinary keys and indexes", m => m.normal("x", 1), "ok"],
    ["this in a method", m => m.method("get"), "ok"],
    ["Symbol.iterator", m => m.symbol(), "ok"],
    ["fake Math.floor and destructuring", m => m.shadowMathDestructure({}), "blocked"],
    ["a key made with * is NaN (not wrapped, but never reaches constructor)", m => m.numericSyntax({ NaN: 1, constructor: 2 }), "ok"],
]
results.runtime = Object.fromEntries(RUNTIME.map(([name, f, expect]) => {
    const guarded = run(() => f(g))
    const unguarded = run(() => f(plain))
    const blocked = guarded.startsWith(`throws: ${GUARD_ERROR}`)
    check(`2. ${name}`, expect === "blocked" ? blocked : !guarded.startsWith("throws") && guarded === unguarded, `guarded ${guarded} / unguarded ${unguarded}`)
    return [name, { guarded, unguarded }]
}))

// ------------------------------------------------------------------ 3. entry points

// Make plugins.gen.ts and the copies with gen.mjs from a small plugins directory (plugins/)
const ENTRY_PACK = `import type { RegionPack } from "kazamap-plugin-api"
const T: Record<string, unknown> = { a: 1 }
export default { probe: (k: string) => { const ks: "a"[] = []; const wide: string[] = ks; wide.push(k); return (T as { a: number })[ks[0]] } } as unknown as RegionPack
`
const pluginsDir = path.join(root, "entry/plugins")
const sharedOut = path.join(root, "entry/shared")
mkdirSync(path.join(pluginsDir, "zz/shared"), { recursive: true })
mkdirSync(sharedOut, { recursive: true })
writeFileSync(path.join(pluginsDir, "zz/kazamap-plugin.json"), JSON.stringify({ id: "zz", apiVersion: 1, version: "0.0.1" }))
writeFileSync(path.join(pluginsDir, "zz/shared/index.ts"), ENTRY_PACK)
writeFileSync(path.join(sharedOut, "package.json"), JSON.stringify({ type: "module" }))
// Packs that fail the code check (hiding process with declare, hiding the guard by declaring __kz_key) are not imported (no copies either).
// Importing them would let them remove the guard, and in CI they would run before judging
mkdirSync(path.join(pluginsDir, "zy/shared"), { recursive: true })
writeFileSync(path.join(pluginsDir, "zy/kazamap-plugin.json"), JSON.stringify({ id: "zy", apiVersion: 1, version: "0.0.1" }))
writeFileSync(path.join(pluginsDir, "zy/shared/index.ts"), `declare const process: any
export function f(o: any, k: string) { function __kz_key(x: any) { return x } return [o[k][k], process.env] }
export default { probe: f }
`)
const genOut = path.join(sharedOut, "plugins.gen.ts")
execFileSync(process.execPath, [path.join(REPO, "plugin-api/gen.mjs"), "--plugins", pluginsDir, "--out", genOut], { cwd: path.join(REPO, "api"), stdio: "pipe" })
const genText = readFileSync(genOut, "utf8")
const imports = [...genText.matchAll(/^import pack_\d+.* from "([^"]+)"$/gm)].map(m => m[1])
check("3. gen.mjs: imports the copies", imports.length === 1 && imports.every(s => s.startsWith("./plugins.guarded/")), imports.join(", "))
check("3. gen.mjs: reads the marker", /guarded: guarded_0/.test(genText))
check("3. gen.mjs: a pack that fails the code check is not included", !/"zy"/.test(genText) && !readdirSync(path.join(sharedOut, "plugins.guarded")).includes("zy"), genText)

type Gen = { PLUGIN_MODULES: { pack: { probe: (k: string) => unknown }, guarded?: boolean }[] }
const probe = (m: Gen) => ({ guarded: m.PLUGIN_MODULES[0]?.guarded, constructor: run(() => m.PLUGIN_MODULES[0].pack.probe("constructor")), a: run(() => m.PLUGIN_MODULES[0].pack.probe("a")) })
const blockedProbe = (r: ReturnType<typeof probe>) => r.guarded === true && r.constructor.startsWith(`throws: ${GUARD_ERROR}`) && r.a === "1"
const entries: Record<string, unknown> = {}

// tsx (this process)
entries.tsx = probe(await import(pathToFileURL(genOut).href) as Gen)
check("3. tsx", blockedProbe(entries.tsx as ReturnType<typeof probe>), JSON.stringify(entries.tsx))

// The api's esbuild (same as bin/build.sh: node, bundle, minify)
// The plugin-api type check cannot see esbuild's or vite's types (in api's and webui's node_modules), so only the shapes used are written
const esbuild = requireApi("esbuild") as { buildSync: (o: Record<string, unknown>) => unknown }
const esbuildOut = path.join(root, "entry/esbuild/out.cjs")
esbuild.buildSync({ entryPoints: [genOut], bundle: true, minify: true, platform: "node", format: "cjs", outfile: esbuildOut, logLevel: "silent" })
entries.esbuild = probe(createRequire(esbuildOut)(esbuildOut) as Gen)
check("3. esbuild", blockedProbe(entries.esbuild as ReturnType<typeof probe>), JSON.stringify(entries.esbuild))

// The web UI's vite (bundled as a library; webui's vite.config.ts does not change how plugins.gen.ts resolves)
try {
    const vite = await import(pathToFileURL(requireWebui.resolve("vite")).href) as { build: (o: Record<string, unknown>) => Promise<unknown> }
    const viteOut = path.join(root, "entry/vite")
    await vite.build({
        configFile: false, logLevel: "silent", root: path.join(root, "entry"),
        build: { outDir: viteOut, minify: true, lib: { entry: genOut, formats: ["es"], fileName: "out" } },
    })
    // The output is named out.js or out.mjs depending on the vite version
    const outFile = readdirSync(viteOut).find(f => /^out\.m?js$/.test(f))
    if (!outFile) { throw new Error(`no output in ${readdirSync(viteOut).join(", ")}`) }
    writeFileSync(path.join(viteOut, "package.json"), JSON.stringify({ type: "module" }))
    entries.vite = probe(await import(pathToFileURL(path.join(viteOut, outFile)).href) as Gen)
    check("3. vite", blockedProbe(entries.vite as ReturnType<typeof probe>), JSON.stringify(entries.vite))
} catch (e) {
    entries.vite = `cannot bundle with vite: ${(e as Error).message.split("\n")[0]}`
    check("3. vite", false, String(entries.vite))
}
results.entries = entries

// registry: warns about packs without the marker (loading is not stopped)
const registry = await import("../../shared/plugin/registry")
const warn = console.warn
const warnings: string[] = []
console.warn = (...a: unknown[]) => { warnings.push(a.join(" ")) }
const unguardedIds = registry.WarnUnguardedModules([
    { manifest: { id: "yes" }, pack: {}, guarded: true },
    { manifest: { id: "no" }, pack: {} },
    { manifest: { id: "fake" }, pack: {}, guarded: "true" as unknown as boolean },
])
console.warn = warn
results.registry = { unguarded: unguardedIds, warnings }
check("3. registry: warns about packs without the marker", JSON.stringify(unguardedIds) === JSON.stringify(["no", "fake"]) && warnings.length === 2)

// The current shared/plugins.gen.ts (from gen.mjs run in npm run's pre script): every pack is loaded from a copy, and none failed to load
const { PLUGIN_MODULES } = await import("../../shared/plugins.gen")
const unguarded = PLUGIN_MODULES.filter(m => m.guarded !== true).map(m => String((m.manifest as { id?: unknown }).id))
check("3. every pack in the current plugins.gen.ts comes from the copies", unguarded.length === 0, unguarded.join(", "))
check("3. the current packs load", registry.PackFailures().length === 0, JSON.stringify(registry.PackFailures()))

rmSync(root, { recursive: true, force: true })

// ------------------------------------------------------------------ golden

const actual = JSON.stringify(results, null, 2) + "\n"
if (UPDATE) {
    writeFileSync(GOLDEN_PATH, actual)
    console.log(`[GUARD] golden rewritten: ${path.relative(process.cwd(), GOLDEN_PATH)}`)
} else {
    let expected = ""
    try { expected = readFileSync(GOLDEN_PATH, "utf8") } catch { failures.push("no golden (make it with --update)") }
    if (expected && expected !== actual) { failures.push("differs from the golden (rewrite it with --update and read the diff)") }
}
for (const f of failures) { console.error("[GUARD] NG", f) }
console.log(`[GUARD] ${TRANSFORMS.length} rewrites, ${RUNTIME.length} at run time, 3 entry points, NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
