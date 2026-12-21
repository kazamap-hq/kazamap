// Golden test for the guide "Configuration reference" (config-reference) and the app.yaml types.
//
// - Extracts the leaves of the app.yaml item tree from the types (AppConfig in shared/types/setup.ts, and ErrorReportConfig for error_report, which AppConfig lacks) with the TypeScript
//   compiler. It descends only through object members. Arrays, Records, functions and the STOP_TYPES types (whose shape is described together in the text) stop it
// - The `a.b.c` in the first column of the "Key" tables in the guide (docs/guide/config-reference.md, its translations in the packs, and drafts) must match the type tree
//   (every item written exists in the types, and no type item is missing)
//
//   cd api && npx tsx test/golden/config_reference.ts
//
// No DB or Redis. When adding an item to the types, also write it in the guide (on failure it prints the names of missing and extra items)

import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../..")
const GOLDEN_PATH = path.join(HERE, "config_reference.golden.json")
const GUIDE_ID = "config-reference"

/** Roots of the type tree: types holding the top-level app.yaml items (file, type name, name prefix) */
const ROOTS: { file: string, type: string, prefix: string }[] = [
    { file: "shared/types/setup.ts", type: "AppConfig", prefix: "" },
    // error_report is read by the api's manager/error_report.ts with its own type (not in AppConfig)
    { file: "shared/types/error_report.ts", type: "ErrorReportConfig", prefix: "error_report." },
]

/**
 * Types to stop descending at (their shape is described together in the text). Items declared by these types are not counted even inside an intersection (TransactionTimeouts & { ... })
 * - TransactionTimeouts: the 4 items common to each transaction section (described together at the start of the section)
 * - CorsOptions: the shape of the cors package
 * - BasemapDefinition, BasemapOverlay, FontDefinition, BasemapColors, MapView: definitions of basemaps and fonts (the guide gives an example of the shape)
 */
const STOP_TYPES = new Set(["TransactionTimeouts", "CorsOptions", "BasemapDefinition", "BasemapOverlay", "FontDefinition", "BasemapColors", "MapView"])

const program = ts.createProgram(ROOTS.map(r => path.join(ROOT, r.file)), {
    strict: true, noEmit: true, skipLibCheck: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
})
const checker = program.getTypeChecker()

const declaredInStop = (sym: ts.Symbol): boolean =>
    (sym.declarations ?? []).some(d => {
        const parent = d.parent
        return (ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent)) && STOP_TYPES.has(parent.name.text)
    })

const isStopType = (t: ts.Type): boolean => {
    const name = t.aliasSymbol?.name ?? t.getSymbol()?.name
    return name !== undefined && STOP_TYPES.has(name)
}

/** Whether it is an object type that may be descended into (arrays, Records, functions, library types and STOP_TYPES stop) */
const objectToWalk = (t: ts.Type): ts.Type | undefined => {
    const parts = (t.isUnion() ? t.types : [t]).filter(p => !(p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)))
    if (parts.length !== 1) { return undefined }
    const p = parts[0]
    if (isStopType(p) || checker.isArrayType(p) || p.getCallSignatures().length) { return undefined }
    // Partial<Record<kind, ...>> (map.colors, map.purpose_defaults) is a Record with fixed keys. The kinds are described in the text
    if (p.aliasSymbol && ["Partial", "Record"].includes(p.aliasSymbol.name)) { return undefined }
    if (!(p.flags & ts.TypeFlags.Object) && !p.isIntersection()) { return undefined }
    if (checker.getIndexInfosOfType(p).length) { return undefined }
    const props = checker.getPropertiesOfType(p)
    return props.length ? p : undefined
}

/** Descends into the items of t. Returns true if it had an item of STOP_TYPES (e.g. transaction.scan = TransactionTimeouts & { ... }) */
const walk = (t: ts.Type, prefix: string, out: string[]): boolean => {
    let hadStop = false
    for (const sym of checker.getPropertiesOfType(t)) {
        if (declaredInStop(sym)) { hadStop = true; continue }
        const key = prefix + sym.name
        const decl = sym.valueDeclaration ?? sym.declarations?.[0]
        const child = decl ? objectToWalk(checker.getTypeOfSymbolAtLocation(sym, decl)) : undefined
        // The guide tables list only leaves (not intermediate sections such as import or import.url). A section that has an item of STOP_TYPES (transaction.scan) is listed too
        if (!child) { out.push(key); continue }
        const at = out.length
        if (walk(child, key + ".", out)) { out.splice(at, 0, key) }
    }
    return hadStop
}

const typeKeys: string[] = []
for (const r of ROOTS) {
    const source = program.getSourceFile(path.join(ROOT, r.file))
    const decl = source?.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === r.type)
    if (!decl) { throw new Error(`${r.type} is not in ${r.file}`) }
    walk(checker.getTypeAtLocation(decl), r.prefix, typeKeys)
}

/** The `a.b.c` in the first column of rows in tables whose first column heading is "Key" */
const documentedKeysOf = (markdown: string): string[] => {
    let inKeyTable = false
    let prevTable = false
    return markdown.split("\n").flatMap(l => {
        const isTable = l.startsWith("|")
        if (isTable && !prevTable) { inKeyTable = /^\|\s*(キー|Key)\s*\|/.test(l) }
        prevTable = isTable
        return isTable && inKeyTable ? l.match(/^\|\s*`([a-z_][a-z0-9_.]*)`/)?.[1] ?? [] : []
    })
}

/** The English guide and its translations (plugins/<pack>/guides/<locale> and plugins/<pack>/<subpack>/guides/<locale>; same two levels as guide_refs.ts) */
const guideFiles = (): string[] => {
    const subdirs = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(dir, e.name))
    const plugins = path.join(ROOT, "plugins")
    const translations = existsSync(plugins)
        ? subdirs(plugins).flatMap(pack => [pack, ...subdirs(pack)]).map(dir => path.join(dir, "guides")).filter(existsSync).flatMap(subdirs)
        : []
    return [path.join(ROOT, "docs/guide"), ...translations].map(dir => path.join(dir, `${GUIDE_ID}.md`)).filter(existsSync)
}

const failures: string[] = []
const files = guideFiles()
if (!files.length) { failures.push(`${GUIDE_ID}.md is neither in docs/guide nor in a translation`) }
for (const file of files) {
    const rel = path.relative(ROOT, file)
    const documented = documentedKeysOf(readFileSync(file, "utf8"))
    const dup = documented.filter((k, i) => documented.indexOf(k) !== i)
    const extra = documented.filter(k => !typeKeys.includes(k))
    const missing = typeKeys.filter(k => !documented.includes(k))
    if (dup.length) { failures.push(`${rel}: items written twice: ${[...new Set(dup)].join(", ")}`) }
    if (extra.length) { failures.push(`${rel}: items not in the type: ${extra.join(", ")}`) }
    if (missing.length) { failures.push(`${rel}: items not written: ${missing.join(", ")}`) }
}

if (failures.length) {
    for (const f of failures) { console.error("[FAIL]", f) }
    process.exit(1)
}
// Translations depend on the packs in the build, so the golden prints only the type tree (same as guide_refs.ts)
compareGolden(GOLDEN_PATH, { keys: typeKeys })
console.info("[OK]", `${typeKeys.length} keys, ${files.length} guide(s)`)
