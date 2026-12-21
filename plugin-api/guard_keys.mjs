// Run-time guard: rewrites a[k] in a pack's shared code so the key goes through a function that throws when the key is an
// escape-hatch name (constructor, __proto__ etc.). The key type of a[k] can be faked with any, type assertions or array covariance,
// so the static check (check_code.ts) lists "possible escape hatches" only to keep the list small enough for a human to read;
// the real guard is here.
//
// What is rewritten is the copy gen.mjs makes (shared/plugins.guarded/<pack dir>/shared/; not in git). plugins.gen.ts imports the copy,
// so the api's esbuild, the web UI's vite and tsx (development, golden) all read the same copy (one entry point). With a loader hook
// or a bundler plugin, tsx loads packs as CJS, so an ESM hook could not rewrite them, and each entry point could leak.
// check.ts and the contract test harness copy the pack to a temp directory with ImportGuardedPack (guarded_import.ts) before loading it.
//
//   - In a[k] (read, write, a[k](...) calls, delete, compound assignment, a?.[k]), k becomes __kz_key(k)
//   - Computed keys in destructuring (const { [k]: v } = o, ({ [k]: v } = o)) are rewritten too. { [k]: v } that builds an object is not
//   - Not rewritten: literal keys ("x", 1; check_code.ts checks the names) and keys that are numbers by syntax alone (numeric literals,
//     arithmetic such as - * / %, ++/--, unary + - ~). Identifiers (i) and calls (Math.floor(x)) are rewritten, because a pack can
//     declare the same names and fake them (__kz_key returns numbers unchanged)
//   - The guard function is put at the start of line 1 (line numbers do not change). It is a function declaration, so it is hoisted
//     and works in the middle of circular imports. The check uses no global names (a pack could declare String etc. and fake them).
//     Only TypeError is looked up by name, but even if a pack declares its own TypeError, the throw still happens and the key is never
//     read (only the thrown value becomes the pack's). Names starting with __kz_ cannot be used in packs (check_code.ts).
//   - The key is turned into a string only once, so side effects of toString or Symbol.toPrimitive cannot make the checked name
//     differ from the name that is read
// SECURITY (pack sandbox): this guard is what stops a pack's code from reaching constructors and prototypes at run time.
// When changing: keep every entry point loading the guarded copy, and keep the helper free of names a pack could redeclare.
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

/** Property names that are escape hatches (rebuilding functions, prototypes, callers, the V8 stack API). Shared with the static check in check_code.ts */
export const DENY_PROPS = [
    "constructor", "__proto__", "prototype", "caller", "callee", "arguments",
    "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__",
    "prepareStackTrace", "captureStackTrace", "stackTraceLimit",
]
/** Name prefix packs cannot use (so the guard function and the marker cannot be faked) */
export const RESERVED_PREFIX = "__kz_"
/** Name of the guard function */
export const GUARD_FN = `${RESERVED_PREFIX}key`
/** Marker added to the copy's shared/index.ts (read by plugins.gen.ts, which warns about ones without a registry) */
export const GUARD_MARKER = `${RESERVED_PREFIX}guarded`
/** Start of the error message when the guard blocks a key */
export const GUARD_ERROR = "kazamap: blocked property key"
/** Where the copies go (next to plugins.gen.ts, the gen.mjs output) */
export const GUARDED_DIR = "plugins.guarded"

const HELPER = [
    `function ${GUARD_FN}<const K>(k: K): K {`,
    `const v: any = k;`,
    `if (typeof v === "number" || typeof v === "symbol") { return k }`,
    "const s = `${v}`;",
    `switch (s) { ${DENY_PROPS.map(p => `case ${JSON.stringify(p)}:`).join(" ")} throw new TypeError(${JSON.stringify(`${GUARD_ERROR}: `)} + s) }`,
    `return s as any`,
    `};`,
].join(" ")

/**
 * Finds TypeScript (a devDependency of the api and the web UI; plugin-api and shared do not have it).
 * Looks in the current directory (/app in Docker), then the repository's api, then webui. null if not found
 */
export const LoadTypeScript = (pluginApiDir) => {
    for (const base of [process.cwd(), path.join(pluginApiDir, "../api"), path.join(pluginApiDir, "../webui")]) {
        try { return createRequire(path.join(base, "package.json"))("typescript") } catch { /* next */ }
    }
    return null
}

/** Whether the expression is always a number (or BigInt) by syntax alone (identifiers and calls do not count, since they can be faked) */
const isNumericSyntax = (ts, e) => {
    while (ts.isParenthesizedExpression(e)) { e = e.expression }
    if (ts.isNumericLiteral(e) || ts.isBigIntLiteral(e)) { return true }
    // Unary + - ~ ++ -- and postfix ++ -- give a number (or BigInt; + on a BigInt throws) whatever the operand
    if (ts.isPrefixUnaryExpression(e)) { return e.operator !== ts.SyntaxKind.ExclamationToken }
    if (ts.isPostfixUnaryExpression(e)) { return true }
    if (ts.isBinaryExpression(e)) {
        const op = e.operatorToken.kind
        if (op === ts.SyntaxKind.PlusToken) { return isNumericSyntax(ts, e.left) && isNumericSyntax(ts, e.right) }
        return [
            ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.AsteriskAsteriskToken,
            ts.SyntaxKind.AmpersandToken, ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken,
            ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
        ].includes(op)
    }
    if (ts.isConditionalExpression(e)) { return isNumericSyntax(ts, e.whenTrue) && isNumericSyntax(ts, e.whenFalse) }
    return false
}

/** Whether the expression is a destructuring assignment target (({ ... } = o), for ({ ... } of xs), and [ ... ] or { a: { ... } } inside them) */
const isAssignmentTarget = (ts, e) => {
    let child = e
    let p = e.parent
    while (ts.isParenthesizedExpression(p)) { child = p; p = p.parent }
    if (ts.isBinaryExpression(p)) { return p.left === child && p.operatorToken.kind === ts.SyntaxKind.EqualsToken }
    if (ts.isForOfStatement(p) || ts.isForInStatement(p)) { return p.initializer === child }
    if (ts.isArrayLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) { return isAssignmentTarget(ts, p) }
    if (ts.isPropertyAssignment(p) && p.initializer === child) { return isAssignmentTarget(ts, p.parent) }
    return false
}

/** Keys left as they are: literals (after removing as, satisfies and !) and keys that are numbers by syntax alone */
const keepsKey = (ts, e) => {
    let x = e
    while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isSatisfiesExpression(x) || ts.isNonNullExpression(x)) { x = x.expression }
    if (ts.isStringLiteralLike(x) || ts.isNumericLiteral(x)) { return true }
    return isNumericSyntax(ts, x)
}

/**
 * Rewrites a[k] in one file. marker: append the marker (export const __kz_guarded = true) at the end (for shared/index.ts).
 * Returns the rewritten code and the number of places rewritten
 */
export const GuardSource = (ts, text, fileName, { marker = false } = {}) => {
    const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    /** [position, text to insert, order]. At the same position, a closing parenthesis (order 0) goes before an opening one (order 1) */
    const inserts = []
    const wrap = (e) => {
        inserts.push([e.getStart(sf), `${GUARD_FN}(`, 1])
        inserts.push([e.getEnd(), ")", 0])
    }
    const visit = (node) => {
        if (ts.isElementAccessExpression(node)) {
            if (!keepsKey(ts, node.argumentExpression)) { wrap(node.argumentExpression) }
        } else if (ts.isComputedPropertyName(node)) {
            // A computed key in destructuring (const { [k]: v } = o, ({ [k]: v } = o)) is the same as reading o[k]. { [k]: v } that builds an
            // object only creates an own property, so it is not rewritten. Keys in classes and types are definitions, so they are skipped
            const p = node.parent
            const target = ts.isBindingElement(p)
                || (ts.isPropertyAssignment(p) && p.name === node && ts.isObjectLiteralExpression(p.parent) && isAssignmentTarget(ts, p.parent))
            if (target && !keepsKey(ts, node.expression)) { wrap(node.expression) }
        }
        ts.forEachChild(node, visit)
    }
    visit(sf)
    const count = inserts.length / 2
    let out = text
    // Insert from the end so earlier positions do not shift. At the same position the later insert ends up first, so opening parentheses go in first
    for (const [pos, s] of [...inserts].sort((a, b) => b[0] - a[0] || b[2] - a[2])) {
        out = out.slice(0, pos) + s + out.slice(pos)
    }
    if (count > 0) {
        const bom = out.charCodeAt(0) === 0xFEFF ? 1 : 0
        out = out.slice(0, bom) + HELPER + out.slice(bom)
    }
    if (marker) { out += `${out.endsWith("\n") ? "" : "\n"}export const ${GUARD_MARKER} = true\n` }
    return { code: out, count }
}

/** Writes only when the contents changed (so vite and tsx watch do not reload the same contents again). Writes a temp file and renames it */
export const WriteIfChanged = (file, data) => {
    try { if (fs.readFileSync(file).equals(Buffer.from(data))) { return false } } catch { /* missing */ }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, file)
    return true
}

/** Copies one file (.ts is rewritten, others copied as is). The marker is added to index.ts directly under shared. Removes the copy if src is gone */
export const GuardFile = (ts, srcShared, outShared, src) => {
    const rel = path.relative(srcShared, src)
    const out = path.join(outShared, rel)
    if (!fs.existsSync(src)) { fs.rmSync(out, { force: true }); return }
    if (/\.ts$/.test(src) && !/\.d\.ts$/.test(src)) {
        WriteIfChanged(out, GuardSource(ts, fs.readFileSync(src, "utf8"), src, { marker: rel === "index.ts" }).code)
    } else {
        WriteIfChanged(out, fs.readFileSync(src))
    }
}

const walkFiles = (dir) => fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const p = path.join(dir, e.name)
        return e.isDirectory() ? (e.name === "node_modules" ? [] : walkFiles(p)) : [p]
    })
    : []

/**
 * Copies (and rewrites) a pack's whole shared/. Files that exist only in the copy are removed.
 * With cache (src path -> mtime and size), only changed files are rewritten (gen.mjs --watch)
 */
export const GuardPackShared = (ts, srcShared, outShared, cache) => {
    const srcFiles = walkFiles(srcShared)
    const expected = new Set(srcFiles.map(f => path.join(outShared, path.relative(srcShared, f))))
    for (const f of walkFiles(outShared)) {
        if (!expected.has(f)) { fs.rmSync(f, { force: true }) }
    }
    for (const src of srcFiles) {
        const st = fs.statSync(src)
        const stamp = `${st.mtimeMs}:${st.size}`
        if (cache && cache.get(src) === stamp && fs.existsSync(path.join(outShared, path.relative(srcShared, src)))) { continue }
        GuardFile(ts, srcShared, outShared, src)
        cache?.set(src, stamp)
    }
}

/** List of the copies' sources, directly under the copies' location: copy directory name -> original shared/, relative to that location. Watched by the web UI's vite */
export const GUARDED_SOURCES = "sources.json"

/** Cache of gen.mjs's code check results, directly under the copies' location (hash of a pack's shared/ contents -> what failed) */
export const GUARDED_CHECK_CACHE = "check-cache.json"

/** Removes everything in the copies' location outside keep (the packs' copy directories), i.e. copies of packs no longer imported. Keeps sources.json and check-cache.json directly under it */
export const PruneGuarded = (guardedRoot, keep) => {
    const keepDirs = keep.map(d => path.resolve(d) + path.sep)
    const keepFiles = [GUARDED_SOURCES, GUARDED_CHECK_CACHE].map(f => path.join(guardedRoot, f))
    for (const f of walkFiles(guardedRoot)) {
        if (!keepFiles.includes(f) && !keepDirs.some(d => f.startsWith(d))) { fs.rmSync(f, { force: true }) }
    }
    const removeEmpty = (dir) => {
        if (!fs.existsSync(dir)) { return }
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) { if (e.isDirectory()) { removeEmpty(path.join(dir, e.name)) } }
        if (dir !== guardedRoot && fs.readdirSync(dir).length === 0) { fs.rmdirSync(dir) }
    }
    removeEmpty(guardedRoot)
}
