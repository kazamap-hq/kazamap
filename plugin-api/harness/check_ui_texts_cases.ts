// Cases for the pack UI text check (check_ui_texts.ts). The web UI imports a pack's webui/locales in the browser, so anything other than
// objects of strings (running code, polluting keys, outside files) must fail, and normal texts must report nothing.
//
//   cd api && npx tsx ../plugin-api/harness/check_ui_texts_cases.ts
//
// Each case is written as a small pack (only under webui/) in a temp directory and run through the shape check (compare: false)
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { CheckUiTexts, LOCALE_KEY_RE } from "../check_ui_texts"
import { LOCALE_ID_RE } from "../index"

/** expect: error = fails (with match in the message), clean = does not fail */
/** compare: run through the comparison with English (webui/src/locales/en_US). warn: does not fail, but match appears in a warning */
type Case = { name: string, files: Record<string, string>, symlink?: { at: string, to: string }, compare?: boolean, expect: "error" | "warn" | "clean", match?: string }
/** A pack with only a ja_JP index.ts */
const one = (src: string) => ({ "webui/locales/ja_JP/index.ts": src })

const CASES: Case[] = [
    // ---- running code
    { name: "1a function value", files: one(`export default { a: () => "x" }`), expect: "error", match: "values must be string, array or object literals" },
    { name: "1b method", files: one(`export default { a() { return "x" } }`), expect: "error", match: "only key-value pairs" },
    { name: "1c getter", files: one(`export default { get a() { return "x" } }`), expect: "error", match: "only key-value pairs" },
    { name: "1d call expression", files: one(`export default { a: String(1) }`), expect: "error", match: "values must be string, array or object literals" },
    { name: "1e template with a placeholder", files: one("const x = { a: \"1\" }\nexport default { a: `${x.a}` }"), expect: "error", match: "values must be string, array or object literals" },
    { name: "1f tagged template", files: one("export default { a: String.raw`x` }"), expect: "error", match: "values must be string, array or object literals" },
    { name: "1g type wrapper <T>x", files: one(`export default { a: <string>"x" }`), expect: "error", match: "values must be string, array or object literals" },
    { name: "1h expression statement in a text file", files: one(`console.log(1)\nexport default { a: "x" }`), expect: "error", match: "statement not allowed in a text file" },
    { name: "1i function declaration", files: one(`function f() { return 1 }\nexport default { a: "x" }`), expect: "error", match: "statement not allowed in a text file" },
    { name: "1j let declaration", files: one(`let t = { a: "x" }\nexport default t`), expect: "error", match: "declarations must be const" },
    { name: "1k export default is a function", files: one(`export default () => ({ a: "x" })`), expect: "error", match: "export default must be a const name from the same file or an object literal" },
    // ---- polluting keys
    { name: "2a __proto__", files: one(`export default { "__proto__": { a: "x" } }`), expect: "error", match: "key __proto__ is not allowed" },
    { name: "2b constructor", files: one(`export default { constructor: "x" }`), expect: "error", match: "key constructor is not allowed" },
    { name: "2c prototype", files: one(`export default { a: { prototype: "x" } }`), expect: "error", match: "key prototype is not allowed" },
    { name: "2d computed key", files: one(`export default { ["a"]: "x" }`), expect: "error", match: "computed keys are not allowed" },
    { name: "2e shorthand", files: one(`const a = { b: "x" }\nexport default { a }`), expect: "error", match: "only key-value pairs" },
    { name: "2f spread of a declared name", files: one(`const a = { b: "x" }\nexport default { ...a }`), expect: "error", match: "spread (...X) only of imported names" },
    { name: "2g array spread", files: one(`export default { a: [..."xy"] }`), expect: "error", match: "no spread or holes in arrays" },
    // ---- import and export
    { name: "3a side-effect import", files: { "webui/locales/ja_JP/index.ts": `import "./a"\nexport default { a: "x" }`, "webui/locales/ja_JP/a.ts": `export default { a: "x" }` }, expect: "error", match: "side-effect imports are not allowed" },
    { name: "3b named import", files: { "webui/locales/ja_JP/index.ts": `import { a } from "./a"\nexport default { a }`, "webui/locales/ja_JP/a.ts": `export default { a: "x" }` }, expect: "error", match: "default imports" },
    { name: "3c package import", files: one(`import x from "lodash"\nexport default { a: x }`), expect: "error", match: "only of files in the same locale directory" },
    { name: "3d import from another language's directory", files: { "webui/locales/ja_JP/index.ts": `import en from "../en_GB/index"\nexport default { ...en }`, "webui/locales/en_GB/index.ts": `export default { a: "x" }` }, expect: "error", match: "only of .ts files in the same locale directory" },
    { name: "3e import from outside the pack", files: one(`import x from "../../../../outside"\nexport default { a: x }`), expect: "error", match: "only of .ts files in the same locale directory" },
    { name: "3f import type from other than the contract", files: one(`import type { X } from "./x"\nexport default { a: "x" }`), expect: "error", match: "import type only from kazamap-plugin-api" },
    { name: "3g export *", files: { "webui/locales/ja_JP/index.ts": `export * from "./a"\nexport default { a: "x" }`, "webui/locales/ja_JP/a.ts": `export default { a: "x" }` }, expect: "error", match: "statement not allowed in a text file" },
    { name: "3h export const", files: one(`export const t = { a: "x" }\nexport default t`), expect: "error", match: "modifiers such as export const are not allowed" },
    { name: "3i two export defaults", files: one(`export default { a: "x" }\nexport default { b: "y" }`), expect: "error", match: "needs exactly one export default" },
    // ---- locations
    { name: "4a .js under webui/", files: { ...one(`export default { a: "x" }`), "webui/locales/ja_JP/x.js": `alert(1)` }, expect: "error", match: "is not allowed" },
    { name: "4b .ts directly in webui/", files: { ...one(`export default { a: "x" }`), "webui/evil.ts": `export default 1` }, expect: "error", match: "is not allowed" },
    { name: "4c directory not shaped like a language id", files: { "webui/locales/japanese/index.ts": `export default { a: "x" }` }, expect: "error", match: "is not a language id" },
    { name: "4d no index.ts", files: { "webui/locales/ja_JP/a.ts": `export default { a: "x" }` }, expect: "error", match: "is missing" },
    // ---- symbolic links and en_US (link targets are compared with English, so they are in the compare cases below)
    { name: "6d en_US in a pack", files: { "webui/locales/en_US/index.ts": `export default { a: "x" }` }, expect: "error", match: "en_US is the core's texts" },
    { name: "6e symbolic link", files: { ...one(`export default { a: "x" }`) }, symlink: { at: "webui/locales/ja_JP/link.ts", to: "/etc/hosts" }, expect: "error", match: "symbolic link" },
    // ---- comparison with English (placeholders, link targets)
    { name: "7a a key that is a link in English set to javascript:", compare: true, files: one(`export default { views: { setup: { welcome: { compose_hint: { url: "javascript:alert(1)" } } } } }`), expect: "error", match: "must be http(s) URLs in the translation too" },
    { name: "7b a key that is a link in English set to another https URL (e.g. the translated guide)", compare: true, files: one(`export default { views: { setup: { welcome: { compose_hint: { url: "https://kazamap.com/ja/start/compose/" } } } } }`), expect: "clean" },
    { name: "7c translation that drops a placeholder", compare: true, files: one(`export default { views: { main: { ai_draft: { role_gone: "もう使えないロールです" } } } }`), expect: "warn", match: "views.main.ai_draft.role_gone" },
    { name: "7d translation that uses the same placeholder twice", compare: true, files: one(`export default { views: { main: { ai_draft: { role_gone: "「{draft}」で作られましたが「{draft}」は使えません" } } } }`), expect: "clean" },
    // ---- normal texts
    {
        name: "5a ordinary texts", expect: "clean", files: {
            "webui/locales/ja_JP/index.ts": `import type { UiTexts } from "kazamap-plugin-api"
import common from "./common"
const texts = {
    ...common,
    title: "地図",
    hint: \`埋め字の無いテンプレート\`,
    list: ["a", "b", { label: "c" }],
    nested: { a: "x", "b-c": "y", 1: "z" },
} satisfies Partial<UiTexts>
export default texts
`,
            "webui/locales/ja_JP/common.ts": `export default { ok: "OK" } as const\n`,
            "webui/tsconfig.json": "{}\n",
            "webui/README.md": "# x\n",
        },
    },
]

// The check's language id shape is a copy of the contract's LOCALE_ID_RE (it cannot be imported, since the check is loaded with Node's type stripping). Fails if they drift
if (LOCALE_KEY_RE.source !== LOCALE_ID_RE.source) {
    console.error(`LOCALE_KEY_RE in check_ui_texts.ts differs from LOCALE_ID_RE in index.ts: ${LOCALE_KEY_RE.source} / ${LOCALE_ID_RE.source}`)
    process.exit(1)
}

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "kz-check-ui-texts-")))
const failures: string[] = []
try {
    for (const [i, c] of CASES.entries()) {
        const dir = path.join(root, `case${i}`)
        for (const [rel, src] of Object.entries(c.files)) {
            const p = path.join(dir, rel)
            mkdirSync(path.dirname(p), { recursive: true })
            writeFileSync(p, src)
        }
        if (c.symlink) { symlinkSync(c.symlink.to, path.join(dir, c.symlink.at)) }
        const r = await CheckUiTexts(dir, { compare: c.compare === true })
        const placeholderWarns = r.warnings.filter(w => w.includes("placeholders"))
        const ok = c.expect === "clean" ? !r.errors.length && !placeholderWarns.length
            : c.expect === "warn" ? !r.errors.length && r.warnings.some(w => !c.match || w.includes(c.match))
                : r.errors.some(e => !c.match || e.includes(c.match))
        console.log(`${ok ? "ok  " : "NG  "} ${c.name}${ok ? "" : `\n      ${r.errors.join("\n      ") || "(did not fail)"}`}`)
        if (!ok) { failures.push(c.name) }
    }
} finally {
    rmSync(root, { recursive: true, force: true })
}
if (failures.length) {
    console.error(`\n${failures.length} cases differ from what is expected: ${failures.join(", ")}`)
    process.exit(1)
}
console.log(`\nAll ${CASES.length} cases as expected`)
