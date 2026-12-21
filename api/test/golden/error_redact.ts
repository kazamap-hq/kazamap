// Golden test for error-report redaction and fingerprints (shared/helpers/error_redact.ts).
// Security critical (a path that sends user data outside). No DB or Redis (golden:common).
//
// - Hostile samples (DB errors containing Japanese names and addresses, signed URLs, postgres://user:pass@..., stacks containing user SQL, browser extension frames,
//   JWTs, keys, emails, paths, UIDs): after redaction, none of the original values remains (the test fails if any does)
// - Redaction is idempotent (applied once in the web UI and once more in the api at the end)
// - Allowlist shape: unknown fields and values of the wrong shape are dropped; the message is dropped if there is a code; cut at 32 KiB
// - Stack: only frames of kazamap's code (extensions, other origins, node_modules, node internals and eval are dropped)
// - Fingerprint: unchanged by line numbers, bundle hashes, message text and environment; changed by function, code and source
// - DB errors caused by user SQL or data (SQLSTATE)
// - Import failures: messages containing column names, values, file names or table names do not remain; raw_message stays as is only when requested;
//   the origin URL keeps only host and path (query, credentials and port are dropped; internal hosts and IPs are discarded); ids of custom pack scenarios do not appear;
//   import blocks under other sources are dropped; the fingerprint changes only by reason, format, input kind and scenario id
//
//   cd api && npx tsx test/golden/error_redact.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import {
    BuildErrorPayload, ErrorFingerprint, ErrorFingerprintKey, IsUserSqlError, ParseErrorStack, RedactErrorText, SanitizeErrorPayload,
    SanitizeImportOriginUrl, ServerFrameFileOf, SqlStateOf, WebuiFrameFileOf,
} from "kazamap-shared/helpers/error_redact"
import { ERROR_REPORT_MAX_BYTES, type ErrorReportPayload } from "kazamap-shared/types/error_report"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "error_redact.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }

/** Values that must not remain after redaction */
const SECRETS = [
    "山田", "太郎", "東京都千代田区", "霞が関", "1-2-3", "090-1234-5678", "100-8914", "yamada@example.lg.jp", "taro.yamada",
    "s3cr3tPass", "kazamap_app", "db-prod.internal.example.lg.jp", "10.20.30.40", "fe80::1", "X-Amz-Signature", "a1b2c3d4e5f6",
    "kz-bucket", "/Users/alice", "C:\\Users\\taro", "住民台帳", "jumin_daicho", "address", "eyJhbGciOiJIUzI1NiJ9", "AKIAIOSFODNN7EXAMPLE",
    "wJalrXUtnFEMI", "GH4K-7MNP-3RTV-9WXZ", "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "dbserver01", "secret_token_value", "1234567890123",
    "35.6812", "139.7671", "fe80", "台帳.xlsx", "jumin.csv", "private_schema", "tok_live_9f8e7d6c5b4a",
]

// ------------------------------------------------------------------ Redacting strings

const TEXTS: Record<string, string> = {
    pg_unique: `duplicate key value violates unique constraint "jumin_daicho_pkey" Key (name, address)=(山田 太郎, 東京都千代田区霞が関1-2-3) already exists.`,
    pg_not_null: `null value in column "address" of relation "jumin_daicho" violates not-null constraint Failing row contains (1, 山田 太郎, 090-1234-5678, null).`,
    pg_invalid_input: `invalid input syntax for type integer: "東京都千代田区"`,
    pg_relation: `relation "private_schema.住民台帳" does not exist`,
    pg_truncated_quote: `invalid input value for enum status: "山田 太郎の住所は東京都千代田区`,
    connection: `connect failed: postgres://kazamap_app:s3cr3tPass@db-prod.internal.example.lg.jp:5432/kazamap?sslmode=require`,
    libpq_kv: `could not connect: host=db-prod.internal.example.lg.jp port=5432 dbname=kazamap user=kazamap_app password=s3cr3tPass`,
    signed_url: `fetch failed: https://kz-bucket.s3.ap-northeast-1.amazonaws.com/uploads/jumin.csv?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=a1b2c3d4e5f6`,
    email: `user yamada@example.lg.jp (taro.yamada@example.lg.jp) not found`,
    paths: `ENOENT: no such file or directory, open '/Users/alice/Downloads/台帳.xlsx' and C:\\Users\\taro\\Desktop\\jumin.csv`,
    unquoted_file: `cannot read 台帳.xlsx or jumin.csv`,
    jwt: `invalid token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ5YW1hZGEifQ.c2lnbmF0dXJl`,
    bearer: `Authorization: Bearer tok_live_9f8e7d6c5b4a and secret=secret_token_value`,
    aws_key: `credentials AKIAIOSFODNN7EXAMPLE / wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY`,
    uid: `layer GH4K-7MNP-3RTV-9WXZ and job 3f2504e0-4f89-11d3-9a0c-0305e82c3301 failed`,
    ip: `connect ECONNREFUSED 10.20.30.40:5432 and fe80::1`,
    dns: `getaddrinfo ENOTFOUND dbserver01`,
    numbers: `row 1234567890123 at 35.6812, 139.7671 tel 090-1234-5678 zip 100-8914`,
    js_type_error: `Cannot read properties of undefined (reading 'geometry')`,
    js_firefox_ja: `undefined にはプロパティ "geometry" がありません`,
    js_plain: `x.map is not a function`,
    idempotent_marks: `‹s› ‹s› (‹s›)=(‹s›) Bearer ‹s› password=‹s› ENOTFOUND ‹host›`,
    long: `${"a ".repeat(800)}山田`,
}

const texts = Object.entries(TEXTS).map(([name, text]) => {
    const out = RedactErrorText(text)
    const again = RedactErrorText(out)
    check(`${name}: not idempotent (${out} -> ${again})`, out === again)
    for (const s of SECRETS) { check(`${name}: ${s} remains after redaction (${out})`, !out.includes(s)) }
    return { name, out }
})

// ------------------------------------------------------------------ Stack

const ORIGIN = "https://kazamap.example.lg.jp"
const webuiFileOf = WebuiFrameFileOf(ORIGIN)
const serverFileOf = ServerFrameFileOf(["/app", "/Users/alice/proj/kazamap", path.resolve(HERE, "../../..")]) // samples, then this checkout

const STACKS: Record<string, { stack: string, fileOf: typeof webuiFileOf }> = {
    chrome: {
        fileOf: webuiFileOf,
        stack: [
            `TypeError: Cannot read properties of undefined (reading '山田 太郎')`,
            `    at TableGrid (${ORIGIN}/assets/index-3f2aB9c1.js:1:48211)`,
            `    at async Object.onSave [as save] (${ORIGIN}/assets/index-3f2aB9c1.js:2:1234)`,
            `    at ${ORIGIN}/assets/vendor-Ab12Cd34.js:9:99`,
            `    at content (chrome-extension://abcdefghijklmnop/content.js:1:2)`,
            `    at track (https://evil.example.com/tracker.js:3:4)`,
            `    at eval (eval at run (${ORIGIN}/assets/index-3f2aB9c1.js:1:1), <anonymous>:1:1)`,
            `    at new Promise (<anonymous>)`,
        ].join("\n"),
    },
    firefox: {
        fileOf: webuiFileOf,
        stack: [
            `TableGrid@${ORIGIN}/assets/index-3f2aB9c1.js:1:48211`,
            `onSave/<@${ORIGIN}/assets/index-3f2aB9c1.js:2:1234`,
            `inject@moz-extension://1234-5678/inject.js:1:1`,
            `@${ORIGIN}/assets/index-3f2aB9c1.js:5:6`,
        ].join("\n"),
    },
    vite_dev: {
        fileOf: webuiFileOf,
        stack: [
            `Error: x`,
            `    at TableGrid (${ORIGIN}/src/views/main/table/grid.tsx?t=1730000000:226:11)`,
            `    at renderWithHooks (${ORIGIN}/node_modules/.vite/deps/chunk-ABC.js?v=1:1:1)`,
            `    at ${ORIGIN}/@fs/Users/alice/proj/kazamap/shared/helpers/db.ts:1:1`,
            `    at ${ORIGIN}/../../etc/passwd.js:1:1`,
        ].join("\n"),
    },
    server_with_user_sql: {
        fileOf: serverFileOf,
        stack: [
            `Error: {"position":"DB_HELPER","reason":"query_error","message":"relation \\"住民台帳\\" does not exist","code":"42P01"}`,
            `    SELECT name, address FROM private_schema.住民台帳 WHERE name = '山田 太郎'`,
            `    at Query (/app/dist/app.js:1:2)`,
            `    at runQuery (/Users/alice/proj/kazamap/api/src/manager/query_run.ts:275:13)`,
            `    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`,
            `    at Client.query (/Users/alice/proj/kazamap/api/node_modules/pg/lib/client.js:526:17)`,
            `    at file:///Users/alice/proj/kazamap/shared/helpers/db.ts:675:15`,
            `    at /Users/alice/Downloads/evil.js:1:1`,
        ].join("\n"),
    },
}

const stacks = Object.entries(STACKS).map(([name, { stack, fileOf }]) => {
    const frames = ParseErrorStack(stack, fileOf)
    const json = JSON.stringify(frames)
    for (const s of [...SECRETS, "extension", "evil", "node_modules", "node:", "<anonymous>", "..", "?t=", "SELECT"]) {
        check(`stack ${name}: ${s} remains (${json})`, !json.includes(s))
    }
    return { name, frames }
})

// ------------------------------------------------------------------ Allowlist shape

const VERSION = { build: "0.4.2", channel: "stable" }

const RAW: Record<string, unknown> = {
    // Unknown fields and values of the wrong shape (a route containing a real uid, an env containing a host name, a kind containing SQL, a file containing a URL)
    unknown_fields: {
        source: "webui", version: { build: "0.4.2", channel: "stable", host: "db-prod.internal.example.lg.jp" },
        kind: "TypeError", message: "Cannot read properties of undefined (reading 'geometry')",
        stack: [{ fn: "TableGrid", file: "assets/index-3f2aB9c1.js", line: 1, col: 48211, source: "SELECT * FROM 住民台帳" }],
        route: "/table/GH4K-7MNP-3RTV-9WXZ", env: { browser: "Chrome 141", os: "macOS", hostname: "dbserver01", packs: ["jp@1.3", "private_schema"], custom_packs: 2, pg: "17", auth: "oidc" },
        user: "yamada@example.lg.jp", sql: "SELECT * FROM 住民台帳", url: "https://kazamap.example.lg.jp/table/GH4K-7MNP-3RTV-9WXZ?q=山田",
        breadcrumbs: ["click 山田"], install: "not-hex",
    },
    bad_shapes: {
        source: "webui", version: VERSION,
        kind: "SELECT name FROM 住民台帳", code: "山田", message: "x",
        stack: [{ fn: "eval", file: "https://evil.example.com/a.js" }, { fn: "a b c", file: "../../etc/passwd.js" }, { file: "node_modules/pg/lib/client.js" }, "not a frame", null],
        route: "/table/:uid?q=山田", env: { browser: "山田のブラウザ", pg: "17; DROP TABLE x" },
    },
    with_code: {
        source: "api", version: VERSION, kind: "Error", code: "TABLE_GRID_RANGE",
        message: `duplicate key Key (name)=(山田 太郎) already exists`,
        stack: [{ fn: "Query", file: "dist/app.js", line: 1, col: 2 }],
        route: "/table/:uid",
    },
    comment: {
        source: "webui", version: VERSION, kind: "Error", message: "boom", stack: [],
        comment: `保存を押したら落ちました\u0000\u001b[31m${"あ".repeat(600)}`, install: "5c1e0a9b3d4f6e78",
    },
    // Where on the screen it was caught. Only the three defined values pass
    boundary_root: { source: "webui", version: VERSION, kind: "Error", message: "boom", stack: [], boundary: "root" },
    boundary_bad: { source: "webui", version: VERSION, kind: "Error", message: "boom", stack: [], boundary: "住民台帳" },
    no_source: { version: VERSION, kind: "Error", message: "x", stack: [] },
    bad_source: { source: "browser", version: VERSION, kind: "Error", stack: [] },
    no_version: { source: "webui", kind: "Error", stack: [] },
    not_object: "Error: 山田",
}

const payloads = Object.entries(RAW).map(([name, raw]) => {
    const out = SanitizeErrorPayload(raw) ?? null
    const json = JSON.stringify(out)
    for (const s of [...SECRETS, "hostname", "dbserver01", "breadcrumbs", "SELECT", "evil", "passwd", "node_modules", "not-hex"]) {
        check(`payload ${name}: ${s} remains (${json})`, !json.includes(s))
    }
    check(`payload ${name}: changes on the second pass`, JSON.stringify(out && SanitizeErrorPayload(out)) === json)
    return { name, out }
})

// 32 KiB: cut from the bottom of the stack
const big = SanitizeErrorPayload({
    source: "api", version: VERSION, kind: "Error", message: "m".repeat(900),
    stack: Array.from({ length: 50 }, (_, i) => ({ fn: `f${"x".repeat(90)}${i}`, file: `src/${"d/".repeat(90)}f${i}.ts`, line: i, col: i })),
    server_stack: Array.from({ length: 50 }, (_, i) => ({ fn: `g${"y".repeat(90)}${i}`, file: `src/${"e/".repeat(90)}g${i}.ts`, line: i, col: i })),
})!
const bigBytes = new TextEncoder().encode(JSON.stringify(big)).length
check(`exceeds 32 KiB (${bigBytes})`, bigBytes <= ERROR_REPORT_MAX_BYTES)

// ------------------------------------------------------------------ Building from an exception (BuildErrorPayload)

const dbError = new Error(JSON.stringify({ position: "DB_HELPER", reason: "query_error", message: `Key (name)=(山田 太郎) already exists`, code: "XX000" }))
dbError.stack = STACKS.server_with_user_sql.stack
const typeError = new TypeError(`Cannot read properties of undefined (reading '山田')`)
typeError.stack = STACKS.chrome.stack
const plainError = Object.assign(new Error("ENOENT: no such file or directory, open '/Users/alice/台帳.xlsx'"), { code: "ENOENT" })
plainError.stack = `Error: x\n    at readConfig (/app/src/manager/config.ts:10:3)`

const built = {
    db_error: BuildErrorPayload({ source: "api", version: VERSION, error: dbError, fileOf: serverFileOf }),
    type_error: BuildErrorPayload({ source: "webui", version: VERSION, error: typeError, fileOf: webuiFileOf, route: "/table/:uid", env: { browser: "Chrome 141", os: "macOS" } }),
    pg_code: BuildErrorPayload({ source: "api", version: VERSION, error: Object.assign(new Error("internal error"), { code: "XX000" }), fileOf: serverFileOf }),
    node_error: BuildErrorPayload({ source: "worker", version: VERSION, error: plainError, fileOf: serverFileOf }),
    string_thrown: BuildErrorPayload({ source: "webui", version: VERSION, error: "山田 太郎 not found", fileOf: webuiFileOf }),
    code_message: BuildErrorPayload({ source: "api", version: VERSION, error: new Error("db_switched: the database 山田 was switched"), fileOf: serverFileOf }),
}
for (const [name, p] of Object.entries(built)) {
    const json = JSON.stringify(p)
    for (const s of [...SECRETS, "SELECT"]) { check(`build ${name}: ${s} remains (${json})`, !json.includes(s)) }
}

// ------------------------------------------------------------------ Fingerprint

const base = built.type_error as ErrorReportPayload
const variant = (label: string, p: ErrorReportPayload) => ({ label, key: ErrorFingerprintKey(p), same: ErrorFingerprintKey(p) === ErrorFingerprintKey(base) })
const fingerprints = [
    variant("different line and column", { ...base, stack: base.stack.map(f => ({ ...f, line: (f.line ?? 0) + 10, col: 1 })) }),
    variant("different bundle hash (another build)", { ...base, stack: base.stack.map(f => ({ ...f, file: f.file.replace("3f2aB9c1", "Zz99Yy88") })) }),
    variant("different message, env, route and comment", { ...base, message: "other", env: { browser: "Firefox 140" }, route: "/map/:uid", comment: "x" }),
    // The top 5 are the same and only the 6th and below differ (base has 3 frames, so compare with 5 frames made by adding the same 2)
    (() => {
        const five = { ...base, stack: [...base.stack, { fn: "a", file: "assets/a.js" }, { fn: "b", file: "assets/b.js" }] }
        const more = { ...five, stack: [...five.stack, { fn: "x", file: "assets/x.js" }] }
        return { label: "frames below the 6th differ", key: ErrorFingerprintKey(more), same: ErrorFingerprintKey(more) === ErrorFingerprintKey(five) }
    })(),
    variant("different function", { ...base, stack: base.stack.map((f, i) => i === 0 ? { ...f, fn: "MapView" } : f) }),
    variant("different code", { ...base, code: "TABLE_GRID_RANGE" }),
    variant("different source", { ...base, source: "api" }),
    variant("different kind", { ...base, kind: "RangeError" }),
]
for (const [i, f] of fingerprints.entries()) { check(`fingerprint: ${f.label}`, i < 4 ? f.same : !f.same) }
const hash = await ErrorFingerprint(base)
check("fingerprint is not sha256 hex", /^[0-9a-f]{64}$/.test(hash))

// ------------------------------------------------------------------ Import failures

/** Values that must not remain in an import failure message (column names, values, file names, table names, signatures, internal hosts, custom pack ids, unknown fields) */
const IMPORT_SECRETS = [
    "1,234,567", "人口_総数", "jumin.csv", "住民台帳", "abc", "X-Amz-Signature", "a1b2c3d4e5f6", "fileserver", "city.local", "10.20.30.40",
    "city_osaka", "secret_scenario", "filename", "table_name", "plan", "山田",
]
const IMPORT_MESSAGE = `Conversion Error: Could not convert string '1,234,567' to INT32 when casting from source column 人口_総数 in file jumin.csv`
const COPY_MESSAGE = `invalid input syntax for type integer: "abc" (COPY 住民台帳, line 3, column 人口_総数: "abc")\r\n\u0000\u001b[31m`
const IMPORT_BLOCK = {
    reason: "invalid_value", kind: "table", format: "csv", input: "upload", table_mode: "plain", if_exists: "error", columns: 12,
    column_types: ["text", "integer", "auto", "山田", 1], geometry: "xy", srid: 4326, transform: false, dissolve: true, lookups: 0, inputs: 3, sqlstate: "22P02",
    // Unknown fields (file name, table name, the Plan itself) are dropped
    filename: "jumin.csv", table_name: "住民台帳", plan: { columns: [{ name: "人口_総数" }] },
}
const importPayload = (block: Record<string, unknown>, more: Record<string, unknown> = {}) =>
    ({ source: "import", version: VERSION, kind: "IngestError", message: IMPORT_MESSAGE, stack: [], import: block, ...more })

const IMPORT_RAW: Record<string, { raw: unknown, allowed?: string[] }> = {
    plain: { raw: importPayload(IMPORT_BLOCK) },
    // Only when raw_message is requested, it stays as is (column names, values and file names included). Control characters are dropped and CRLF becomes LF
    with_raw: { raw: importPayload({ ...IMPORT_BLOCK, raw_message: COPY_MESSAGE }), allowed: ["abc", "住民台帳", "人口_総数"] },
    with_raw_long: { raw: importPayload({ ...IMPORT_BLOCK, raw_message: `${"あ".repeat(1200)}山田` }) },
    // Origin: an official pack's scenario, a custom pack (custom only), and a URL (host and path; the file name stays in the path = the user chose it)
    scenario: { raw: importPayload({ ...IMPORT_BLOCK, input: "scenario", origin: { scenario: { id: "jp.fgd_admin", version: "1.3", pack: "jp" } } }) },
    custom_scenario: { raw: importPayload({ ...IMPORT_BLOCK, input: "scenario", origin: { scenario: { custom: true, id: "city_osaka.secret_scenario", version: "0.1" } } }) },
    url: { raw: importPayload({ ...IMPORT_BLOCK, input: "url", origin: { url: { host: "nlftp.mlit.go.jp", path: "/ksj/gml/data/N03/jumin.csv" } } }), allowed: ["jumin.csv"] },
    url_intranet: { raw: importPayload({ ...IMPORT_BLOCK, input: "url", origin: { url: { host: "fileserver.city.local", path: "/share/jumin.csv" } } }) },
    url_ip: { raw: importPayload({ ...IMPORT_BLOCK, input: "url", origin: { url: { host: "10.20.30.40", path: "/jumin.csv" } } }) },
    url_with_query: { raw: importPayload({ ...IMPORT_BLOCK, input: "url", origin: { url: { host: "nlftp.mlit.go.jp", path: "/a.zip?X-Amz-Signature=a1b2c3d4e5f6" } } }) },
    url_bad_shape: { raw: importPayload({ ...IMPORT_BLOCK, input: "url", origin: { url: "https://nlftp.mlit.go.jp/a.zip?X-Amz-Signature=a1b2c3d4e5f6" } }) },
    // Values of the wrong shape (a sentence as the reason, an unknown kind) are dropped
    bad_reason: { raw: importPayload({ ...IMPORT_BLOCK, reason: "山田 太郎" }) },
    bad_kind: { raw: importPayload({ ...IMPORT_BLOCK, kind: "住民台帳" }) },
    no_block: { raw: importPayload(IMPORT_BLOCK, { import: undefined }) },
    // An import block attached to another source is dropped too
    other_source: { raw: { source: "worker", version: VERSION, kind: "Error", message: IMPORT_MESSAGE, stack: [], import: IMPORT_BLOCK } },
    raster: { raw: importPayload({ reason: "unsupported_raster", kind: "raster", format: "geotiff", input: "upload", srid: 6668 }) },
}

const imports = Object.entries(IMPORT_RAW).map(([name, { raw, allowed = [] }]) => {
    const out = SanitizeErrorPayload(raw) ?? null
    // raw_message is not redacted, so it is excluded from the check for values that must not remain (raw_message itself is checked separately)
    const { raw_message, ...rest } = out?.import ?? {}
    const json = JSON.stringify(out ? { ...out, import: rest } : null)
    for (const s of IMPORT_SECRETS.filter(x => !allowed.includes(x))) { check(`import ${name}: ${s} remains (${json})`, !json.includes(s)) }
    check(`import ${name}: changes on the second pass`, JSON.stringify(out && SanitizeErrorPayload(out)) === JSON.stringify(out))
    return { name, out, raw_message: raw_message ?? null }
})
check("import plain: no redacted message", !!imports[0].out?.message)
check("import plain: raw_message is included without being asked for", imports[0].raw_message === null)
check("import with_raw: raw_message does not remain as is", imports[1].raw_message === `invalid input syntax for type integer: "abc" (COPY 住民台帳, line 3, column 人口_総数: "abc")\n[31m`)
check("import with_raw_long: not cut at 1000 characters", [...imports[2].raw_message ?? ""].length === 1000 && !imports[2].raw_message?.includes("山田"))
check("import custom_scenario: id remains", JSON.stringify(imports[4].out).includes('"custom":true') && !JSON.stringify(imports[4].out).includes("secret"))
check("import url: host and path do not remain", imports[5].out?.import?.origin?.url?.host === "nlftp.mlit.go.jp")
check("import url_intranet: internal host remains", !imports[6].out?.import?.origin)
check("import no_block: does not fail", imports[12].out === null)
check("import other_source: the import block remains", !!imports[13].out && !imports[13].out.import)

// The origin URL (SanitizeImportOriginUrl; the api builds it from the user's URL at preview time)
const ORIGIN_URLS = [
    "https://nlftp.mlit.go.jp/ksj/gml/data/N03/N03-2024/N03-20240101_GML.zip?X-Amz-Signature=a1b2c3d4e5f6#frag",
    "https://kz-bucket.s3.ap-northeast-1.amazonaws.com/uploads/jumin.csv?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=a1b2c3d4e5f6",
    "http://www.city.example.lg.jp/data/national-land-numerical-information-2024.csv",
    "https://data.example.go.jp/download/3f2504e04f8911d39a0c0305e82c3301abcdef/jumin.csv",
    "https://data.example.go.jp/download/AbC123dEf456GhI789jKl0/jumin.csv",
    "https://data.example.go.jp/東京都/住民台帳.csv",
    `https://data.example.go.jp/${"a/".repeat(150)}x.csv`,
    "https://taro:s3cr3tPass@data.example.go.jp/jumin.csv",
    "https://data.example.go.jp:8443/jumin.csv",
    "ftp://data.example.go.jp/jumin.csv",
    "https://10.20.30.40/jumin.csv",
    "https://[fe80::1]/jumin.csv",
    "https://localhost/jumin.csv",
    "https://fileserver/jumin.csv",
    "https://fileserver.city.local/jumin.csv",
    "https://nas.intranet/jumin.csv",
    "https://share.example.internal/jumin.csv",
    "not a url",
].map(url => ({ url, out: SanitizeImportOriginUrl(url) ?? null }))
for (const { url, out } of ORIGIN_URLS) {
    const json = JSON.stringify(out)
    for (const s of ["X-Amz", "a1b2c3d4e5f6", "frag", "s3cr3tPass", "taro", "8443", "10.20.30.40", "fe80", "localhost", "fileserver", "intranet", "internal", "AbC123dEf456", "3f2504e0"]) {
        check(`origin url ${url}: ${s} remains (${json})`, !json.includes(s))
    }
}
check("origin url: slugs are redacted", ORIGIN_URLS[2].out?.path === "/data/national-land-numerical-information-2024.csv")
check("origin url: a Japanese path is not percent-encoded", /^\/%E6/.test(ORIGIN_URLS[5].out?.path ?? ""))
check("origin url: a long path is not cut", (ORIGIN_URLS[6].out?.path.length ?? 0) <= 200)
check("origin url: internal host remains", ORIGIN_URLS.slice(7, 18).every(x => x.out === null))

// Fingerprint: unchanged by message, version, URL, raw_message and SQLSTATE; changed by reason, format, input kind and scenario id
const importBase = imports[0].out as ErrorReportPayload
const importVariant = (label: string, p: ErrorReportPayload, same: boolean) => ({ label, key: ErrorFingerprintKey(p), same: ErrorFingerprintKey(p) === ErrorFingerprintKey(importBase), expect: same })
const importFingerprints = [
    importVariant("different message and version", { ...importBase, message: "other", version: { build: "0.5.0" } }, true),
    importVariant("different URL, raw_message and SQLSTATE", { ...importBase, import: { ...importBase.import!, origin: { url: { host: "a.example.go.jp", path: "/x" } }, raw_message: "x", sqlstate: "23505" } }, true),
    importVariant("different reason", { ...importBase, import: { ...importBase.import!, reason: "read_failed" } }, false),
    importVariant("different format", { ...importBase, import: { ...importBase.import!, format: "xlsx" } }, false),
    importVariant("different input kind", { ...importBase, import: { ...importBase.import!, input: "url" } }, false),
    importVariant("different scenario id", { ...importBase, import: { ...importBase.import!, input: "scenario", origin: { scenario: { id: "jp.fgd_admin", version: "1.3" } } } }, false),
    importVariant("a custom pack scenario has no id", { ...importBase, import: { ...importBase.import!, input: "scenario", origin: { scenario: { custom: true } } } }, false),
]
for (const f of importFingerprints) { check(`import fingerprint: ${f.label}`, f.same === f.expect) }
check("import fingerprint: same even if the scenario version differs", ErrorFingerprintKey({ ...importBase, import: { ...importBase.import!, origin: { scenario: { id: "jp.fgd_admin", version: "1.3" } } } })
    === ErrorFingerprintKey({ ...importBase, import: { ...importBase.import!, origin: { scenario: { id: "jp.fgd_admin", version: "2.0" } } } }))

// ------------------------------------------------------------------ DB errors caused by user SQL or data

const pgError = (code: string) => Object.assign(new Error("x"), { code })
const wrapped = (code: string) => new Error(JSON.stringify({ position: "DB_HELPER", reason: "query_error", message: "x", code }))
const sqlStates = [
    ...["22P02", "23505", "23502", "42601", "42P01", "42501", "21000", "2F005", "3F000", "P0001", "57014", "40P01", "55P03"].map(c => ({ code: c, expect: true })),
    ...["XX000", "08006", "53300", "57P01", "58030", "0A000", "25P02"].map(c => ({ code: c, expect: false })),
].map(({ code, expect }) => {
    const user = IsUserSqlError(pgError(code))
    const wrap = IsUserSqlError(wrapped(code))
    check(`SQLSTATE ${code}: user-error judgment is not ${expect}`, user === expect && wrap === expect)
    return { code, user_sql: user }
})
const notSql = [new Error("ENOENT"), Object.assign(new Error("x"), { code: "ENOENT" }), new Error("db_switched"), "42601", null].map(e => ({
    sqlstate: SqlStateOf(e) ?? null, user_sql: IsUserSqlError(e),
}))
check("something that is not an SQLSTATE is treated as a user SQL error", notSql.every(x => !x.user_sql))

if (failures.length) {
    console.error("[GOLDEN] error_redact\n" + failures.join("\n"))
    process.exit(1)
}

compareGolden(GOLDEN_PATH, {
    failures,
    texts,
    stacks,
    payloads,
    big: { bytes: bigBytes, stack: big.stack.length, server_stack: big.server_stack?.length ?? 0, message: !!big.message },
    built,
    fingerprints: { base: ErrorFingerprintKey(base), sha256: hash, variants: fingerprints },
    imports,
    origin_urls: ORIGIN_URLS,
    import_fingerprints: { base: ErrorFingerprintKey(importBase), variants: importFingerprints },
    sql_states: sqlStates,
    not_sql: notSql,
})
