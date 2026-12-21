// Checks a pack's UI texts (webui/locales/<locale>/). Called from plugin-api/check.ts.
//
// Like guides, the web UI loads webui/locales/<locale>/index.ts of the packs in the build with import.meta.glob and lays them over the
// core's English (webui/src/locales/keys.ts). This runs in the browser, so no pack code may get in:
//   - Files: only .ts under webui/locales/<locale>/ (the only others allowed are webui/tsconfig.json and .md)
//   - Statements: only default imports of files in the same locale directory, import type from kazamap-plugin-api,
//     const declarations (with an object literal value) and export default
//   - Values: only string literals (including templates without substitutions), array literals, object literals, and imported names
//     (and their spread ...X). Computed keys, functions, methods, getters and expressions are rejected. Types (satisfies, as) are erased at run time, so ignored
// Missing keys (in English but not in the pack; shown in English) and extra keys (not in English; unused) are only listed, not failures
// SECURITY (pack UI texts): this code runs in users' browsers. When changing: keep the files limited to plain literals.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type * as TS from "../api/node_modules/typescript/lib/typescript"

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Finds a dependency (a devDependency of the api or the web UI), in the same order as check_code.ts */
const requireDev = (name: string): unknown => {
    for (const base of [process.cwd(), path.join(HERE, "../api"), path.join(HERE, "../webui")]) {
        try { return createRequire(path.join(base, "package.json"))(name) } catch { /* next */ }
    }
    return undefined
}

/**
 * Shape of a language id (a copy of LOCALE_ID_RE in index.ts; not imported because this file is loaded with Node's type stripping.
 * harness/check_ui_texts_cases.ts checks that the two are the same)
 */
export const LOCALE_KEY_RE = /^[a-z]{2,3}(?:_[A-Z][a-z]{3})?(?:_(?:[A-Z]{2}|\d{3}))?$/
/** Files other than texts that may be under a pack's webui/ */
const OTHER_FILES = [/^tsconfig\.json$/, /\.md$/]

/** Files under webui/ (symbolic links are not followed but returned as is, and fail below as files that are not allowed) */
const walk = (dir: string): string[] => existsSync(dir)
    ? readdirSync(dir).flatMap(name => {
        const p = path.join(dir, name)
        const st = lstatSync(p)
        return st.isDirectory() ? walk(p) : [p]
    })
    : []

export interface UiTextsCheck {
    errors: string[]
    warnings: string[]
    /** Languages the pack has */
    locales: string[]
}

/** Checks the statements of one file (returns the failures) */
const checkFile = (ts: typeof TS, file: string, localeDir: string, rel: (p: string) => string): string[] => {
    const problems: string[] = []
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const at = (node: TS.Node, what: string) => {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        problems.push(`${rel(file)}:${line + 1}: ${what}`)
    }
    /** Names read by default imports (files in the same locale directory) */
    const imported = new Set<string>()
    /** Names declared with const */
    const declared = new Set<string>()

    /** Removes type-only wrappers (satisfies, as, parentheses) */
    const unwrap = (e: TS.Expression): TS.Expression => {
        while (true) {
            if (ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) { e = e.expression; continue }
            return e
        }
    }
    const checkValue = (raw: TS.Expression) => {
        const e = unwrap(raw)
        if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) { return }
        if (ts.isIdentifier(e) && imported.has(e.text)) { return }
        if (ts.isObjectLiteralExpression(e)) { checkObject(e); return }
        if (ts.isArrayLiteralExpression(e)) {
            for (const el of e.elements) {
                if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) { at(el, "no spread or holes in arrays"); continue }
                const v = unwrap(el)
                if (ts.isIdentifier(v)) { at(el, "arrays may contain only string or object literals"); continue }
                checkValue(v)
            }
            return
        }
        at(e, `values must be string, array or object literals (${ts.SyntaxKind[e.kind]})`)
    }
    const checkObject = (o: TS.ObjectLiteralExpression) => {
        for (const p of o.properties) {
            if (ts.isSpreadAssignment(p)) {
                const v = unwrap(p.expression)
                if (!(ts.isIdentifier(v) && imported.has(v.text))) { at(p, "spread (...X) only of imported names") }
                continue
            }
            if (!ts.isPropertyAssignment(p)) { at(p, `only key-value pairs (${ts.SyntaxKind[p.kind]})`); continue }
            if (!(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name))) { at(p.name, "computed keys are not allowed"); continue }
            if (p.name.text === "__proto__" || p.name.text === "constructor" || p.name.text === "prototype") { at(p.name, `key ${p.name.text} is not allowed`); continue }
            checkValue(p.initializer)
        }
    }

    let exportDefault = 0
    for (const st of sf.statements) {
        if (ts.isImportDeclaration(st)) {
            const spec = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : ""
            const clause = st.importClause
            if (!clause) { at(st, "side-effect imports are not allowed"); continue }
            if (clause.isTypeOnly) {
                if (spec !== "kazamap-plugin-api") { at(st, `import type only from kazamap-plugin-api (${spec})`) }
                continue
            }
            if (!clause.name || clause.namedBindings) { at(st, `value imports must be default imports (import X from "./…") (${spec})`); continue }
            if (!spec.startsWith("./") && !spec.startsWith("../")) { at(st, `value imports only of files in the same locale directory (${spec})`); continue }
            const target = path.resolve(path.dirname(file), spec)
            const resolved = [`${target}.ts`, path.join(target, "index.ts"), target].find(p => existsSync(p) && statSync(p).isFile())
            if (!resolved || !(resolved + path.sep).startsWith(localeDir + path.sep) || !resolved.endsWith(".ts")) {
                at(st, `value imports only of .ts files in the same locale directory (${spec})`)
                continue
            }
            imported.add(clause.name.text)
            continue
        }
        if (ts.isVariableStatement(st)) {
            if (st.modifiers?.length) { at(st, "modifiers such as export const are not allowed (only export default)") }
            if (!(st.declarationList.flags & ts.NodeFlags.Const)) { at(st, "declarations must be const") }
            for (const d of st.declarationList.declarations) {
                if (!ts.isIdentifier(d.name) || !d.initializer) { at(d, "only the form const name = { … }"); continue }
                const v = unwrap(d.initializer)
                if (!ts.isObjectLiteralExpression(v)) { at(d, "const values must be object literals"); continue }
                checkObject(v)
                declared.add(d.name.text)
            }
            continue
        }
        if (ts.isExportAssignment(st) && !st.isExportEquals) {
            exportDefault++
            const v = unwrap(st.expression)
            if (ts.isIdentifier(v)) {
                if (!declared.has(v.text)) { at(st, `export default must be a const name from the same file or an object literal (${v.text})`) }
            } else if (ts.isObjectLiteralExpression(v)) {
                checkObject(v)
            } else {
                at(st, "export default must be a const name from the same file or an object literal")
            }
            continue
        }
        // Type declarations (type, interface) are erased at run time, so they are fine
        if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) { continue }
        at(st, `statement not allowed in a text file (${ts.SyntaxKind[st.kind]})`)
    }
    if (exportDefault !== 1) { problems.push(`${rel(file)}: needs exactly one export default (${exportDefault})`) }
    return problems
}

/** Key paths (a.b.c) of the text leaves (strings and arrays; an array counts as one) */
const leaves = (o: unknown, prefix = ""): Map<string, "string" | "array" | "other"> => {
    const out = new Map<string, "string" | "array" | "other">()
    if (typeof o !== "object" || o === null || Array.isArray(o)) { return out }
    for (const [k, v] of Object.entries(o)) {
        const p = prefix ? `${prefix}.${k}` : k
        if (typeof v === "string") { out.set(p, "string") }
        else if (Array.isArray(v)) { out.set(p, "array") }
        else if (typeof v === "object" && v !== null) { for (const [kk, vv] of leaves(v, p)) { out.set(kk, vv) } }
        else { out.set(p, "other") }
    }
    return out
}

/** String leaves (key path -> value). Arrays are replaced as a whole, so their strings are joined into one */
const stringLeaves = (o: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> => {
    if (typeof o === "string") { out.set(prefix, o); return out }
    if (Array.isArray(o)) { out.set(prefix, o.flatMap(v => [...stringLeaves(v).values()]).join("\n")); return out }
    if (typeof o === "object" && o !== null) { for (const [k, v] of Object.entries(o)) { stringLeaves(v, prefix ? `${prefix}.${k}` : k, out) } }
    return out
}
/**
 * Set of placeholders (deduplicated, sorted and joined; a translation may use the same placeholder twice).
 * ${...} is not counted, since it is an example in the text (such as how to write an environment variable)
 */
const placeholdersOf = (s: string) => [...new Set([...s.matchAll(/(?<!\$)\{(\w+)\}/g)].map(m => m[1]))].sort().join(",")
/** Language of the core's texts */
const CORE_LOCALE_ID = "en_US"
/** Shape of a link URL (same as how webui/src/locales/keys.ts lays texts over) */
const URL_VALUE_RE = /^https?:\/\/[^\s"'<>]+$/

/** Shortens a list (the first n entries and the count of the rest) */
const listOf = (keys: string[], n = 30) => keys.slice(0, n).join(", ") + (keys.length > n ? ` and ${keys.length - n} more` : "")

/**
 * Checks a pack's UI texts. packDir is the pack directory (where kazamap-plugin.json is).
 * Only languages that pass the shape check are loaded (they are string literals only, so no code runs), and the missing and extra
 * keys against the core's English are reported.
 * compare: false checks the shape only, without loading. Use it when running with Node's type stripping instead of tsx
 * (as gen.mjs does in the build), which cannot load relative imports without an extension
 */
export const CheckUiTexts = async (packDir: string, { compare = true }: { compare?: boolean } = {}): Promise<UiTextsCheck> => {
    const result: UiTextsCheck = { errors: [], warnings: [], locales: [] }
    const webuiDir = path.join(packDir, "webui")
    if (!existsSync(webuiDir)) { return result }
    const ts = requireDev("typescript") as typeof TS | undefined
    if (!ts) { result.errors.push("UI texts: TypeScript not found (api or webui devDependencies)"); return result }
    const rel = (p: string) => path.relative(packDir, p)
    const localesDir = path.join(webuiDir, "locales")

    for (const f of walk(webuiDir)) {
        if (lstatSync(f).isSymbolicLink()) { result.errors.push(`UI texts: ${rel(f)} is a symbolic link (not allowed under webui/)`); continue }
        const inLocales = f.startsWith(localesDir + path.sep)
        if (inLocales && f.endsWith(".ts") && path.relative(localesDir, f).split(path.sep).length >= 2) { continue }
        if (!inLocales && path.dirname(f) === webuiDir && OTHER_FILES.some(re => re.test(path.basename(f)))) { continue }
        result.errors.push(`UI texts: ${rel(f)} is not allowed (webui/ may contain only .ts files under locales/<locale>/, webui/tsconfig.json and .md files)`)
    }

    const enLeaves = compare
        ? leaves((await import(pathToFileURL(path.join(HERE, "../webui/src/locales/en_US/index.ts")).href) as { default: unknown }).default)
        : new Map()
    for (const locale of existsSync(localesDir) ? readdirSync(localesDir).filter(n => statSync(path.join(localesDir, n)).isDirectory()).sort() : []) {
        const localeDir = path.join(localesDir, locale)
        if (!LOCALE_KEY_RE.test(locale)) { result.errors.push(`UI texts: the name of the language directory ${rel(localeDir)} is not a language id (ja_JP, pt_BR, ...)`); continue }
        // The core owns English (en_US). A pack's en_US would never be read, so it is not allowed (same as for guides)
        if (locale === CORE_LOCALE_ID) { result.errors.push(`UI texts: ${rel(localeDir)} is not allowed (en_US is the core's texts; for another English region use en_GB etc.)`); continue }
        const index = path.join(localeDir, "index.ts")
        if (!existsSync(index)) { result.errors.push(`UI texts: ${rel(index)} is missing`); continue }
        const problems = walk(localeDir).filter(f => f.endsWith(".ts") && !lstatSync(f).isSymbolicLink()).flatMap(f => checkFile(ts, f, localeDir, rel))
        if (problems.length) {
            result.errors.push(...problems.map(p => `UI texts (objects of strings only): ${p}`))
            continue
        }
        result.locales.push(locale)
        if (!compare) { continue }
        let texts: unknown
        try {
            texts = (await import(pathToFileURL(index).href) as { default: unknown }).default
        } catch (e) {
            result.errors.push(`UI texts: cannot load ${rel(index)}: ${(e as Error).message.split("\n")[0]}`)
            continue
        }
        const packLeaves = leaves(texts)
        const missing = [...enLeaves.keys()].filter(k => !packLeaves.has(k))
        const extra = [...packLeaves.keys()].filter(k => !enLeaves.has(k))
        const mismatched = [...packLeaves].filter(([k, kind]) => enLeaves.has(k) && enLeaves.get(k) !== kind).map(([k]) => k)
        if (missing.length) { result.warnings.push(`UI texts ${locale}: ${missing.length} keys in English are missing from the translation (shown in English): ${listOf(missing)}`) }
        if (extra.length) { result.warnings.push(`UI texts ${locale}: ${extra.length} keys are not in English (unused; misnamed, or removed from the core): ${listOf(extra)}`) }
        // Keys whose placeholders ({count} etc.) differ from English (a missing one shows raw text on screen; an extra one is never filled)
        const enTexts = (await import(pathToFileURL(path.join(HERE, "../webui/src/locales/en_US/index.ts")).href) as { default: unknown }).default
        const enStrings = stringLeaves(enTexts)
        // For keys whose English is an http(s) URL (a link target on screen), the translation must be an http(s) URL too, so it cannot point
        // to javascript: or anything else. The web UI also drops other values with the same rule when laying texts over
        const badUrls = [...stringLeaves(texts)].filter(([k, v]) => URL_VALUE_RE.test(enStrings.get(k) ?? "") && !URL_VALUE_RE.test(v)).map(([k]) => k)
        if (badUrls.length) { result.errors.push(`UI texts ${locale}: keys whose English is a link (an http(s) URL) must be http(s) URLs in the translation too: ${listOf(badUrls)}`) }
        const placeholderDiff = [...stringLeaves(texts)].filter(([k, v]) => enStrings.has(k) && placeholdersOf(v) !== placeholdersOf(enStrings.get(k)!)).map(([k]) => k)
        if (placeholderDiff.length) { result.warnings.push(`UI texts ${locale}: ${placeholderDiff.length} keys have placeholders ({…}) that differ from English (a missing one shows raw text on screen): ${listOf(placeholderDiff)}`) }
        if (mismatched.length) { result.warnings.push(`UI texts ${locale}: ${mismatched.length} keys differ in shape (string or array) from English (shown in English): ${listOf(mismatched)}`) }
    }
    return result
}
