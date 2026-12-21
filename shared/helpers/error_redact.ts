// SECURITY (redaction): redaction and fingerprints of error reports.
// The web UI (preparing what the user is shown) and the API (the final pass) use the same code, and **the API is authoritative**
// (browser-side processing is not trusted). Shared by the API and the web UI, so it must not depend on Node APIs.
//
// - Rebuilt into the allow-listed shape (ErrorReportPayload): only the defined fields, only values of the defined form.
//   Values of another form are dropped, not redacted and kept.
// - Message redaction: quoted parts, URLs (connection strings included), emails, paths, UIDs, UUIDs, IPs, host names, file names,
//   JWTs, key-like strings, long numbers and runs of non-ASCII characters (names, addresses) become marks such as <s> and <url>.
//   Idempotent: applying it again gives the same result.
// - Stack: only frames of kazamap's code (browser extensions, other origins, node_modules, Node internals and eval are dropped).
//   Message lines in the stack are not read.
// - Over 32 KiB, the stack is cut from the bottom.
// - Fingerprint: source, kind, code and the top 5 frames (function and file names; no line numbers or bundle hashes).
// - Recognizes database errors caused by the user's SQL or data (SQLSTATE classes 22, 23, 42 and so on); those are not recorded.
// - Import failures (source is import): the import block is rebuilt from an allow list. origin.url keeps only host and path
//   (internal addresses are dropped). raw_message is included only when the user chooses, and is not redacted
//   (cut to 1000 characters, control characters dropped). The fingerprint is the reason, format, input kind and scenario id.
// When changing: never let a field or value reach the report without going through this allow list.

import {
    ERROR_REPORT_BOUNDARIES, ERROR_REPORT_COMMENT_MAX, ERROR_REPORT_IMPORT_INPUTS, ERROR_REPORT_IMPORT_KINDS, ERROR_REPORT_MAX_BYTES, ERROR_REPORT_ORIGIN_PATH_MAX,
    ERROR_REPORT_RAW_MESSAGE_MAX, ERROR_REPORT_SCHEMA, ERROR_REPORT_SOURCES,
    type ErrorFrame, type ErrorReportBoundary, type ErrorReportEnv, type ErrorReportImport, type ErrorReportImportInput, type ErrorReportImportKind,
    type ErrorReportImportOrigin, type ErrorReportPayload, type ErrorReportSource,
} from "../types/error_report"
import { ErrorCodeOf } from "./guide_refs"

/**
 * Redaction mark, written <name> in these comments (the real brackets are U+2039 and U+203A).
 * The non-ASCII rule (<t>) excludes these bracket characters so it does not swallow marks.
 */
const MARK = (name: string) => `‹${name}›`

/** Maximum message length (characters, after redaction) */
const MESSAGE_MAX = 1000
/** Maximum frames in one stack (cut by count before cutting by size) */
const FRAMES_MAX = 50
/** Number of frames in the fingerprint */
const FINGERPRINT_FRAMES = 5

const IDENT_MAX = 100
const FILE_MAX = 200

// ------------------------------------------------------------------ Text redaction

/** Replacement rules. The order matters: URLs and JWTs before quotes, non-ASCII last */
const REDACT_RULES: [RegExp, string | ((...m: string[]) => string)][] = [
    // JWT (base64url whose header starts with {")
    [/\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g, MARK("jwt")],
    // URLs and connection strings (postgres://user:pass@host/db, s3://, file:// too; a signed URL with its query)
    [/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'`<>()\]]*/gi, MARK("url")],
    // Email addresses
    [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, MARK("email")],
    // Bearer tokens
    [/\b(Bearer|Basic)\s+[\w.~+/=-]+/g, (_m, k: string) => `${k} ${MARK("s")}`],
    // libpq key=value, and values of secret-like names (password=xxx, token: xxx)
    [/\b(password|passwd|pwd|user|host|hostaddr|dbname|port|sslkey|sslcert|token|secret|api[_-]?key|access[_-]?key|authorization|cookie)(\s*[=:]\s*)(?!‹)[^\s,;&]+/gi,
        (_m, k: string, sep: string) => `${k}${sep}${MARK("s")}`],
    // Windows paths (C:\Users\..., \\server\share)
    [/(?:\b[A-Za-z]:\\|\\\\)[^\s"'`<>|]*/g, MARK("path")],
    // Absolute paths (/Users/..., /home/..., /var/...; two levels or more) and ~/...
    [/(^|[\s(=:'"`,[])(?:~|\/[^\s/"'`<>()]+)(?:\/[^\s/"'`<>()]+)+\/?/g, (_m, pre: string) => `${pre}${MARK("path")}`],
    // Values in PG's DETAIL (Key (name)=(value) already exists, Failing row contains (...))
    [/\(([^()]*)\)=\(([^()]*)\)/g, `(${MARK("s")})=(${MARK("s")})`],
    [/(Failing row contains|row contains)\s*\(.*\)/gi, (_m, k: string) => `${k} (${MARK("s")})`],
    // Quoted parts (matched pairs), including Japanese corner brackets and curly quotes
    [/"[^"\n]*"/g, MARK("s")],
    [/`[^`\n]*`/g, MARK("s")],
    [/(^|[^\w])'[^'\n]*'/g, (_m, pre: string) => `${pre}${MARK("s")}`],
    [/[「『“‘][^」』”’\n]*[」』”’]/g, MARK("s")],
    // kazamap UIDs and UUIDs
    [/\b[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}\b/g, MARK("uid")],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, MARK("uuid")],
    // IP addresses (v4, v6)
    [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, MARK("ip")],
    // v6 with :: shortening too (fe80::1, ::1): two or more colons with hex digits (times like 12:30:45 are redacted as well)
    [/(?<![\w:])(?=[0-9a-f:]*[0-9a-f])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi, MARK("ip")],
    // Targets of name resolution and connection errors (getaddrinfo ENOTFOUND dbserver01)
    [/\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)\s+(?!‹)\S+/g, (_m, k: string) => `${k} ${MARK("host")}`],
    // File names, by extension (files the user imported or exported)
    [/[^\s"'`<>()/\\:]+\.(?:csv|tsv|txt|xlsx?|xlsm|ods|json|geojson|geojsonl?|ndjson|gpkg|shp|shx|dbf|prj|cpg|zip|7z|gz|kml|kmz|gml|gpx|dxf|tab|mif|gdb|sqlite|db|tiff?|png|jpe?g|pdf|xml|sql|parquet|fgb|pmtiles|mbtiles|docx?|pptx?)\b/gi, MARK("file")],
    // Host names (two or more dots, ending in 2+ letters, e.g. db.example.lg.jp)
    [/\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?){1,}\.[a-z]{2,}\b/gi, MARK("host")],
    // Key-like strings (20+ characters mixing letters and digits, AWS access keys)
    [/\bAKIA[0-9A-Z]{16}\b/g, MARK("key")],
    [/[A-Za-z0-9+/_-]{20,}={0,2}/g, (m: string) => /[A-Za-z]/.test(m) && /\d/.test(m) ? MARK("key") : m],
    // Long numbers (5+ digits, possibly separated by - . ,): phone numbers, postal codes, ids, coordinates
    [/\d(?:[-.,]?\d){4,}/g, MARK("n")],
    // Runs of non-ASCII characters (personal names, addresses, localized browser messages). The mark brackets are excluded
    [/[^\x20-\x7e‹›\t\n]+/g, MARK("t")],
]

/** An unclosed quote (a truncated message) redacts everything after it */
const OPEN_QUOTE = /["`「『“][^]*$/

/**
 * Redacts a text. Idempotent (applied once in the web UI and once more, last, in the API).
 */
export const RedactErrorText = (text: string): string => {
    let s = text.replace(/\r\n?/g, "\n")
    for (const [re, to] of REDACT_RULES) {
        s = s.replace(re, to as string)
    }
    s = s.replace(OPEN_QUOTE, MARK("s"))
    // Repeated identical marks collapse into one (<t> <t> -> <t>), so the number of redacted parts is not revealed
    s = s.replace(/(‹\w+›)(?:\s*\1)+/g, "$1")
    s = s.replace(/[ \t]+/g, " ").trim()
    // The truncation mark is ASCII too (a non-ASCII ellipsis would become <t> on the next pass and break idempotency)
    return s.length > MESSAGE_MAX ? `${s.slice(0, MESSAGE_MAX - 3)}...` : s
}

// ------------------------------------------------------------------ Stack

/** Turns a frame's file into a name inside kazamap (undefined, i.e. dropped, if it is not kazamap's code) */
export type FrameFileOf = (file: string) => string | undefined

/** node_modules, Vite's copies of dependencies, eval and the like are not kazamap's code */
const FOREIGN_FILE = /(?:^|\/)(?:node_modules|@vite|@fs|@id|\.vite)\/|^node:|^internal\/|<anonymous>|\beval\b|\[native code\]/

/** Extensions (bundles and sources) */
const CODE_FILE = /\.(?:m?js|cjs|tsx?|jsx|mts|cts)$/

/** Form of a relative name (letters, digits, _ . @ / -; no ..) */
const RELATIVE_FILE = /^[A-Za-z0-9_@][\w.@/-]*$/

/** Checks a relative name (also applied by the API to names received from the web UI) */
const relativeFile = (file: string): string | undefined => {
    const f = file.replace(/[?#].*$/, "")
    if (f.length > FILE_MAX || !RELATIVE_FILE.test(f) || f.split("/").includes("..") || FOREIGN_FILE.test(f) || !CODE_FILE.test(f)) { return undefined }
    return f
}

/**
 * Web UI frames: only JS under the page's own origin (assets/index-3f2a.js, or src/... in development).
 * Browser extensions (chrome-extension://), other origins and Vite's copies of dependencies are dropped.
 */
export const WebuiFrameFileOf = (origin: string): FrameFileOf => {
    const prefix = `${origin.replace(/\/+$/, "")}/`
    return file => file.startsWith(prefix) ? relativeFile(file.slice(prefix.length)) : undefined
}

/**
 * Server frames (API, worker, tile-server): only files under roots (the app directories, such as /app or the repository root),
 * as dist/app.js (the single esbuild file), src/... or shared/.... Node internals and node_modules are dropped.
 */
export const ServerFrameFileOf = (roots: string[]): FrameFileOf => {
    const prefixes = roots.map(r => `${r.replace(/\/+$/, "")}/`)
    return raw => {
        const file = raw.replace(/^file:\/\//, "")
        const prefix = prefixes.find(p => file.startsWith(p))
        return prefix ? relativeFile(file.slice(prefix.length)) : undefined
    }
}

/** Function name (identifiers and . < > only; async and new are removed; any other form gives no name) */
const frameFn = (fn: string | undefined): string | undefined => {
    const f = fn?.replace(/^(?:async|new)\s+/, "").replace(/\s*\[as [\w$]+\]$/, "").trim()
    if (!f || f.length > IDENT_MAX || !/^[\w$.<>/]+$/.test(f) || /^(?:<anonymous>|Object\.<anonymous>|global code|eval)$/.test(f)) { return undefined }
    return f
}

const position = (n: string | number | undefined): number | undefined => {
    const v = typeof n === "string" ? Number(n) : n
    return typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e9 ? v : undefined
}

/** Parses one frame line (V8: at fn (file:1:2), at file:1:2; Firefox and Safari: fn@file:1:2). undefined if it is not a frame */
const parseFrameLine = (line: string): { fn?: string, file: string, line?: string, col?: string } | undefined => {
    const v8 = /^\s*at\s+(.*)$/.exec(line)
    if (v8) {
        const body = v8[1]
        const call = /^(.*?)\s+\((.*)\)$/.exec(body)
        const [fn, loc] = call ? [call[1], call[2]] : [undefined, body]
        // Frames inside eval (at eval (eval at f (url:1:2), <anonymous>:1:1)) are dropped
        if (/^eval at /.test(loc) || /,\s*<anonymous>/.test(loc)) { return undefined }
        const m = /^(.*?):(\d+):(\d+)$/.exec(loc)
        return m ? { fn, file: m[1], line: m[2], col: m[3] } : undefined
    }
    const gecko = /^\s*(.*?)@(.*?):(\d+):(\d+)\s*$/.exec(line)
    if (gecko) { return { fn: gecko[1], file: gecko[2], line: gecko[3], col: gecko[4] } }
    return undefined
}

/**
 * Stack string -> frames of kazamap's code (the top FRAMES_MAX). Lines that are not frames (such as the message at the top) are not read.
 */
export const ParseErrorStack = (stack: string | undefined, fileOf: FrameFileOf): ErrorFrame[] => {
    if (typeof stack !== "string") { return [] }
    const frames: ErrorFrame[] = []
    for (const line of stack.split("\n")) {
        const p = parseFrameLine(line)
        const file = p && fileOf(p.file)
        if (!p || !file) { continue }
        frames.push(compactFrame({ fn: frameFn(p.fn), file, line: position(p.line), col: position(p.col) }))
        if (frames.length >= FRAMES_MAX) { break }
    }
    return frames
}

const compactFrame = (f: ErrorFrame): ErrorFrame =>
    Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) as unknown as ErrorFrame

/** Rebuilds a received frame array (JSON from the web UI). Frames of another form are dropped */
const sanitizeFrames = (raw: unknown): ErrorFrame[] => {
    if (!Array.isArray(raw)) { return [] }
    return raw.slice(0, FRAMES_MAX).flatMap(f => {
        if (!f || typeof f !== "object") { return [] }
        const { fn, file, line, col } = f as Record<string, unknown>
        const name = typeof file === "string" ? relativeFile(file) : undefined
        if (!name) { return [] }
        return [compactFrame({
            fn: typeof fn === "string" ? frameFn(fn) : undefined,
            file: name,
            line: typeof line === "number" ? position(line) : undefined,
            col: typeof col === "number" ? position(col) : undefined,
        })]
    })
}

// ------------------------------------------------------------------ Form of each field

const KIND_RE = /^[A-Z][A-Za-z0-9_]{0,63}$/
/** Upper case (ENOENT, codes of the upgrade CLI) or a lower-case reason (role_required) */
const CODE_RE = /^(?:[A-Z][A-Z0-9_]{1,63}|[a-z][a-z0-9_]{1,63})$/
/** Route pattern of the screen (/table/:uid). Anything with a real uid or a query is dropped */
const ROUTE_RE = /^(?:\/(?:[a-z][a-z0-9_-]{0,40}|:[a-z][a-z_]{0,30}|\*))+\/?$|^\/$/
const BUILD_RE = /^[0-9A-Za-z][\w.+-]{0,63}$/
const CHANNEL_RE = /^[a-z][a-z0-9_-]{0,20}$/
const ENV_NAME_RE = /^[A-Za-z][A-Za-z ]{0,30}(?: \d{1,4}(?:\.\d{1,4})?)?$/
const ENV_VERSION_RE = /^\d{1,3}(?:\.\d{1,3})?$/
const ENV_WORD_RE = /^[a-z][a-z0-9_-]{0,20}$/
const PACK_RE = /^[a-z][a-z0-9_]{0,40}@\d{1,4}(?:\.\d{1,4}){0,3}$/

const pick = (v: unknown, re: RegExp): string | undefined => typeof v === "string" && re.test(v) ? v : undefined

const sanitizeEnv = (raw: unknown): ErrorReportEnv | undefined => {
    if (!raw || typeof raw !== "object") { return undefined }
    const e = raw as Record<string, unknown>
    const packs = Array.isArray(e.packs) ? e.packs.slice(0, 20).filter((p): p is string => typeof p === "string" && PACK_RE.test(p)) : []
    const env: ErrorReportEnv = {
        browser: pick(e.browser, ENV_NAME_RE),
        os: pick(e.os, ENV_NAME_RE),
        pg: pick(e.pg, ENV_VERSION_RE),
        postgis: pick(e.postgis, ENV_VERSION_RE),
        auth: pick(e.auth, ENV_WORD_RE),
        mode: pick(e.mode, ENV_WORD_RE),
        packs: packs.length ? packs : undefined,
        custom_packs: typeof e.custom_packs === "number" && Number.isInteger(e.custom_packs) && e.custom_packs > 0 && e.custom_packs < 1000 ? e.custom_packs : undefined,
    }
    const out = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as ErrorReportEnv
    return Object.keys(out).length ? out : undefined
}

/**
 * The user's comment: free text that redaction cannot handle, so only control characters are dropped and the length is cut.
 * It is included in the preview shown before sending.
 */
const sanitizeComment = (v: unknown): string | undefined => {
    if (typeof v !== "string") { return undefined }
    // eslint-disable-next-line no-control-regex
    const s = v.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim()
    return s ? [...s].slice(0, ERROR_REPORT_COMMENT_MAX).join("") : undefined
}

// ------------------------------------------------------------------ Import failures (source is import)

const IMPORT_REASON_RE = /^[a-z][a-z0-9_]{1,40}$/
/** Format (core csv and shapefile, or a pack's reader such as jp.fgd; the API turns custom packs into "custom") */
const IMPORT_FORMAT_RE = /^[a-z][a-z0-9_]{0,40}(?:\.[a-z][a-z0-9_]{0,40})?$/
const IMPORT_WORD_RE = /^[a-z][a-z0-9_]{0,30}$/
/** Scenario id (with the pack namespace, e.g. jp.fgd_admin) and version */
const IMPORT_SCENARIO_ID_RE = /^[a-z][a-z0-9_]{0,40}(?:\.[a-z][a-z0-9_]{0,40}){1,3}$/
const IMPORT_SCENARIO_VERSION_RE = /^[0-9A-Za-z][\w.+-]{0,31}$/
const IMPORT_SQLSTATE_RE = /^[0-9A-Z]{5}$/
const IMPORT_COLUMNS_MAX = 10000
const IMPORT_COLUMN_TYPES_MAX = 500

/**
 * Host names that look internal (they would reveal the organization): names without a dot (a single word like intranet), localhost,
 * .local, .internal, .lan, .home, .corp, .intranet, reserved domains (.test, .example, .invalid, .arpa) and .localhost.
 */
const PRIVATE_HOST_RE = /^(?:[^.]+|localhost|.*\.(?:localhost|local|internal|lan|home|corp|intranet|private|test|example|invalid|arpa))$/i
/** IP addresses (v4: four numbers; v6: in [ ]). All addresses are dropped, without telling private or loopback apart */
const IP_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[.*\])$/
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/
/**
 * Key-like strings in a path (some distributions put signatures or tokens in the path): 32+ hex characters, or 20+ characters
 * mixing upper case, lower case and digits. Narrower than the message rule (20+ letters and digits) so that dataset slugs
 * (national-land-numerical-information-2024) are not redacted.
 */
const PATH_KEY_RE = /[0-9a-f]{32,}|[A-Za-z0-9+_-]{20,}={0,2}/gi
const isPathKey = (m: string) => /^[0-9a-f]{32,}$/i.test(m) || (/[A-Z]/.test(m) && /[a-z]/.test(m) && /\d/.test(m))
/** A path is a URL pathname (percent-encoded, so printable ASCII) plus redaction marks only */
const PATH_RE = /^\/(?:[\x21-\x7e]|‹key›)*$/

/** Checks host and path (the same for values read from a URL and for a received { host, path }; idempotent) */
const originHostPath = (host: string, path: string): { host: string, path: string } | undefined => {
    const h = host.toLowerCase()
    if (!h || h.length > 253 || IP_HOST_RE.test(h) || PRIVATE_HOST_RE.test(h) || !HOST_RE.test(h)) { return undefined }
    if (path.length > 4096 || /[?#]/.test(path) || !PATH_RE.test(path)) { return undefined }
    const p = path.replace(PATH_KEY_RE, m => isPathKey(m) ? MARK("key") : m)
    return { host: h, path: p.length > ERROR_REPORT_ORIGIN_PATH_MAX ? `${p.slice(0, ERROR_REPORT_ORIGIN_PATH_MAX - 3)}...` : p }
}

/**
 * URL of an import's origin. Call it only when the user chose to include the origin URL.
 * https:// or http:// only. Query and fragment are dropped, leaving host and path. undefined (not sent) with credentials or a port,
 * an IP address, or an internal-looking host name. The path is cut at ERROR_REPORT_ORIGIN_PATH_MAX and key-like segments are redacted.
 */
export const SanitizeImportOriginUrl = (raw: unknown): { host: string, path: string } | undefined => {
    if (typeof raw !== "string" || raw.length > 4096) { return undefined }
    let url: URL
    try { url = new URL(raw) } catch { return undefined }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) { return undefined }
    return originHostPath(url.hostname, url.pathname)
}

/**
 * Unredacted message: no redaction. Control characters (other than newline and tab) are dropped and the length is cut.
 * It is included in the preview shown before sending.
 */
const sanitizeRawMessage = (v: unknown): string | undefined => {
    if (typeof v !== "string") { return undefined }
    // eslint-disable-next-line no-control-regex
    const s = v.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim()
    if (!s) { return undefined }
    const chars = [...s]
    return chars.length > ERROR_REPORT_RAW_MESSAGE_MAX ? `${chars.slice(0, ERROR_REPORT_RAW_MESSAGE_MAX - 3).join("")}...` : s
}

const sanitizeImportOrigin = (raw: unknown): ErrorReportImportOrigin | undefined => {
    if (!raw || typeof raw !== "object") { return undefined }
    const o = raw as Record<string, unknown>
    const origin: ErrorReportImportOrigin = {}
    if (o.scenario && typeof o.scenario === "object") {
        const p = o.scenario as Record<string, unknown>
        const id = pick(p.id, IMPORT_SCENARIO_ID_RE)
        const version = pick(p.version, IMPORT_SCENARIO_VERSION_RE)
        if (p.custom === true) { origin.scenario = { custom: true } }
        else if (id && version) { origin.scenario = { id, version } }
    }
    if (o.url && typeof o.url === "object") {
        // A received { host, path } goes through the same check (idempotent)
        const u = o.url as Record<string, unknown>
        const url = typeof u.host === "string" && typeof u.path === "string" ? originHostPath(u.host, u.path) : undefined
        if (url) { origin.url = url }
    }
    return Object.keys(origin).length ? origin : undefined
}

const smallInt = (v: unknown, max: number): number | undefined =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined

/** Rebuilds the import block into the allow-listed shape. undefined if reason, kind or input kind is unreadable (an import report then has the wrong form and is dropped) */
const sanitizeImport = (raw: unknown): ErrorReportImport | undefined => {
    if (!raw || typeof raw !== "object") { return undefined }
    const r = raw as Record<string, unknown>
    const reason = pick(r.reason, IMPORT_REASON_RE)
    const kind = typeof r.kind === "string" && (ERROR_REPORT_IMPORT_KINDS as readonly string[]).includes(r.kind) ? r.kind as ErrorReportImportKind : undefined
    const input = typeof r.input === "string" && (ERROR_REPORT_IMPORT_INPUTS as readonly string[]).includes(r.input) ? r.input as ErrorReportImportInput : undefined
    if (!reason || !kind || !input) { return undefined }
    const columnTypes = Array.isArray(r.column_types)
        ? r.column_types.slice(0, IMPORT_COLUMN_TYPES_MAX).filter((t): t is string => typeof t === "string" && IMPORT_WORD_RE.test(t))
        : []
    const origin = sanitizeImportOrigin(r.origin)
    const rawMessage = sanitizeRawMessage(r.raw_message)
    const flag = (v: unknown) => v === true ? true : undefined
    const out: ErrorReportImport = {
        reason,
        kind,
        format: pick(r.format, IMPORT_FORMAT_RE),
        input,
        table_mode: pick(r.table_mode, IMPORT_WORD_RE),
        if_exists: pick(r.if_exists, IMPORT_WORD_RE),
        columns: smallInt(r.columns, IMPORT_COLUMNS_MAX),
        column_types: columnTypes.length ? columnTypes : undefined,
        geometry: pick(r.geometry, IMPORT_WORD_RE),
        srid: typeof r.srid === "number" && Number.isInteger(r.srid) && r.srid >= 1 && r.srid <= 999999 ? r.srid : undefined,
        transform: flag(r.transform),
        dissolve: flag(r.dissolve),
        split: flag(r.split),
        lookups: smallInt(r.lookups, 1000) || undefined,
        inputs: smallInt(r.inputs, 100000) || undefined,
        sqlstate: pick(r.sqlstate, IMPORT_SQLSTATE_RE),
        origin,
        raw_message: rawMessage,
    }
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as unknown as ErrorReportImport
}

/** UTF-8 byte size of the payload */
const byteSize = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v)).length

/** Fits into 32 KiB: cuts the bottom frame of the longer stack, one at a time. If still too large, drops the unredacted message, the message and the comment */
const fitSize = (p: ErrorReportPayload): ErrorReportPayload => {
    const out: ErrorReportPayload = { ...p, stack: [...p.stack], ...(p.server_stack ? { server_stack: [...p.server_stack] } : {}), ...(p.import ? { import: { ...p.import } } : {}) }
    while (byteSize(out) > ERROR_REPORT_MAX_BYTES) {
        const server = out.server_stack ?? []
        if (server.length > out.stack.length) { server.pop() }
        else if (out.stack.length) { out.stack.pop() }
        else if (out.import?.raw_message) { delete out.import.raw_message }
        else if (out.message) { delete out.message }
        else if (out.comment) { delete out.comment }
        else { break }
    }
    if (out.server_stack && !out.server_stack.length) { delete out.server_stack }
    return out
}

// ------------------------------------------------------------------ Rebuilding

/**
 * SECURITY (redaction): rebuilds a received payload (JSON from the web UI, or one made inside the API) into the allow-listed shape
 * and redacts it. **The API must pass every report through this before storing or sending it.**
 * Unknown fields are dropped, as are values of another form. undefined (not recorded) if source or version is unreadable.
 * When there is a code, the message is dropped (messages easily carry user data).
 * source import requires an import block (undefined if unreadable); other sources have their import block dropped.
 */
export const SanitizeErrorPayload = (raw: unknown): ErrorReportPayload | undefined => {
    if (!raw || typeof raw !== "object") { return undefined }
    const r = raw as Record<string, unknown>
    const source = typeof r.source === "string" && (ERROR_REPORT_SOURCES as readonly string[]).includes(r.source) ? r.source as ErrorReportSource : undefined
    const v = r.version && typeof r.version === "object" ? r.version as Record<string, unknown> : {}
    const build = pick(v.build, BUILD_RE)
    if (!source || !build) { return undefined }
    const code = pick(r.code, CODE_RE)
    const message = !code && typeof r.message === "string" ? RedactErrorText(r.message) || undefined : undefined
    const serverStack = sanitizeFrames(r.server_stack)
    const env = sanitizeEnv(r.env)
    const comment = sanitizeComment(r.comment)
    const imp = source === "import" ? sanitizeImport(r.import) : undefined
    if (source === "import" && !imp) { return undefined }
    const payload: ErrorReportPayload = {
        schema: ERROR_REPORT_SCHEMA,
        version: { build, ...(pick(v.channel, CHANNEL_RE) ? { channel: v.channel as string } : {}) },
        source,
        kind: pick(r.kind, KIND_RE) ?? "Error",
        ...(code ? { code } : {}),
        ...(message ? { message } : {}),
        stack: sanitizeFrames(r.stack),
        ...(pick(r.route, ROUTE_RE) ? { route: r.route as string } : {}),
        ...(typeof r.boundary === "string" && (ERROR_REPORT_BOUNDARIES as readonly string[]).includes(r.boundary) ? { boundary: r.boundary as ErrorReportBoundary } : {}),
        ...(env ? { env } : {}),
        ...(serverStack.length ? { server_stack: serverStack } : {}),
        ...(imp ? { import: imp } : {}),
        ...(comment ? { comment } : {}),
        ...(pick(r.install, /^[0-9a-f]{16}$/) ? { install: r.install as string } : {}),
    }
    return fitSize(payload)
}

/** Values read from an exception (an Error, a thrown string, or the shape { name, message, stack, code }) */
const errorParts = (error: unknown): { name?: string, message?: string, stack?: string, code?: string } => {
    if (error instanceof Error) {
        const code = (error as { code?: unknown }).code
        return { name: error.name, message: error.message, stack: error.stack, code: typeof code === "string" ? code : undefined }
    }
    if (typeof error === "string") { return { message: error } }
    if (error && typeof error === "object") {
        const e = error as Record<string, unknown>
        const str = (k: string) => typeof e[k] === "string" ? e[k] as string : undefined
        return { name: str("name"), message: str("message"), stack: str("stack"), code: str("code") }
    }
    return { message: String(error) }
}

/**
 * kazamap error code: the exception's code (except SQLSTATEs and Node codes such as ENOENT), or a leading "CODE: ..." in the message
 * or a JSON reason (read the same way as ErrorCodeOf).
 */
const errorCodeOf = (code: string | undefined, message: string | undefined): string | undefined => {
    // SQLSTATEs (XX000, P0001 and so on) match the code form but are not kazamap codes
    if (code && CODE_RE.test(code) && !(SQLSTATE_RE.test(code) && /\d/.test(code))) { return code }
    const m = message ? ErrorCodeOf(message) : undefined
    return m && CODE_RE.test(m) ? m : undefined
}

export interface BuildErrorPayloadInput {
    source: ErrorReportSource
    version: { build: string, channel?: string }
    error: unknown
    /** Turns a frame's file into a name inside kazamap (WebuiFrameFileOf, ServerFrameFileOf) */
    fileOf: FrameFileOf
    route?: string
    boundary?: ErrorReportBoundary
    env?: ErrorReportEnv
    /** On an API 5xx, the API's stack (already redacted) */
    serverStack?: ErrorFrame[]
}

/** Builds a payload from an exception (web UI preparation, or an exception inside the API). Ends by passing it through SanitizeErrorPayload */
export const BuildErrorPayload = (input: BuildErrorPayloadInput): ErrorReportPayload | undefined => {
    const parts = errorParts(input.error)
    return SanitizeErrorPayload({
        source: input.source,
        version: input.version,
        kind: parts.name,
        code: errorCodeOf(parts.code, parts.message),
        message: parts.message,
        stack: ParseErrorStack(parts.stack, input.fileOf),
        route: input.route,
        boundary: input.boundary,
        env: input.env,
        server_stack: input.serverStack,
    })
}

// ------------------------------------------------------------------ Fingerprint

/** Content hash in a bundle file name (-3f2aB9c1 in index-3f2aB9c1.js). Removed so the same bug keeps one fingerprint across versions */
const stripBundleHash = (file: string) => file.replace(/-[A-Za-z0-9_]{8,}(?=\.\w+$)/, "")

/**
 * Source string of the fingerprint: source, kind, code, and function and file names of the top 5 frames
 * (no line numbers, columns or bundle hashes). Uses server_stack when stack is empty. Message, comment and environment are left out,
 * so one bug becomes one entry.
 * For import failures (source is import): reason, format, input kind and scenario id (no message, version, URL or SQLSTATE).
 * Many reports for the same scenario point to a bug in the scenario definition.
 */
export const ErrorFingerprintKey = (p: ErrorReportPayload): string => {
    if (p.source === "import" && p.import) {
        const scenario = p.import.origin?.scenario
        return [p.source, p.import.reason, p.import.format ?? "", p.import.input, scenario && "id" in scenario ? scenario.id : ""].join("\n")
    }
    const frames = (p.stack.length ? p.stack : p.server_stack ?? []).slice(0, FINGERPRINT_FRAMES)
    return [p.source, p.kind, p.code ?? "", ...frames.map(f => `${f.fn ?? "?"}@${stripBundleHash(f.file)}`)].join("\n")
}

/**
 * Fingerprint (hex sha256 of ErrorFingerprintKey). Used only by the API (crypto.subtle is missing on pages served over plain http).
 */
export const ErrorFingerprint = async (p: ErrorReportPayload): Promise<string> => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ErrorFingerprintKey(p)))
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("")
}

// ------------------------------------------------------------------ Database errors caused by the user's SQL or data

/**
 * SQLSTATE classes treated as caused by the user's SQL or data. They are not bugs, and recording them easily mixes in user data.
 * The set may change, so it is checked with includes.
 * 21 cardinality violation, 22 data exception, 23 constraint violation, 2F / 38 / 39 exceptions inside functions,
 * 3F invalid schema name, 42 syntax error or access rule violation, 44 WITH CHECK OPTION, P0 PL/pgSQL RAISE.
 */
export const USER_SQL_SQLSTATE_CLASSES = ["21", "22", "23", "2F", "38", "39", "3F", "42", "44", "P0"] as const

/**
 * Codes checked one by one rather than by class: 57014 query canceled (statement_timeout or a user cancel),
 * 55P03 lock not available, 40001 serialization failure, 40P01 deadlock.
 */
export const USER_SQL_SQLSTATES = ["57014", "55P03", "40001", "40P01"] as const

const SQLSTATE_RE = /^[0-9A-Z]{5}$/

/** SQLSTATE of an exception (node-pg's code, or the code in the JSON wrapped by the shared Query helper). undefined if none */
export const SqlStateOf = (error: unknown): string | undefined => {
    const { code, message } = errorParts(error)
    if (code && SQLSTATE_RE.test(code)) { return code }
    const m = message?.match(/"code"\s*:\s*"([0-9A-Z]{5})"/)?.[1]
    return m && SQLSTATE_RE.test(m) ? m : undefined
}

/** Whether a database error was caused by the user's SQL or data (such errors are not recorded) */
export const IsUserSqlError = (error: unknown): boolean => {
    const state = SqlStateOf(error)
    if (!state) { return false }
    return (USER_SQL_SQLSTATE_CLASSES as readonly string[]).includes(state.slice(0, 2)) || (USER_SQL_SQLSTATES as readonly string[]).includes(state)
}
