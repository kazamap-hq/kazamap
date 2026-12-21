// Checks a pack's shared code.
// An allowlist of "what may be used", built on the TypeScript syntax tree and type checker (not a regular-expression denylist).
// Only checks capability (what the code could do). Correctness of values is left to the contract tests (harness/run.ts) and the local maintainers.
//
//   - Globals (identifiers not declared in the pack) only from the GLOBALS table, and only in the forms it allows
//     (Math.random, Date.now and new Date() without arguments are rejected: packs must be deterministic, which also stops time bombs)
//   - Globals are not passed around as values (prevents aliasing them to overwrite them or add properties)
//   - Escape-hatch property names (constructor, __proto__, prototype etc.) are rejected both as .x and ["x"]
//   - a[k] with a string key is not rejected but listed as a "possible escape hatch" for human review
//   - Dynamic import(), import.meta, with, debugger, ambient declarations (declare), namespaces, tagged templates etc. are rejected
//   - Identifiers are ASCII only, with no Unicode escapes. Bidirectional control characters and zero-width characters are rejected anywhere in the file
//   - Regular expressions are checked for ReDoS with recheck, and suspicious ones are listed
//   - *.gen.ts is data: exported literals only
//   - Names starting with __kz_ are reserved (the guard function and marker added at build time; guard_keys.mjs). Imports only within
//     shared/ (the guarded copy only covers shared/)
// SECURITY (pack sandbox): passing this check does not replace human review; the lists (possible escape hatches, regular expressions)
// are still read by a person. When changing: keep it an allowlist, and keep it in step with the run-time guard in guard_keys.mjs.
import { readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type * as TS from "../api/node_modules/typescript/lib/typescript"
import { DENY_PROPS as DENY_PROP_LIST, RESERVED_PREFIX } from "./guard_keys.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Finds a dependency (a devDependency of the api or the web UI): the current directory (/app in the Docker builder), then the sibling api, then webui */
const requireDev = (name: string): unknown => {
    for (const base of [process.cwd(), path.join(HERE, "../api"), path.join(HERE, "../webui")]) {
        try { return createRequire(path.join(base, "package.json"))(name) } catch { /* next */ }
    }
    return undefined
}
const ts = requireDev("typescript") as typeof TS
if (!ts) { throw new Error("TypeScript not found (api or webui devDependencies)") }
type Recheck = { checkSync: (source: string, flags: string, params?: { timeout?: number }) => { status: "safe" | "vulnerable" | "unknown", complexity?: { summary?: string }, error?: { kind?: string } } }
/** recheck is only in the api. Without it the ReDoS check is skipped and the result says so (gen.mjs in the web UI build only looks at failures) */
const checkSync = (requireDev("recheck") as Recheck | undefined)?.checkSync

/** The contract (types only). A pack's import type resolves here */
const CONTRACT_PATH = path.join(HERE, "index.ts")
/** Standard libraries for the type check (no DOM or Node types, so fetch, document and process fail as undeclared) */
const LIB = ["lib.es2025.d.ts", "lib.es2024.d.ts"].find(f => ts.sys.fileExists(path.join(path.dirname(ts.getDefaultLibFilePath({})), f)))!

/**
 * Globals that may be used, and how.
 *   value: usable as a plain value (only undefined, NaN, Infinity)
 *   call: G(...) may be called; new: new G(...) may be constructed; extends: class ... extends G is allowed
 *   members: what G.m may use ("*" = all); denyMembers: what is excluded when members is "*"
 * Passing a global to a function ([...].map(Number), .filter(Boolean)) is not allowed: only the type says the receiver is really an array,
 * and types can be faked (any, type assertions, array covariance). A faked receiver could take Number and overwrite Number.parseFloat.
 * Write x => Number(x) instead.
 */
type GlobalRule = { value?: true, call?: true, new?: true, extends?: true, members?: readonly string[] | "*", denyMembers?: readonly string[] }
const TYPED_ARRAY: GlobalRule = { new: true, members: ["from", "of", "BYTES_PER_ELEMENT"] }
const GLOBALS: Record<string, GlobalRule> = {
    undefined: { value: true },
    NaN: { value: true },
    Infinity: { value: true },
    Math: { members: "*", denyMembers: ["random"] },
    JSON: { members: ["parse", "stringify"] },
    Number: { call: true, members: ["isFinite", "isInteger", "isNaN", "isSafeInteger", "parseFloat", "parseInt", "MAX_SAFE_INTEGER", "MIN_SAFE_INTEGER", "MAX_VALUE", "MIN_VALUE", "EPSILON", "POSITIVE_INFINITY", "NEGATIVE_INFINITY", "NaN"] },
    String: { call: true, members: ["fromCharCode", "fromCodePoint", "raw"] },
    Boolean: { call: true },
    Array: { members: ["isArray", "from", "of"] },
    Object: { members: ["keys", "values", "entries", "fromEntries", "freeze", "isFrozen", "hasOwn"] },
    // new Date() without arguments, Date() and Date.now() give the current time, so they are rejected separately (checkDate)
    Date: { new: true, members: ["UTC", "parse"] },
    RegExp: { call: true, new: true },
    Map: { new: true, members: ["groupBy"] },
    Set: { new: true },
    WeakMap: { new: true },
    WeakSet: { new: true },
    // For asynchronous readers. Promise microtasks are not timers and do not depend on the time
    Promise: { new: true, members: ["resolve", "reject", "all", "allSettled", "race", "any", "withResolvers"] },
    // Only for iteration. toPrimitive, species, hasInstance etc. are left out because they could change how the core behaves with a pack's values.
    // Symbol.for is left out because its registry is shared with the core
    Symbol: { call: true, members: ["iterator", "asyncIterator"] },
    // Error reaches run-time internals through Error.prepareStackTrace etc., so only construct, extend and instanceof
    Error: { call: true, new: true, extends: true },
    TypeError: { call: true, new: true, extends: true },
    RangeError: { call: true, new: true, extends: true },
    SyntaxError: { call: true, new: true, extends: true },
    parseInt: { call: true },
    parseFloat: { call: true },
    isNaN: { call: true },
    isFinite: { call: true },
    encodeURIComponent: { call: true },
    decodeURIComponent: { call: true },
    encodeURI: { call: true },
    decodeURI: { call: true },
    // For readers (reading bytes)
    TextDecoder: { new: true },
    TextEncoder: { new: true },
    ArrayBuffer: { new: true, members: ["isView"] },
    DataView: { new: true },
    Uint8Array: TYPED_ARRAY, Int8Array: TYPED_ARRAY, Uint8ClampedArray: TYPED_ARRAY,
    Uint16Array: TYPED_ARRAY, Int16Array: TYPED_ARRAY, Uint32Array: TYPED_ARRAY, Int32Array: TYPED_ARRAY,
    Float32Array: TYPED_ARRAY, Float64Array: TYPED_ARRAY, BigInt64Array: TYPED_ARRAY, BigUint64Array: TYPED_ARRAY,
}
/** Binary operators whose result is always a number (or BigInt); + is handled separately since it can produce strings */
const NUMERIC_BINARY = new Set<number>([
    ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.AsteriskAsteriskToken,
    ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken,
    ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
])
const NUMERIC_COMPOUND = new Set<number>([
    ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.PercentEqualsToken,
    ts.SyntaxKind.AsteriskAsteriskEqualsToken, ts.SyntaxKind.AmpersandEqualsToken, ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken,
    ts.SyntaxKind.LessThanLessThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
])

/** Escape-hatch property names (rebuilding functions, prototypes, callers, the V8 stack API). Same table as the run-time guard (guard_keys.mjs) */
const DENY_PROPS = new Set(DENY_PROP_LIST)

/** Characters rejected anywhere in a file: bidirectional control characters (Trojan Source) and zero-width characters */
const INVISIBLE_RE = /[؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/
const ASCII_IDENT_RE = /^#?[A-Za-z_$][A-Za-z0-9_$]*$/
/** Type error codes for "cannot find name" (globals not in lib; the allowlist decides those) */
const CANNOT_FIND_NAME = new Set([2304, 2552, 2580, 2581, 2582, 2583, 2584, 2591, 2592, 2593])

export type CodeCheckResult = {
    /** Failures (file:line: details) */
    errors: string[]
    /** Possible escape hatches: a[k] with a string key, dynamic regular expressions (for human review; not failures) */
    candidates: string[]
    /** Regular expressions suspected of ReDoS (for human review; not failures) */
    regexps: string[]
}

/** Checks a pack's shared code. files are the code files under shared (absolute paths) */
export const CheckPackCode = (packDir: string, files: string[]): CodeCheckResult => {
    const errors: string[] = []
    const candidates: string[] = []
    const regexps: string[] = []
    // The type checker keeps files under their symlink-resolved names, so match those
    packDir = realpathSync(packDir)
    files = files.map(f => realpathSync(f))
    const rel = (p: string) => path.relative(packDir, p)
    const sharedDir = path.join(packDir, "shared")

    const tsFiles: string[] = []
    for (const f of files) {
        if (!/\.ts$/.test(f) || /\.d\.ts$/.test(f)) { errors.push(`${rel(f)}: shared code must be .ts only (no .d.ts, .tsx or .js)`); continue }
        tsFiles.push(f)
    }

    const program = ts.createProgram(tsFiles, {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        noEmit: true,
        types: [],
        lib: [LIB],
        allowJs: false,
        paths: { "kazamap-plugin-api": [CONTRACT_PATH] },
    })
    const checker = program.getTypeChecker()
    const packFiles = new Set(tsFiles.map(f => path.resolve(f)))
    const isPackFile = (sf: TS.SourceFile) => packFiles.has(path.resolve(sf.fileName))

    for (const file of tsFiles) {
        const sf = program.getSourceFile(file)
        if (!sf) { errors.push(`${rel(file)}: cannot be read`); continue }
        const at = (node: TS.Node) => `${rel(file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`
        const snippet = (node: TS.Node) => node.getText(sf).replace(/\s+/g, " ").slice(0, 120)
        const fail = (node: TS.Node, message: string) => { errors.push(`${at(node)}: ${message} (code: ${snippet(node)})`) }

        // Type errors fail too, as a second guard: names that exist in types but vanish in the build are also TS errors
        for (const d of [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]) {
            if (d.category !== ts.DiagnosticCategory.Error) { continue }
            // "Cannot find name" (TS2304, 2552, 2580-2584, 2591-2593) means a global not in lib (TextDecoder, document etc.).
            // The allowlist decides those (so the same problem is not reported twice)
            if (CANNOT_FIND_NAME.has(d.code)) { continue }
            const line = d.start === undefined ? 0 : sf.getLineAndCharacterOfPosition(d.start).line + 1
            errors.push(`${rel(file)}:${line}: type error TS${d.code} (${ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 160)})`)
        }

        const text = readFileSync(file, "utf8")
        const invisible = text.slice(text.charCodeAt(0) === 0xFEFF ? 1 : 0).match(INVISIBLE_RE)
        if (invisible) {
            const line = text.slice(0, invisible.index).split("\n").length
            errors.push(`${rel(file)}:${line}: invisible character (U+${invisible[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}) (a bidirectional control or zero-width character; the diff would not show what the code is)`)
        }
        // Annotations that silence type errors are rejected, since type errors are part of the check (even when written inside strings)
        for (const m of text.matchAll(/@ts-(?:ignore|expect-error|nocheck)\b/g)) {
            errors.push(`${rel(file)}:${text.slice(0, m.index).split("\n").length}: do not use ${m[0]} (type errors are part of the check)`)
        }
        // Top-level declarations in a script (a file with no import or export) become globals and could fake identifier resolution in other files
        if (!ts.isExternalModule(sf)) { errors.push(`${rel(file)}: no import or export (files in shared must be modules)`) }
        for (const d of [...sf.referencedFiles, ...sf.typeReferenceDirectives, ...sf.libReferenceDirectives]) {
            errors.push(`${rel(file)}: do not use /// <reference> (${d.fileName})`)
        }

        if (/\.gen\.ts$/.test(file)) { checkGenerated(sf, fail); continue }

        const checkPropName = (node: TS.Node, name: string) => {
            if (DENY_PROPS.has(name)) { fail(node, `do not use property ${name} (an escape route to rebuilding functions or reaching prototypes)`) }
        }
        const checkIdentText = (node: TS.Identifier | TS.PrivateIdentifier) => {
            const raw = node.getText(sf)
            if (!ASCII_IDENT_RE.test(raw)) { fail(node, "identifiers must use only ASCII letters, digits, _ and $ (no Unicode escapes or non-ASCII characters)") }
            // Stops shadowing the guard function with a parameter or variable of the same name, and faking the marker (guard_keys.mjs)
            if (raw.replace(/^#/, "").startsWith(RESERVED_PREFIX)) { fail(node, `do not use names starting with ${RESERVED_PREFIX} (reserved for the guard function and marker added at build time)`) }
        }

        /** Whether the declaration is a value that survives the build (functions without a body, interfaces, types and type parameters vanish) */
        const isRuntimeDecl = (d: TS.Declaration) =>
            !(ts.isFunctionDeclaration(d) && !d.body)
            && !ts.isInterfaceDeclaration(d) && !ts.isTypeAliasDeclaration(d) && !ts.isTypeParameterDeclaration(d)

        /** Whether the identifier's declaration is inside the pack (in a module file, not ambient) */
        const resolveLocal = (symbol: TS.Symbol | undefined): "local" | "global" | "outside" | "erased" => {
            if (!symbol) { return "global" }
            const alias = (symbol.flags & ts.SymbolFlags.Alias) !== 0
            // A name that goes through import type, import { type x } or export type { x } vanishes in the build and points to the global
            // of the same name (rejected when used in a value position)
            for (let s: TS.Symbol | undefined = symbol; s && (s.flags & ts.SymbolFlags.Alias) !== 0; s = checker.getImmediateAliasedSymbol(s)) {
                if ((s.declarations ?? []).some(d => ts.isTypeOnlyImportOrExportDeclaration(d))) { return "erased" }
            }
            const target = alias ? checker.getAliasedSymbol(symbol) : symbol
            const decls = target.declarations ?? []
            // An import whose declaration cannot be found (outside the pack, unresolved) is not treated as a global
            if (decls.length === 0) { return alias ? "outside" : "global" }
            const inPack = decls.filter(d => isPackFile(d.getSourceFile()))
            if (inPack.length === decls.length) {
                // A name with no declaration that survives at run time (only overload signatures without a body, or only types)
                // vanishes in the build and points to the global of the same name
                return decls.some(isRuntimeDecl) ? "local" : "erased"
            }
            if (inPack.length === 0 && decls.every(d => program.isSourceFileDefaultLibrary(d.getSourceFile()))) { return "global" }
            return "outside"
        }

        const visit = (node: TS.Node): void => {
            // Types do not survive at run time (typeof x inside a type does not read the value)
            if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) { return }
            if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) { checkModifiers(node); return }
            if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) { return }

            checkModifiers(node)
            switch (node.kind) {
                case ts.SyntaxKind.ImportDeclaration: {
                    const n = node as TS.ImportDeclaration
                    checkSpecifier(n, n.moduleSpecifier, !!n.importClause?.isTypeOnly && !n.attributes)
                    if (!n.importClause) { fail(n, "do not use side-effect-only imports") }
                    return
                }
                case ts.SyntaxKind.ExportDeclaration: {
                    const n = node as TS.ExportDeclaration
                    if (n.moduleSpecifier) { checkSpecifier(n, n.moduleSpecifier, n.isTypeOnly && !n.attributes); return }
                    break
                }
                case ts.SyntaxKind.ImportEqualsDeclaration: fail(node, "do not use import = require()"); return
                case ts.SyntaxKind.ModuleDeclaration: fail(node, "do not use namespace, declare module or declare global"); return
                case ts.SyntaxKind.Decorator: fail(node, "do not use decorators"); return
                case ts.SyntaxKind.WithStatement: fail(node, "do not use with"); return
                case ts.SyntaxKind.DebuggerStatement: fail(node, "do not use debugger"); return
                case ts.SyntaxKind.MetaProperty: fail(node, "do not use import.meta or new.target"); return
                case ts.SyntaxKind.TaggedTemplateExpression:
                    // Only String.raw`...` (a tag function receives the string parts and can do anything)
                    if (!isStringRaw((node as TS.TaggedTemplateExpression).tag)) { fail(node, "tagged templates: only String.raw is allowed"); return }
                    break
                case ts.SyntaxKind.JsxElement: case ts.SyntaxKind.JsxSelfClosingElement: case ts.SyntaxKind.JsxFragment:
                    fail(node, "do not use JSX"); return
                case ts.SyntaxKind.ThisKeyword: case ts.SyntaxKind.SuperKeyword:
                    if (!insideClassMember(node)) { fail(node, `${node.getText(sf)} only inside class methods (this in a plain function can be the global object; super in an object literal is Object.prototype)`) }
                    break
                case ts.SyntaxKind.CallExpression:
                    if ((node as TS.CallExpression).expression.kind === ts.SyntaxKind.ImportKeyword) { fail(node, "do not use dynamic import()"); return }
                    checkRegExpCall(node as TS.CallExpression)
                    break
                case ts.SyntaxKind.NewExpression: checkRegExpCall(node as TS.NewExpression); break
                case ts.SyntaxKind.RegularExpressionLiteral: {
                    const m = /^\/(.*)\/([a-z]*)$/s.exec(node.getText(sf))!
                    checkRegExp(node, m[1], m[2])
                    break
                }
                case ts.SyntaxKind.PrivateIdentifier: checkIdentText(node as TS.PrivateIdentifier); break
                case ts.SyntaxKind.ImportSpecifier: case ts.SyntaxKind.ExportSpecifier: {
                    // export { a as "name" } (a string export name) is rejected: it could create the marker's name outside the identifier check
                    const n = node as TS.ImportSpecifier | TS.ExportSpecifier
                    if ([n.name, n.propertyName].some(x => x && ts.isStringLiteral(x))) { fail(n, "do not use strings as import or export names") }
                    // In export { x } (without from), x must be a value declared in the pack that survives at run time. Names not in lib
                    // (fetch, document, process) only give a "cannot find name" type error (which is dropped), and the identifier check does
                    // not look at export names, so it is checked here. Type-only exports (export type { X }, export { type X }, interface names) pass
                    if (ts.isExportSpecifier(n) && !n.parent.parent.moduleSpecifier && !n.isTypeOnly && !n.parent.parent.isTypeOnly) {
                        const local = checker.getExportSpecifierLocalTargetSymbol(n)
                        const target = local && (local.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(local) : local
                        if (!local || !target) { fail(n, `exported ${(n.propertyName ?? n.name).getText(sf)} is not declared in the pack`) }
                        else if ((target.flags & ts.SymbolFlags.Value) !== 0 && resolveLocal(local) !== "local") {
                            fail(n, `exported ${(n.propertyName ?? n.name).getText(sf)} is not a value in the pack (a global, something outside the pack, or a declaration that does not exist at run time)`)
                        }
                    }
                    break
                }
                case ts.SyntaxKind.ElementAccessExpression: checkElementAccess(node as TS.ElementAccessExpression); break
                case ts.SyntaxKind.Identifier: checkIdentifier(node as TS.Identifier); break
            }
            // Property names (declarations, object keys, destructuring names)
            if ((ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isGetAccessor(node)
                || ts.isSetAccessor(node) || ts.isEnumMember(node)) && node.name) {
                const name = propertyNameText(node.name)
                // A computed key { [k]: v } only creates an own property (even __proto__ does not change the prototype), so only literal names are checked
                if (name !== undefined) { checkPropName(node.name, name) }
            }
            // ({ [k]: v } = o): a computed key in destructuring is the same as reading o[k] (a building { [k]: v } only creates an own property, so it is skipped)
            if (ts.isPropertyAssignment(node) && ts.isComputedPropertyName(node.name) && ts.isObjectLiteralExpression(node.parent) && isWriteTarget(node.parent)) {
                checkKey(node.name, node.name.expression, false)
            }
            // const { constructor } = o (the name itself is the property name)
            if (ts.isBindingElement(node) && !node.propertyName && ts.isObjectBindingPattern(node.parent) && ts.isIdentifier(node.name)) {
                checkPropName(node.name, node.name.text)
            }
            if (ts.isBindingElement(node) && node.propertyName) {
                const name = propertyNameText(node.propertyName)
                if (name !== undefined) { checkPropName(node.propertyName, name) }
                // const { [k]: v } = o is the same as reading o[k]
                if (ts.isComputedPropertyName(node.propertyName)) { checkKey(node.propertyName, node.propertyName.expression, false) }
            }
            ts.forEachChild(node, visit)
        }

        const checkModifiers = (node: TS.Node) => {
            if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)) {
                fail(node, "do not use declare (ambient declarations can hide run-time globals from the type check)")
            }
        }

        const checkSpecifier = (node: TS.Node, spec: TS.Expression, typeOnly: boolean) => {
            if (!ts.isStringLiteral(spec)) { fail(node, "the import specifier is not a string"); return }
            const s = spec.text
            if (s === "kazamap-plugin-api") {
                // The contract is types only (never resolved at run time). `import { type X }` leaves the statement, so `import type` is required
                if (!typeOnly) { fail(node, "import kazamap-plugin-api with `import type`") }
            } else if (s.startsWith(".")) {
                // Only within shared/ (files outside shared/ are not checked here and are not in the build's guarded copy)
                const target = path.resolve(path.dirname(file), s)
                if (!target.startsWith(packDir + path.sep)) { fail(node, `imports from outside the pack (${s}; only the contract kazamap-plugin-api is allowed)`) }
                else if (!target.startsWith(sharedDir + path.sep)) { fail(node, `imports from outside shared/ (${s}; code in shared/ imports only from shared/)`) }
            } else {
                fail(node, `imports ${s} (only the types of the contract kazamap-plugin-api and files in the pack are allowed; see docs/plugins/README.md, section 0)`)
            }
        }

        const checkIdentifier = (id: TS.Identifier) => {
            checkIdentText(id)
            const parent = id.parent
            // Property name: b in a.b
            if (ts.isPropertyAccessExpression(parent) && parent.name === id) { checkPropName(id, id.text); return }
            // Declaration names, labels and import/export names are checked elsewhere (property names in visit)
            if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isGetAccessor(parent)
                || ts.isSetAccessor(parent) || ts.isEnumMember(parent) || ts.isPropertySignature(parent) || ts.isMethodSignature(parent)) && parent.name === id) { return }
            if (ts.isBindingElement(parent) && parent.propertyName === id) { return }
            if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) { return }
            if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) { return }
            if (ts.isQualifiedName(parent)) { return }

            let symbol: TS.Symbol | undefined
            if (ts.isShorthandPropertyAssignment(parent) && parent.name === id) {
                checkPropName(id, id.text)
                symbol = checker.getShorthandAssignmentValueSymbol(parent)
            } else {
                symbol = checker.getSymbolAtLocation(id)
            }
            if (id.text === "arguments") { fail(id, "do not use arguments (use rest parameters ...args)"); return }
            const where = resolveLocal(symbol)
            if (where === "local") { return }
            if (where === "outside") { fail(id, `${id.text} is a value from outside the pack (only declarations in the pack and allowed globals may be used)`); return }
            if (where === "erased") { fail(id, `${id.text} points to a declaration that does not exist at run time (import type, a function without a body); it vanishes in the build and becomes the global of the same name`); return }
            checkGlobal(id)
        }

        /** How a global is used: only those in the table, only in the forms it allows */
        const checkGlobal = (id: TS.Identifier) => {
            const name = id.text
            const rule = Object.hasOwn(GLOBALS, name) ? GLOBALS[name] : undefined
            if (!rule) { fail(id, `global ${name} is not allowed (not on the allowlist; nothing that reaches the network, the screen or the runtime environment)`); return }
            if (rule.value) { return }
            const parent = id.parent
            if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === id) {
                const isNew = ts.isNewExpression(parent)
                if (isNew ? !rule.new : !rule.call) { fail(parent, `${name} cannot be ${isNew ? "constructed with new" : "called"}`); return }
                if (name === "Date") { checkDateArgs(parent as TS.NewExpression) }
                return
            }
            if (ts.isPropertyAccessExpression(parent) && parent.expression === id) { checkGlobalMember(parent, name, parent.name.text, rule); return }
            if (ts.isElementAccessExpression(parent) && parent.expression === id) {
                const key = literalKey(parent.argumentExpression)
                if (key === undefined) { fail(parent, `${name}[…] must be looked up with a string literal`); return }
                checkGlobalMember(parent, name, key, rule)
                return
            }
            if (ts.isBinaryExpression(parent) && parent.right === id && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) { return }
            if (ts.isExpressionWithTypeArguments(parent) && ts.isHeritageClause(parent.parent) && parent.parent.token === ts.SyntaxKind.ExtendsKeyword) {
                if (!rule.extends) { fail(parent, `${name} cannot be extended`) }
                return
            }
            const forms = [rule.members ? `${name}.m(…)` : "", rule.call ? `${name}(…)` : "", rule.new ? `new ${name}(…)` : ""].filter(f => f).join(", ")
            const hint = rule.call ? `; to pass it to a function, write x => ${name}(x)` : ""
            fail(id, `global ${name} is used as a value (aliasing it, passing it to a function or reassigning it is not allowed; use it as ${forms}${hint})`)
        }

        const checkGlobalMember = (access: TS.Node, name: string, member: string, rule: GlobalRule) => {
            const ok = rule.members === "*" ? !(rule.denyMembers ?? []).includes(member) : (rule.members ?? []).includes(member)
            if (!ok || DENY_PROPS.has(member)) {
                const why = name === "Math" && member === "random" ? " (it gives a different value on each run; packs must be deterministic)" : ""
                fail(access, `${name}.${member} is not allowed${why}`)
                return
            }
            if (isWriteTarget(access)) { fail(access, `${name}.${member} is reassigned (do not modify built-ins)`) }
        }

        /** new Date(...): at least one argument and no spread (Date without arguments is the current time) */
        const checkDateArgs = (node: TS.NewExpression) => {
            const args = node.arguments ?? []
            if (args.length === 0 || args.some(a => ts.isSpreadElement(a))) {
                fail(node, "do not use new Date() without arguments (it gives the current time; packs must be deterministic)")
            }
        }

        /**
         * a[k]: if k is a literal (or built from const strings), the name is checked. Keys that are numbers by syntax pass.
         * Keys typed as numbers or unions of literals are not listed; string and similar keys become "possible escape hatches".
         * Types can be faked, though (any, type assertions, array covariance: from one read with a faked k = "constructor" you can reach
         * Object -> Object.getOwnPropertyDescriptor(..., "constructor") -> Function), so filtering by type only keeps the list readable.
         * SECURITY (pack sandbox): the real guard is the run-time guard that rewrites a[k] into the guard function at build time (guard_keys.mjs)
         */
        const checkElementAccess = (node: TS.ElementAccessExpression) => {
            // [k] on a global is checked in checkGlobal
            if (ts.isIdentifier(node.expression) && resolveLocal(checker.getSymbolAtLocation(node.expression)) === "global") { return }
            checkKey(node, node.argumentExpression, isWriteTarget(node))
        }

        const checkKey = (node: TS.Node, key: TS.Expression, write: boolean) => {
            // A literal key, or one built from const strings ("constr" + "uctor" is also checked by name)
            const literal = literalKey(key) ?? patternText(key)
            if (literal !== undefined) { checkPropName(node, literal); return }
            if (isNumeric(key)) { return }
            // o[Symbol.iterator]: a symbol key is not a name (which Symbol.m may be used is checked in checkGlobal)
            if (ts.isPropertyAccessExpression(key) && ts.isIdentifier(key.expression) && key.expression.text === "Symbol"
                && resolveLocal(checker.getSymbolAtLocation(key.expression)) === "global") { return }
            const type = checker.getTypeAtLocation(key)
            const parts = type.isUnion() ? type.types : [type]
            // A type that includes an escape-hatch name is wrong without any faking
            if (parts.some(t => t.isStringLiteral() && DENY_PROPS.has(t.value))) { fail(node, "uses an escape-route property name as a key"); return }
            if (parts.every(t => (t.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike)) !== 0 || t.isStringLiteral())) { return }
            candidates.push(`${at(node)}: ${write ? "write" : "read"} ${snippet(node)} (key type ${checker.typeToString(type)}; a person checks that it cannot be __proto__ or constructor; guarding it with a Map or Object.hasOwn is preferred)`)
        }

        /**
         * Whether the expression is always a number (or BigInt) at run time. Checked by syntax, not types: numeric literals, arithmetic
         * (+ only when both sides are numbers), ++/--, the built-in Math.*(), Number(), parseInt(), parseFloat() (they are the real ones,
         * since aliasing and overwriting globals are rejected), and const/let that start as numbers and are only assigned numbers (for loop indexes)
         */
        const isNumeric = (e: TS.Expression, depth = 0): boolean => {
            if (depth > 20) { return false }
            const next = (x: TS.Expression) => isNumeric(x, depth + 1)
            while (ts.isParenthesizedExpression(e)) { e = e.expression }
            if (ts.isNumericLiteral(e) || ts.isBigIntLiteral(e)) { return true }
            if (ts.isPrefixUnaryExpression(e)) {
                return [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.TildeToken, ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(e.operator)
            }
            if (ts.isPostfixUnaryExpression(e)) { return true }
            if (ts.isBinaryExpression(e)) {
                const op = e.operatorToken.kind
                if (op === ts.SyntaxKind.PlusToken) { return next(e.left) && next(e.right) }
                return NUMERIC_BINARY.has(op)
            }
            if (ts.isConditionalExpression(e)) { return next(e.whenTrue) && next(e.whenFalse) }
            if (ts.isCallExpression(e)) {
                const callee = e.expression
                const global = (x: TS.Expression) => ts.isIdentifier(x) && resolveLocal(checker.getSymbolAtLocation(x)) === "global"
                if (ts.isIdentifier(callee) && ["Number", "parseInt", "parseFloat"].includes(callee.text) && global(callee)) { return true }
                return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Math" && global(callee.expression)
                    && !["random"].includes(callee.name.text)
            }
            if (ts.isIdentifier(e)) {
                const symbol = checker.getSymbolAtLocation(e)
                const decl = symbol?.valueDeclaration
                if (!symbol || !decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || !isPackFile(decl.getSourceFile())) { return false }
                if (!decl.initializer || !next(decl.initializer)) { return false }
                if (decl.parent.flags & ts.NodeFlags.Const) { return true }
                // let: every write in the same file (only this file can write it from outside the declaration) must be a number
                return writesOf(symbol).every(w => w.kind === "update" || (w.value !== undefined && next(w.value)))
            }
            return false
        }

        /** Collects writes to a variable (right-hand side of =, ++/--, compound assignment) */
        const writesOf = (symbol: TS.Symbol) => {
            const out: { kind: "assign" | "update", value?: TS.Expression }[] = []
            const scan = (n: TS.Node): void => {
                if (ts.isIdentifier(n) && checker.getSymbolAtLocation(n) === symbol && isWriteTarget(n)) {
                    let p = n.parent
                    while (ts.isParenthesizedExpression(p)) { p = p.parent }
                    if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) { out.push({ kind: "update" }) }
                    else if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) { out.push({ kind: "assign", value: p.right }) }
                    // Compound assignment (-= etc.) is arithmetic, so a number. Only += also needs a numeric right-hand side
                    else if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) { out.push({ kind: "assign", value: p.right }) }
                    else if (ts.isBinaryExpression(p) && NUMERIC_COMPOUND.has(p.operatorToken.kind)) { out.push({ kind: "update" }) }
                    else { out.push({ kind: "assign" }) }  // destructuring, for of etc.: the value is unknown
                }
                ts.forEachChild(n, scan)
            }
            scan(sf)
            return out
        }

        const checkRegExpCall = (node: TS.CallExpression | TS.NewExpression) => {
            const callee = node.expression
            if (ts.isIdentifier(callee) && callee.text === "RegExp" && resolveLocal(checker.getSymbolAtLocation(callee)) === "global") {
                const [pattern, flags] = node.arguments ?? []
                const source = pattern && patternText(pattern)
                if (source !== undefined && (!flags || ts.isStringLiteralLike(flags))) {
                    checkRegExp(node, source, flags ? (flags as TS.StringLiteralLike).text : "")
                } else {
                    candidates.push(`${at(node)}: dynamic regular expression ${snippet(node)} (a person checks it for ReDoS)`)
                }
            }
            // "...".match("...") and search("...") turn a string into a regular expression
            if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(callee) && ["match", "matchAll", "search"].includes(callee.name.text)) {
                const [pattern] = node.arguments
                const source = pattern && patternText(pattern)
                if (source !== undefined) { checkRegExp(node, source, "") }
            }
        }

        /** Whether it is String.raw (raw of the global String) */
        const isStringRaw = (tag: TS.Expression) => ts.isPropertyAccessExpression(tag) && tag.name.text === "raw"
            && ts.isIdentifier(tag.expression) && tag.expression.text === "String" && resolveLocal(checker.getSymbolAtLocation(tag.expression)) === "global"

        /**
         * Builds a regular expression's source from literals and const strings ("...", `...${X}...`, String.raw`...`, +, ["..."].join("...")).
         * Only literal arrays (a const array can be pushed to later, so it is not used). undefined if it cannot be built
         */
        const patternText = (e: TS.Expression, depth = 0): string | undefined => {
            if (depth > 20) { return undefined }
            const next = (x: TS.Expression) => patternText(x, depth + 1)
            while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) { e = e.expression }
            if (ts.isStringLiteralLike(e)) { return e.text }
            if (ts.isTemplateExpression(e)) { return joinTemplate(e, false, next) }
            if (ts.isTaggedTemplateExpression(e) && isStringRaw(e.tag)) {
                return ts.isNoSubstitutionTemplateLiteral(e.template) ? e.template.rawText ?? e.template.text : joinTemplate(e.template, true, next)
            }
            if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
                const [l, r] = [next(e.left), next(e.right)]
                return l === undefined || r === undefined ? undefined : l + r
            }
            if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "join" && e.arguments.length <= 1) {
                let arr: TS.Expression = e.expression.expression
                while (ts.isParenthesizedExpression(arr) || ts.isAsExpression(arr)) { arr = arr.expression }
                if (!ts.isArrayLiteralExpression(arr)) { return undefined }
                const items = arr.elements.map(x => ts.isSpreadElement(x) ? undefined : next(x))
                const sep = e.arguments.length ? next(e.arguments[0]) : ","
                return items.some(x => x === undefined) || sep === undefined ? undefined : items.join(sep)
            }
            if (ts.isIdentifier(e)) {
                let symbol = checker.getSymbolAtLocation(e)
                if (symbol && symbol.flags & ts.SymbolFlags.Alias) { symbol = checker.getAliasedSymbol(symbol) }
                const decl = symbol?.valueDeclaration
                if (decl && ts.isVariableDeclaration(decl) && decl.initializer && isPackFile(decl.getSourceFile())
                    && ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const)) { return next(decl.initializer) }
            }
            return undefined
        }
        const joinTemplate = (t: TS.TemplateExpression, raw: boolean, next: (x: TS.Expression) => string | undefined) => {
            const part = (l: TS.TemplateHead | TS.TemplateMiddle | TS.TemplateTail) => raw ? l.rawText ?? l.text : l.text
            let out = part(t.head)
            for (const span of t.templateSpans) {
                const v = next(span.expression)
                if (v === undefined) { return undefined }
                out += v + part(span.literal)
            }
            return out
        }

        const checkRegExp = (node: TS.Node, source: string, flags: string) => {
            if (!checkSync) { regexps.push(`${at(node)}: /${source}/${flags} (not checked: recheck is not installed)`); return }
            const result = checkSync(source, flags, { timeout: 2000 })
            if (result.status !== "safe") {
                regexps.push(`${at(node)}: /${source}/${flags} (${result.status === "vulnerable" ? `ReDoS risk: ${result.complexity?.summary ?? ""}` : `cannot decide: ${result.error?.kind ?? ""}`})`)
            }
        }

        visit(sf)
    }
    return { errors, candidates, regexps }
}

/** *.gen.ts is data: only export const X = <literal> (as const and satisfies <type> are allowed) */
const checkGenerated = (sf: TS.SourceFile, fail: (node: TS.Node, message: string) => void) => {
    const isLiteral = (e: TS.Expression): boolean => {
        if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isParenthesizedExpression(e)) { return isLiteral(e.expression) }
        if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) { return true }
        if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken) { return ts.isNumericLiteral(e.operand) }
        if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind)) { return true }
        if (ts.isArrayLiteralExpression(e)) { return e.elements.every(isLiteral) }
        if (ts.isObjectLiteralExpression(e)) {
            return e.properties.every(p => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name)
                && !DENY_PROPS.has(propertyNameText(p.name) ?? "") && isLiteral(p.initializer))
        }
        return false
    }
    for (const st of sf.statements) {
        if (ts.isImportDeclaration(st) && st.importClause?.isTypeOnly) { continue }
        if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) { continue }
        const ok = ts.isVariableStatement(st)
            && (st.declarationList.flags & ts.NodeFlags.Const) !== 0
            && st.declarationList.declarations.every(d => d.initializer && isLiteral(d.initializer))
            && !ts.getModifiers(st)?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword)
        if (!ok) { fail(st, "generated files (*.gen.ts) may contain only const literals (no functions, calls or references to other values)") }
    }
}

const propertyNameText = (name: TS.PropertyName): string | undefined => {
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) { return name.text }
    if (ts.isComputedPropertyName(name)) { return literalKey(name.expression) }
    return undefined
}

/** A literal key ("...", `...`, a number). undefined otherwise */
const literalKey = (e: TS.Expression): string | undefined => {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) { e = e.expression }
    if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) { return e.text }
    return undefined
}

/** Whether it is the target of an assignment, ++/-- or delete (including inside destructuring) */
const isWriteTarget = (node: TS.Node): boolean => {
    let child = node
    let parent = node.parent
    while (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) {
        child = parent
        parent = parent.parent
    }
    if (ts.isDeleteExpression(parent)) { return true }
    if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))
        && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator)) { return true }
    if (ts.isBinaryExpression(parent) && parent.left === child
        && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) { return true }
    // [a.b] = ..., ({ x: a.b } = ...), for (a.b of ...)
    if (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent) || ts.isShorthandPropertyAssignment(parent)
        || (ts.isPropertyAssignment(parent) && parent.initializer === child) || ts.isObjectLiteralExpression(parent)) {
        return isWriteTarget(parent)
    }
    if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === child) { return true }
    return false
}

/** Whether this or super is inside a class member (arrow functions use the outer this, so look further out) */
const insideClassMember = (node: TS.Node): boolean => {
    for (let n = node.parent; n; n = n.parent) {
        if (ts.isArrowFunction(n)) { continue }
        // Inside a computed key ([...] name), this and super belong outside that member (to the enclosing function). Skip the member and continue
        if (ts.isComputedPropertyName(n)) { n = n.parent; continue }
        if (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isSourceFile(n)) { return false }
        if (ts.isClassStaticBlockDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n)
            || ts.isPropertyDeclaration(n)) { return ts.isClassLike(n.parent) }
        // In an object method { m() { this } }, this is that object and super is Object.prototype, so they are rejected
        if (ts.isMethodDeclaration(n)) { return ts.isClassLike(n.parent) }
    }
    return false
}
