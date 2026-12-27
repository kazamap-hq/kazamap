// Snapshot of a pack's contents, and the diff and risk level between two snapshots. Used by check.ts --base.
//
// Snapshot (JSON; every file is kept as relative path -> sha256, so the same file list as contentHash can be used later):
//   items: the loaded pack (after LoadPacks) split by content ID (scenarios/<id>, basemaps/<id>, srid/srids/<number> etc.).
//          Functions are "[function <hash of contents>]" (swapping one is L3). Font declarations (data/fonts.json) are fontSources/<fontstack>
//   code: a hash per function in the shared code (outermost function, arrow, method; everything inside, literals included, but not
//         comments, whitespace or types), and a hash of the skeleton of expressions outside functions (calls, operations etc.)
//   data: a hash of the literals of each statement outside functions (data inside code that items do not show, such as lookup tables).
//         Statements that functions read by name are listed in functionData, and changing them is L3. import/export statements are code
//   hosts: hosts per fetcher (api, browser, build, link). For shared hosts, host + the head of the path (SHARED_HOSTS).
//          URLs fetched by basemap styles (data/styles) and by templates for basemaps built from masters (data/basemaps) also go
//          into browser (changing those files' contents is L1, so new hosts are raised to L2 here)
//   candidates, regexps: check_code.ts's possible escape hatches and ReDoS lists (without line numbers)
//
// Levels: L0 docs and tests / L1 data / L2 added declarations (new hosts, license classes, boundary lines, ai texts, SQL) /
//          L3 code (changed functions, new possible escape hatches) / L4 privileged (code outside shared, anything that runs in the build or CI,
//          the manifest's apiVersion, kind and packs, failed checks, an unreadable base)
// SECURITY (pack review levels): the level decides how much a person reviews (L2 and up go to the core reviewers). A level that comes
// out too low is a hole, so when in doubt, lean to the higher level.
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type * as TS from "../api/node_modules/typescript/lib/typescript"
import { LoadTypeScript } from "./guard_keys.mjs"

export const SNAPSHOT_FORMAT = 2

export type HostUser = "api" | "browser" | "build" | "link"

export type PackSnapshot = {
    format: number
    id: string
    items: Record<string, unknown>
    code: Record<string, string>
    data: Record<string, string>
    /** Statements in data that functions read by name (changing them is L3) */
    functionData: string[]
    files: Record<string, string>
    hosts: Record<HostUser, string[]>
    candidates: string[]
    regexps: string[]
}

export type RiskLevel = 0 | 1 | 2 | 3 | 4

export type SnapshotChange = {
    level: RiskLevel
    /** Heading (kind of thing changed) */
    kind: string
    /** Item (content ID, function name, file) */
    item: string
    /** What changed (a short text for people) */
    detail: string
}

/**
 * Shared hosts where anyone can put files. For URLs on these, whether a host is "already known" is judged by the host plus the first
 * segments path segments (raw.githubusercontent.com/<owner>/<repo>). A host starting with "." matches by suffix (first match, top down).
 * With segments = Infinity the whole URL (path and query) is compared (any other URL counts as a new host).
 * Virtual-hosted S3 (<bucket>.s3.amazonaws.com) and CloudFront (<id>.cloudfront.net) already have a host name per owner, so they are not needed here.
 * SECURITY (pack review levels): a missing shared host lets a new owner's URL pass as a known host.
 */
export const SHARED_HOSTS: readonly { host: string, segments: number }[] = [
    { host: "raw.githubusercontent.com", segments: 2 },
    { host: "github.com", segments: 2 },
    { host: "gist.githubusercontent.com", segments: 1 },
    { host: "media.githubusercontent.com", segments: 3 },
    { host: "gitlab.com", segments: 2 },
    { host: "codeberg.org", segments: 2 },
    { host: "bitbucket.org", segments: 2 },
    { host: "huggingface.co", segments: 2 },
    { host: "cdn.jsdelivr.net", segments: 3 },
    { host: "unpkg.com", segments: 1 },
    { host: "s3.amazonaws.com", segments: 1 },
    { host: ".amazonaws.com", segments: 1 },
    { host: "storage.googleapis.com", segments: 1 },
    { host: ".blob.core.windows.net", segments: 1 },
    { host: ".r2.dev", segments: 0 },
    { host: "drive.google.com", segments: 3 },
    { host: "docs.google.com", segments: 3 },
    { host: "dl.dropboxusercontent.com", segments: 3 },
    { host: "www.dropbox.com", segments: 3 },
    { host: "zenodo.org", segments: 2 },
    { host: "figshare.com", segments: 3 },
    // Anyone can make web.archive.org store any URL, so the whole URL is compared (Infinity = the whole path and query)
    { host: "web.archive.org", segments: Infinity },
    { host: "archive.org", segments: 2 },
    { host: "codeload.github.com", segments: 2 },
    { host: "api.github.com", segments: 3 },
    { host: "objects.githubusercontent.com", segments: 2 },
    { host: "release-assets.githubusercontent.com", segments: 2 },
    { host: ".githubusercontent.com", segments: 2 },
    { host: "firebasestorage.googleapis.com", segments: 3 },
    { host: "sourceforge.net", segments: 2 },
    { host: "downloads.sourceforge.net", segments: 2 },
    { host: "ipfs.io", segments: 2 },
    { host: "registry.npmjs.org", segments: 2 },
    { host: "raw.githack.com", segments: 2 },
    { host: "rawcdn.githack.com", segments: 2 },
    { host: "1drv.ms", segments: Infinity },
    { host: "onedrive.live.com", segments: Infinity },
    { host: ".box.com", segments: Infinity },
    { host: "osf.io", segments: 1 },
    { host: "kaggle.com", segments: 3 },
    { host: "www.kaggle.com", segments: 3 },
    { host: "gitee.com", segments: 2 },
    { host: "git.sr.ht", segments: 2 },
    { host: "ghcr.io", segments: 2 },
    { host: "cdn.statically.io", segments: 3 },
    { host: ".googleusercontent.com", segments: Infinity },
]

/** URL (placeholders such as {z} read as 0) or a bare host name -> key for the "already known" comparison (up to the path head for shared hosts). null if unreadable */
export const HostKey = (value: string): string | null => {
    let url: URL
    try { url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value.replace(/\{[^}]*\}/g, "0") : `https://${value}/`) } catch { return null }
    const host = url.host.toLowerCase()
    if (!host) { return null }
    const shared = SHARED_HOSTS.find(s => s.host.startsWith(".") ? host.endsWith(s.host) : host === s.host)
    // A bare host name (the fetch hosts) stays a host even for shared hosts (the path head is checked on the files URL side)
    if (!shared || !/^[a-z][a-z0-9+.-]*:/i.test(value)) { return host }
    // An encoded / \ . (%2f, %5c, %2e) in the path can point to a different owner on some servers, so compare the whole URL
    if (shared.segments === Infinity || /%(2f|5c|2e)/i.test(url.pathname)) { return `${host}${url.pathname}${url.search}` }
    const head = url.pathname.split("/").filter(Boolean).slice(0, shared.segments)
    return [host, ...head].join("/")
}

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex")

// ------------------------------------------------------------------ syntax tree normalization (shared by code, data and functions in items)

const HERE = path.dirname(fileURLToPath(import.meta.url))
let tsCache: typeof TS | null = null
const loadTs = () => (tsCache ??= LoadTypeScript(HERE) as typeof TS | null)

const makeAst = (ts: typeof TS) => {
    const isFunction = (n: TS.Node) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n)
        || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)
        || ts.isClassStaticBlockDeclaration(n)
    const isTypeOnly = (n: TS.Node) => ts.isTypeNode(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeParameterDeclaration(n)
        || (ts.isImportDeclaration(n) && !!n.importClause?.isTypeOnly) || (ts.isExportDeclaration(n) && n.isTypeOnly)
        || (ts.isImportSpecifier(n) && n.isTypeOnly) || (ts.isExportSpecifier(n) && n.isTypeOnly)
    /**
     * Syntax tree -> string. literals: include literal contents (_ if false). stop: nodes (functions, expressions) replaced by a placeholder
     */
    const canon = (node: TS.Node, literals: boolean, stop?: (n: TS.Node) => boolean): string => {
        const parts: string[] = []
        const walk = (n: TS.Node, top: boolean) => {
            if (isTypeOnly(n)) { return }
            if (!top && stop?.(n)) { parts.push("§"); return }
            if (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n)) { walk(n.expression, false); return }
            parts.push(ts.SyntaxKind[n.kind])
            if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) { parts.push(n.text) }
            else if (ts.isLiteralExpression(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) { parts.push(literals ? JSON.stringify(n.text) : "_") }
            if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))) { parts.push(ts.SyntaxKind[n.operator]) }
            parts.push("(")
            ts.forEachChild(n, c => walk(c, false))
            parts.push(")")
        }
        walk(node, true)
        return parts.join(" ")
    }
    return { ts, isFunction, isTypeOnly, canon }
}
let astCache: ReturnType<typeof makeAst> | null = null
const loadAst = () => {
    const ts = loadTs()
    if (!ts) { throw new Error("TypeScript not found (api or webui devDependencies)") }
    return (astCache ??= makeAst(ts))
}

/**
 * Hash of a loaded function value's contents (detects an item's function being swapped for another). Parses toString with the same
 * normalization as code (method shorthand scan(x) { ... } is wrapped in ({ ... })). Unparsable ones ([native code] etc.) hash the
 * whitespace-collapsed string. Values in closures are not visible (data outside functions that a function reads is L3 on the data side)
 */
const functionHash = (fn: Function) => {
    const src = Function.prototype.toString.call(fn)
    const { ts, canon } = loadAst()
    for (const text of [`(${src})`, `({${src}})`]) {
        const sf = ts.createSourceFile("fn.ts", text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
        if ((sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length) { continue }
        return sha256(canon(sf, true)).slice(0, 16)
    }
    return sha256(src.replace(/\s+/g, " ")).slice(0, 16)
}

// ------------------------------------------------------------------ loaded pack -> items

/** To a JSON-friendly form (functions as "[function <hash of contents>]", regular expressions as /.../..., sorted keys) */
const plain = (v: unknown, seen = new Set<unknown>()): unknown => {
    if (typeof v === "function") { return `[function ${functionHash(v)}]` }
    if (v instanceof RegExp) { return `/${v.source}/${v.flags}` }
    if (v === null || typeof v !== "object") { return typeof v === "bigint" ? String(v) : v }
    if (seen.has(v)) { return "[circular]" }
    seen.add(v)
    const out = Array.isArray(v)
        ? v.map(x => plain(x, seen))
        : Object.fromEntries(Object.keys(v).sort().map(k => [k, plain((v as Record<string, unknown>)[k], seen)]))
    seen.delete(v)
    return out
}

/** Name of an array element (id or srid; the index if neither) */
const elementName = (e: unknown, i: number) => {
    const o = e as Record<string, unknown> | null
    if (o && typeof o === "object" && (typeof o.id === "string" || typeof o.id === "number")) { return String(o.id) }
    if (o && typeof o === "object" && typeof o.srid === "number") { return String(o.srid) }
    return `#${i}`
}

/** Splits a pack's values into items: arrays per element, objects per field one level down (srid, words, texts) */
const explode = (out: Record<string, unknown>, prefix: string, value: unknown, depth: number) => {
    if (Array.isArray(value)) {
        value.forEach((e, i) => {
            let key = `${prefix}/${elementName(e, i)}`
            while (key in out) { key += "'" }
            out[key] = plain(e)
        })
    } else if (depth < 1 && value && typeof value === "object" && !(value instanceof RegExp)) {
        for (const k of Object.keys(value).sort()) { explode(out, `${prefix}/${k}`, (value as Record<string, unknown>)[k], depth + 1) }
    } else {
        out[prefix] = plain(value)
    }
}

// ------------------------------------------------------------------ code -> code, data

/**
 * Turns the shared code files into a hash per function (code) and a hash of data per statement (data).
 * These hash the serialized syntax tree, so comments, whitespace and types (annotations, interface, type, import type) have no effect.
 * functionData: statements in data that functions read by name (matched by name only, so it errs on the high side; statements that
 * a read statement names are followed too). import/export statements are code (swapping aliases changes which function is called)
 */
const hashCode = (packDir: string, files: string[]) => {
    const { ts, isFunction, isTypeOnly, canon } = loadAst()
    const code: Record<string, string> = {}
    const data: Record<string, string> = {}
    const put = (map: Record<string, string>, key: string, value: string) => {
        let k = key
        for (let n = 2; k in map; n++) { k = `${key}#${n}` }
        map[k] = sha256(value)
        return k
    }
    // Expressions outside functions that "do something" (data outside functions is checked in the snapshot, but calls, operations etc. are L3)
    const isCodeExpression = (n: TS.Node) => ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)
        || ts.isElementAccessExpression(n) || ts.isConditionalExpression(n) || ts.isAwaitExpression(n) || ts.isDeleteExpression(n)
        || ts.isTypeOfExpression(n) || ts.isVoidExpression(n) || ts.isYieldExpression(n) || ts.isPostfixUnaryExpression(n)
        || ts.isClassDeclaration(n) || ts.isClassExpression(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)
        || ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isIfStatement(n) || ts.isTryStatement(n) || ts.isSwitchStatement(n)
        || ts.isThrowStatement(n) || ts.isTemplateExpression(n)
        || (ts.isPrefixUnaryExpression(n) && !(ts.isNumericLiteral(n.operand) && [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(n.operator)))
        || (ts.isBinaryExpression(n) && n.operatorToken.kind !== ts.SyntaxKind.CommaToken)

    // First pass: syntax trees, and identifiers that appear inside functions
    const sources = files.filter(f => /\.ts$/.test(f) && !/\.d\.ts$/.test(f)).sort().map(file => ({
        relFile: path.relative(packDir, file).split(path.sep).join("/"),
        sf: ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS),
    }))
    const readNames = new Set<string>()
    const identifiers = (n: TS.Node, out: Set<string>) => { if (ts.isIdentifier(n)) { out.add(n.text) } ts.forEachChild(n, c => identifiers(c, out)) }
    const collectFnNames = (n: TS.Node) => { if (isFunction(n)) { identifiers(n, readNames); return } ts.forEachChild(n, collectFnNames) }
    for (const { sf } of sources) { collectFnNames(sf) }
    /** Names a statement declares (variable binding names) */
    const declaredNames = (stmt: TS.Statement) => {
        const out = new Set<string>()
        if (ts.isVariableStatement(stmt)) { for (const d of stmt.declarationList.declarations) { identifiers(d.name, out) } }
        return out
    }
    // Widen the read names: if Y in import { X as Y } is read, so is X; and so is whatever a read statement names (outside functions)
    for (let grew = true; grew;) {
        grew = false
        const add = (name: string) => { if (!readNames.has(name)) { readNames.add(name); grew = true } }
        for (const { sf } of sources) {
            for (const stmt of sf.statements) {
                if (ts.isImportDeclaration(stmt) && stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
                    for (const el of stmt.importClause.namedBindings.elements) { if (el.propertyName && readNames.has(el.name.text)) { add(el.propertyName.getText(sf)) } }
                }
                if ([...declaredNames(stmt)].some(n => readNames.has(n))) {
                    const refs = new Set<string>()
                    const visit = (n: TS.Node) => { if (isFunction(n)) { return } if (ts.isIdentifier(n)) { refs.add(n.text) } ts.forEachChild(n, visit) }
                    visit(stmt)
                    refs.forEach(add)
                }
            }
        }
    }
    const functionData: string[] = []

    for (const { relFile, sf } of sources) {
        /** Name of a node within a statement (variable, property, method, class, element with an id) */
        const nameOf = (n: TS.Node, stmt: TS.Node): string => {
            const names: string[] = []
            for (let p: TS.Node | undefined = n; p && p !== stmt.parent; p = p.parent) {
                const named = (p as { name?: TS.Node }).name
                if ((ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isFunctionDeclaration(p)
                    || ts.isClassDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && named) {
                    names.unshift(named.getText(sf))
                } else if (p.parent && ts.isArrayLiteralExpression(p.parent)) {
                    const id = ts.isObjectLiteralExpression(p)
                        ? p.properties.find(q => ts.isPropertyAssignment(q) && q.name.getText(sf) === "id" && ts.isStringLiteral(q.initializer)) as TS.PropertyAssignment | undefined
                        : undefined
                    names.unshift(id ? `[${(id.initializer as TS.StringLiteral).text}]` : `[${p.parent.elements.indexOf(p as TS.Expression)}]`)
                } else if (p.parent && (ts.isCallExpression(p.parent) || ts.isNewExpression(p.parent)) && p !== p.parent.expression) {
                    names.unshift(`(${p.parent.arguments?.indexOf(p as TS.Expression)})`)
                } else if (ts.isExportAssignment(p)) {
                    names.unshift("export default")
                } else if (ts.isConstructorDeclaration(p)) {
                    names.unshift("constructor")
                }
            }
            return names.join(".") || `(${ts.SyntaxKind[n.kind]})`
        }
        for (const stmt of sf.statements) {
            if (isTypeOnly(stmt)) { continue }
            // import/export statements are code (swapping aliases calls a different function under the same name)
            if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt)) {
                const what = ts.isImportEqualsDeclaration(stmt) ? stmt.name.text : stmt.moduleSpecifier?.getText(sf) ?? "{…}"
                put(code, `${relFile}: ${ts.isExportDeclaration(stmt) ? "export" : "import"} ${what} (import/export)`, canon(stmt, true))
                continue
            }
            const stmtName = ts.isVariableStatement(stmt)
                ? stmt.declarationList.declarations.map(d => d.name.getText(sf)).join(", ")
                : nameOf(stmt, stmt)
            // Per outermost function (everything inside, literals included)
            const visitFns = (n: TS.Node) => {
                if (isFunction(n)) { put(code, `${relFile}: ${nameOf(n, stmt)}`, canon(n, true)); return }
                ts.forEachChild(n, visitFns)
            }
            visitFns(stmt)
            // Skeleton of what runs outside functions: the set of shapes of calls, operations etc. (literals ignored; functions and the contents of
            // argument objects and arrays become placeholders and are checked separately). Calling the same function with other data
            // (adding one scenario with statTable(...)) adds no new shape, so it is not L3
            const forms = new Set<string>()
            const shallow = (n: TS.Node) => isFunction(n) || ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n)
            const visitExprs = (n: TS.Node, inside: boolean) => {
                if (isFunction(n) || isTypeOnly(n)) { return }
                if (ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n)) { ts.forEachChild(n, c => visitExprs(c, false)); return }
                if (!inside && isCodeExpression(n)) { forms.add(canon(n, false, shallow)); ts.forEachChild(n, c => visitExprs(c, true)); return }
                ts.forEachChild(n, c => visitExprs(c, inside))
            }
            visitExprs(stmt, false)
            if (forms.size) { put(code, `${relFile}: ${stmtName} (expressions outside functions)`, [...forms].sort().join("\n")) }
            // The statement's data (literals included; functions as placeholders)
            const key = put(data, `${relFile}: ${stmtName}`, canon(stmt, true, isFunction))
            if ([...declaredNames(stmt)].some(n => readNames.has(n))) { functionData.push(key) }
        }
    }
    return { code, data, functionData }
}

// ------------------------------------------------------------------ files, hosts

/** Files in the pack (except .git and node_modules). Symbolic links are not followed but recorded as "symlink:<target>" */
const hashFiles = (packDir: string) => {
    const files: Record<string, string> = {}
    const walk = (dir: string) => {
        for (const name of readdirSync(dir).sort()) {
            if (name === ".git" || name === "node_modules") { continue }
            const p = path.join(dir, name)
            const st = lstatSync(p)
            const rel = path.relative(packDir, p).split(path.sep).join("/")
            // Include the target, so changing only the target still shows up in the diff
            if (st.isSymbolicLink()) { files[rel] = `symlink:${readlinkSync(p)}` }
            else if (st.isDirectory()) { walk(p) }
            else { files[rel] = sha256(readFileSync(p)) }
        }
    }
    if (existsSync(packDir)) { walk(packDir) }
    return files
}

/** Hosts per fetcher, from items (and the URLs fetched by the styles in data/styles) */
const collectHosts = (items: Record<string, unknown>, styleUrls: readonly string[]): Record<HostUser, string[]> => {
    const sets: Record<HostUser, Set<string>> = { api: new Set(), browser: new Set(), build: new Set(), link: new Set() }
    const add = (who: HostUser, v: string) => { const k = HostKey(v); if (k) { sets[who].add(k) } }
    for (const u of styleUrls) { add("browser", u) }
    const strings = (v: unknown, keyPath: string[], visit: (s: string, keyPath: string[]) => void) => {
        if (typeof v === "string") { visit(v, keyPath) }
        else if (Array.isArray(v)) { v.forEach(x => strings(x, keyPath, visit)) }
        else if (v && typeof v === "object") { for (const [k, x] of Object.entries(v)) { strings(x, [...keyPath, k], visit) } }
    }
    const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s)
    for (const [key, value] of Object.entries(items)) {
        strings(value, [], (s, keyPath) => {
            // Fetching (the api fetches with safe_fetch; hosts is the allowlist itself).
            // Only hosts and the files url; URLs such as a range value's license url are links. If other fields went into api, a host there
            // could later be added to the fetch and look "already known"
            if (key.startsWith("scenarios/") && keyPath[0] === "acquire" && (keyPath[1] === "hosts" || (keyPath[1] === "files" && keyPath[2] === "url"))) {
                add("api", s); return
            }
            // Basemaps (fetched by the user's browser)
            if (key.startsWith("basemaps/") && ["tiles", "url"].includes(keyPath[0]) && isUrl(s)) { add("browser", s); return }
            // Ready-made basemaps (fetched by the api)
            if (key.startsWith("generatedBasemaps/") && keyPath[0] === "prebuilt" && keyPath[1] === "url") { add("api", s); return }
            // Font sources (fetched by the build)
            if (key.startsWith("fontSources/") && isUrl(s)) { add("build", s); return }
            if (isUrl(s)) { add("link", s) }
        })
    }
    return { api: [...sets.api].sort(), browser: [...sets.browser].sort(), build: [...sets.build].sort(), link: [...sets.link].sort() }
}

/**
 * Separator between the file and the rest in code and data keys ("shared/x.ts: Name") and in check_code.ts's list entries
 * ("shared/x.ts:12: read ..."). Pack file paths never contain ": "
 */
const KEY_SEP = ": "
/** File part of a key or list entry (after stripLine) */
const fileOfKey = (k: string) => k.split(KEY_SEP)[0]

/** Removes the line number from list entries ("file:12: text" -> "file: text"), so an entry that only moved lines does not look new */
const stripLine = (s: string) => s.replace(/^(.*?):\d+: /, "$1: ")

export type SnapshotInput = {
    packDir: string
    id: string
    /** The loaded pack (after LoadPacks). null if it could not be loaded (items are empty) */
    pack: object | null
    manifest: unknown
    /** data/fonts.json (after the check). null if absent */
    fontSources: { sources: { fontstack: string }[], license: unknown } | null
    /** https URLs fetched by the styles in data/styles and the templates in data/basemaps (after the check; urls from CheckBasemapStyleFile, CheckGeneratedBasemapStyle) */
    styleUrls: readonly string[]
    /** Code files under shared (absolute paths) */
    codeFiles: string[]
    candidates: string[]
    regexps: string[]
}

export const MakeSnapshot = (input: SnapshotInput): PackSnapshot => {
    const items: Record<string, unknown> = {}
    explode(items, "manifest", input.manifest ?? {}, 0)
    for (const k of Object.keys(input.pack ?? {}).sort()) { explode(items, k, (input.pack as Record<string, unknown>)[k], 0) }
    for (const s of input.fontSources?.sources ?? []) { items[`fontSources/${s.fontstack}`] = plain(s) }
    if (input.fontSources) { items["fontSources/(license)"] = plain(input.fontSources.license) }
    const { code, data, functionData } = hashCode(input.packDir, input.codeFiles)
    return {
        format: SNAPSHOT_FORMAT,
        id: input.id,
        items,
        code,
        data,
        functionData: functionData.sort(),
        files: hashFiles(input.packDir),
        hosts: collectHosts(items, input.styleUrls),
        candidates: input.candidates.map(stripLine).sort(),
        regexps: input.regexps.map(stripLine).sort(),
    }
}

// ------------------------------------------------------------------ diff and levels

/** Field names that raise the level (at any depth) */
const L2_KEYS: Record<string, string> = {
    keySql: "SQL (PG expression)",
    sql: "SQL (DuckDB expression)",
    macros: "SQL (DuckDB macros)",
    transform: "SQL (scenario transform)",
    licenseClass: "License class",
    boundaryPolicy: "Boundary line policy",
    ai: "Description for the AI (ai texts)",
    prebuilt: "Ready-made basemap (fetched by the api and delivered to users)",
}
/** Manifest fields at L4 (they change how packs are loaded and expanded in the build) */
const MANIFEST_L4 = ["apiVersion", "kind", "packs"]
/** Manifest fields at L2 (who merges) */
const MANIFEST_L2 = ["maintainers"]

const HOST_LABEL: Record<HostUser, string> = {
    api: "fetched by the api (acquire, SSRF)",
    browser: "fetched by users' browsers (basemaps)",
    build: "fetched by the build (font sources)",
    link: "links (only shown on screen)",
}

/** Paths of leaf fields that differ between two values. When one side is missing, all leaves of the other */
const leafDiffs = (a: unknown, b: unknown, at: string[] = []): string[][] => {
    if (JSON.stringify(a) === JSON.stringify(b)) { return [] }
    const isObj = (v: unknown) => v !== null && typeof v === "object"
    if ((isObj(a) || a === undefined) && (isObj(b) || b === undefined) && (isObj(a) || isObj(b))) {
        const ao = (a ?? {}) as Record<string, unknown>
        const bo = (b ?? {}) as Record<string, unknown>
        const keys = [...new Set([...Object.keys(ao), ...Object.keys(bo)])]
        const out = keys.flatMap(k => leafDiffs(ao[k], bo[k], [...at, k]))
        return out.length ? out : [at]
    }
    return [at]
}

/** License classes whose terms a person must read (same as the license class list in check.ts) */
const ATTENTION_LICENSES = ["share_alike", "noncommercial", "partial", "usage_dependent"]

const valueAt = (v: unknown, p: string[]) => p.reduce<unknown>((x, k) => (x as Record<string, unknown> | undefined)?.[k], v)

const shortValue = (v: unknown) => {
    const s = typeof v === "string" ? v : JSON.stringify(v)
    return s === undefined ? "(none)" : s.replace(/\s+/g, " ").slice(0, 300)
}

/** Level of a file that items, code and data do not explain */
const fileLevel = (rel: string, hash: string | undefined): { level: RiskLevel, kind: string } => {
    if (hash?.startsWith("symlink")) { return { level: 4, kind: "Symbolic link" } }
    if (/^\.github\//.test(rel) || /(^|\/)(package(-lock)?\.json|Dockerfile|Makefile|[^/]*\.sh)$/.test(rel)) { return { level: 4, kind: "Runs in the build or CI" } }
    // Tool settings (registries, import targets, things editors run on open, attributes git archive reads), and scripts and executables in other languages
    if (/(^|\/)(\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.cjs|\.nvmrc|\.node-version|\.tool-versions|\.gitmodules|\.gitattributes|\.env(\..*)?|\.babelrc(\.json)?|\.swcrc|\.pre-commit-config\.ya?ml|(ts|js)config(\.[^/]*)?\.json|bunfig\.toml|deno\.jsonc?|pyproject\.toml|requirements[^/]*\.txt|Gemfile|Rakefile|Cargo\.toml|go\.mod|[Jj]ustfile|Taskfile[^/]*|Containerfile|Dockerfile\.[^/]*|[^/]*\.dockerfile|(docker-)?compose[^/]*\.ya?ml)$/.test(rel)
        || /(^|\/)\.(vscode|devcontainer|husky|idea)\//.test(rel)
        || /\.(py|rb|pl|php|lua|ps1|psm1|bat|cmd|bash|zsh|fish|exe|dll|so|dylib|wasm|jar|bin)$/i.test(rel)) {
        return { level: 4, kind: "Tool settings and scripts (take effect in the build, CI or editors)" }
    }
    if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/.test(rel) && !rel.startsWith("shared/") && !rel.startsWith("test/")) { return { level: 4, kind: "Code outside shared (runs only in the api)" } }
    if (rel.startsWith("shared/")) { return { level: 3, kind: "File in shared" } }
    // Guides are shown as is in the UI and on the public site (with the same id, one could replace an official guide).
    // On case-insensitive file systems (macOS), Guides/ is read as guides/ too
    if (/^guides\//i.test(rel)) { return { level: 2, kind: "Guide (shown in the UI and on the public site)" } }
    // Only documents (.md) are L0. Other files in docs/ and test/ (html, svg, scripts) are L1 like data
    if (/\.md$/i.test(rel)) { return { level: 0, kind: "Document" } }
    return { level: 1, kind: "Data file" }
}

export type SnapshotDiff = { level: RiskLevel, changes: SnapshotChange[] }

/** Diff and level from base to current. base null means a new pack (everything counts as added) */
export const DiffSnapshots = (base: PackSnapshot | null, current: PackSnapshot): SnapshotDiff => {
    const b: Omit<PackSnapshot, "format" | "id"> = base ?? { items: {}, code: {}, data: {}, functionData: [], files: {}, hosts: { api: [], browser: [], build: [], link: [] }, candidates: [], regexps: [] }
    const changes: SnapshotChange[] = []
    const push = (level: RiskLevel, kind: string, item: string, detail: string) => { changes.push({ level, kind, item, detail }) }

    // Content items
    for (const key of [...new Set([...Object.keys(b.items), ...Object.keys(current.items)])].sort()) {
        const was = b.items[key]
        const now = current.items[key]
        const paths = leafDiffs(was, now)
        if (!paths.length) { continue }
        const verb = was === undefined ? "added" : now === undefined ? "removed" : "changed"
        let level: RiskLevel = 1
        const reasons = new Set<string>()
        for (const p of paths) {
            const full = key.split("/").concat(p)
            if (full[0] === "manifest" && MANIFEST_L4.includes(full[1])) { level = 4; reasons.add(`manifest ${full[1]}`) }
            else if (full[0] === "manifest" && MANIFEST_L2.includes(full[1])) { level = Math.max(level, 2) as RiskLevel; reasons.add("Maintainers") }
            if (now === undefined) { continue }
            // Function values (added, swapped, changed, removed)
            const isFn = (x: unknown) => typeof x === "string" && x.startsWith("[function")
            if (isFn(valueAt(was, p)) || isFn(valueAt(now, p))) { level = Math.max(level, 3) as RiskLevel; reasons.add("Function (added, swapped or changed)") }
            for (const k of p.length ? p : key.split("/").slice(1)) {
                if (!(k in L2_KEYS)) { continue }
                // A license class counts only when changed, or when an added one is an attention class (same list as check.ts); adding an open scenario is L1
                if (k === "licenseClass" && valueAt(was, p) === undefined && !ATTENTION_LICENSES.includes(String(valueAt(now, p)))) { continue }
                level = Math.max(level, 2) as RiskLevel
                reasons.add(L2_KEYS[k])
            }
        }
        // Font sources (added, replaced). The build machine's FreeType reads them, and the resulting pbf goes to users as is.
        // License changes (fontSources/(license)) are reviewed by a person too, like license classes
        if (key.startsWith("fontSources/") && now !== undefined) {
            level = Math.max(level, 2) as RiskLevel
            reasons.add(key === "fontSources/(license)" ? "Font license" : "Font source (read by the build and delivered to users)")
        }
        const fields = paths.map(p => p.join(".") || "(whole)")
        const sqlText = [...reasons].some(r => r.startsWith("SQL")) && now !== undefined
            ? paths.filter(p => p.some(k => k in L2_KEYS && k !== "licenseClass")).map(p => `${p.join(".")}=${shortValue(valueAt(now, p))}`)
            : []
        push(level, reasons.size ? [...reasons].join(", ") : "Data", key,
            `${verb} (${fields.slice(0, 8).join(", ")}${fields.length > 8 ? ` and ${fields.length - 8} more` : ""})${sqlText.length ? `: ${sqlText.join(" / ")}` : ""}`)
    }

    // Hosts (per fetcher, those not in the base)
    for (const who of Object.keys(HOST_LABEL) as HostUser[]) {
        const known = new Set(b.hosts[who])
        for (const h of current.hosts[who]) {
            if (!known.has(h)) { push(2, `New host: ${HOST_LABEL[who]}`, h, base ? "not in this category in the base version" : "new pack") }
        }
    }

    // Code (per function, and expressions outside functions). Not counted if the base has the same contents in the same file
    // (functions in array elements are named by index, so adding an element shifts later names; same contents add no behavior)
    const hashesByFile = (code: Record<string, string>) => {
        const m = new Map<string, Set<string>>()
        for (const [k, h] of Object.entries(code)) { const f = fileOfKey(k); m.set(f, (m.get(f) ?? new Set()).add(h)) }
        return m
    }
    const baseHashes = hashesByFile(b.code)
    const currentHashes = hashesByFile(current.code)
    for (const key of [...new Set([...Object.keys(b.code), ...Object.keys(current.code)])].sort()) {
        if (b.code[key] === current.code[key]) { continue }
        const file = fileOfKey(key)
        if (current.code[key] === undefined) {
            if (!currentHashes.get(file)?.has(b.code[key])) { push(1, "Code", key, "removed") }
            continue
        }
        if (baseHashes.get(file)?.has(current.code[key])) { continue }
        push(3, key.endsWith(" (import/export)") ? "Code (import/export)" : "Code (changed function)", key, b.code[key] === undefined ? "added" : "changed")
    }
    // Data of statements outside functions. Statements that functions read by name are L3 (changing them changes what the functions do)
    const readByFunctions = new Set([...b.functionData, ...current.functionData])
    for (const key of [...new Set([...Object.keys(b.data), ...Object.keys(current.data)])].sort()) {
        if (b.data[key] === current.data[key]) { continue }
        const read = readByFunctions.has(key)
        push(read ? 3 : 1, read ? "Data read by functions (statements outside functions)" : "Data in code (statements outside functions)", key,
            b.data[key] === undefined ? "added" : current.data[key] === undefined ? "removed" : "changed")
    }
    // Possible escape hatches and ReDoS (those not in the base)
    const fresh = (was: string[], now: string[]) => {
        const left = [...was]
        return now.filter(x => { const i = left.indexOf(x); if (i >= 0) { left.splice(i, 1); return false } return true })
    }
    for (const c of fresh(b.candidates, current.candidates)) { push(3, "New possible escape route", fileOfKey(c), c) }
    for (const r of fresh(b.regexps, current.regexps)) { push(3, "New ReDoS risk", fileOfKey(r), r) }

    // Files (those not explained above; shared code with only comment changes is L0)
    const sharedCode = (rel: string) => rel.startsWith("shared/") && /\.ts$/.test(rel)
    for (const rel of [...new Set([...Object.keys(b.files), ...Object.keys(current.files)])].sort()) {
        const was = b.files[rel]
        const now = current.files[rel]
        if (was === now) { continue }
        const verb = was === undefined ? "added" : now === undefined ? "removed" : "changed"
        if (rel === "kazamap-plugin.json" || rel === "data/fonts.json") { continue }
        if (sharedCode(rel)) {
            const explained = changes.some(c => c.item.startsWith(`${rel}${KEY_SEP}`))
            if (!explained) { push(0, "Comments, whitespace or types only", rel, verb) }
            continue
        }
        const { level, kind } = fileLevel(rel, now ?? was)
        push(now === undefined && level < 4 ? Math.min(level, 1) as RiskLevel : level, kind, rel, verb)
    }

    changes.sort((x, y) => y.level - x.level || x.kind.localeCompare(y.kind) || x.item.localeCompare(y.item))
    return { level: changes.reduce<RiskLevel>((m, c) => Math.max(m, c.level) as RiskLevel, 0), changes }
}
