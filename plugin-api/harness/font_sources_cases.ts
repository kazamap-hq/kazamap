// Cases for region pack font declarations (data/fonts.json). The shape rules live in two places (CheckFontSources used by check.ts, and
// the jq in webui/fonts/build_all.sh that reads the declarations in the build), so the same cases go through both, and both must pass
// and fail as expected (loosening only one would let an unchecked community pack slip through in the build).
// Also runs webui/fonts/unzip_pbf.sh, which extracts the built pbf zip, against zip slip, zip bomb and file count samples (zips made with python3's zipfile).
// SECURITY (pack fonts): keep the two rule sets in step.
//
//   cd api && npx tsx ../plugin-api/harness/font_sources_cases.ts
//   (npm run plugin:fonts; needs jq, unzip and python3)
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CheckFontSources } from "../index"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BUILD_ALL = path.resolve(HERE, "../../webui/fonts/build_all.sh")
const UNZIP_PBF = path.resolve(HERE, "../../webui/fonts/unzip_pbf.sh")
const jqProgram = /^JQ_CHECK='([^']*)'$/m.exec(readFileSync(BUILD_ALL, "utf8"))?.[1]
if (!jqProgram) {
    console.error(`[FONT_SOURCES] NG ${BUILD_ALL} に JQ_CHECK='…' が無い`)
    process.exit(1)
}

const SHA = "a".repeat(64)
const src = (o: Record<string, unknown> = {}) => ({ fontstack: "Noto Sans X Regular", url: "https://example.org/v1/X-Regular.otf", sha256: SHA, ...o })
const lic = (o: Record<string, unknown> = {}) => ({ id: "OFL-1.1", url: "https://example.org/v1/LICENSE", sha256: SHA, ...o })
const decl = (sources: unknown[] = [src()], license: unknown = lic(), extra: Record<string, unknown> = {}) => ({ sources, license, ...extra })

const CASES: { name: string, json: unknown, ok: boolean }[] = [
    { name: "f1 ふつうの宣言", json: decl(), ok: true },
    { name: "f2 TTF・太さ違い 2 つ・Apache-2.0", json: decl([src(), src({ fontstack: "Noto Sans X Bold", url: "https://example.org/v1/X-Bold.ttf" })], lic({ id: "Apache-2.0" })), ok: true },
    // Names that escape the output directory
    { name: "f3 fontstack に ..", json: decl([src({ fontstack: "../x" })]), ok: false },
    { name: "f4 fontstack に /", json: decl([src({ fontstack: "a/b" })]), ok: false },
    { name: "f5 fontstack が . で始まる", json: decl([src({ fontstack: ".hidden" })]), ok: false },
    { name: "f6 fontstack が - で始まる（ビルドの -license の印と重なる）", json: decl([src({ fontstack: "-license" })]), ok: false },
    { name: "f7 fontstack に改行", json: decl([src({ fontstack: "a\nb" })]), ok: false },
    { name: "f8 fontstack にタブ", json: decl([src({ fontstack: "a\tb" })]), ok: false },
    { name: "f9 fontstack が重なる", json: decl([src(), src({ url: "https://example.org/v1/Y.otf" })]), ok: false },
    // Fetch targets
    { name: "f10 http", json: decl([src({ url: "http://example.org/v1/X.otf" })]), ok: false },
    { name: "f11 file:", json: decl([src({ url: "file:///etc/passwd.otf" })]), ok: false },
    { name: "f12 クエリ文字列", json: decl([src({ url: "https://example.org/x.otf?.otf" })]), ok: false },
    { name: "f13 引用符・$", json: decl([src({ url: "https://example.org/$(id)'.otf" })]), ok: false },
    { name: "f14 .ttc（1 ファイルに複数の書体）", json: decl([src({ url: "https://example.org/v1/X.ttc" })]), ok: false },
    { name: "f15 curl の引数に見える URL", json: decl([src({ url: "-o/etc/x.otf" })]), ok: false },
    // sha256, license, shape
    { name: "f16 sha256 が大文字", json: decl([src({ sha256: "A".repeat(64) })]), ok: false },
    { name: "f17 sha256 が短い", json: decl([src({ sha256: "a".repeat(63) })]), ok: false },
    { name: "f18 許可リストに無いライセンス", json: decl(undefined, lic({ id: "GPL-3.0" })), ok: false },
    { name: "f19 ライセンスの全文が無い", json: decl(undefined, { id: "OFL-1.1" }), ok: false },
    { name: "f20 知らない欄（原本）", json: decl([src({ build: "sh x.sh" })]), ok: false },
    { name: "f21 知らない欄（上）", json: decl(undefined, undefined, { script: "x" }), ok: false },
    { name: "f22 sources が空", json: decl([]), ok: false },
    { name: "f23 配列", json: [decl()], ok: false },
    // The built pbf zip
    { name: "f24 zip と dir", json: decl([src({ url: "https://example.org/v2/noto-sans.zip", dir: "fonts/Noto Sans X Regular" })]), ok: true },
    { name: "f25 同じ zip から 2 つ", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "A" }), src({ fontstack: "Noto Sans X Bold", url: "https://example.org/v2/a.zip", dir: "B" })]), ok: true },
    { name: "f26 zip に dir が無い", json: decl([src({ url: "https://example.org/v2/a.zip" })]), ok: false },
    { name: "f27 OTF に dir", json: decl([src({ dir: "A" })]), ok: false },
    { name: "f28 dir に ..", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "A/../B" })]), ok: false },
    { name: "f29 dir が / で始まる", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "/A" })]), ok: false },
    { name: "f30 dir にワイルドカード", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "A*" })]), ok: false },
    { name: "f31 dir が 5 段", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "a/b/c/d/e" })]), ok: false },
    // Trailing newline (jq's $ also matches before a trailing newline, so jq uses \A and \z)
    { name: "f32 fontstack の末尾に改行", json: decl([src({ fontstack: "Noto X\n" })]), ok: false },
    { name: "f33 url の末尾に改行", json: decl([src({ url: "https://example.org/v1/X.otf\n" })]), ok: false },
    { name: "f34 sha256 の末尾に改行", json: decl([src({ sha256: `${SHA}\n` })]), ok: false },
    { name: "f35 dir の末尾に改行", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "A\n" })]), ok: false },
    { name: "f36 ライセンスの url の末尾に改行", json: decl(undefined, lic({ url: "https://example.org/v1/LICENSE\n" })), ok: false },
    // Fetch hosts are names only, and at most 16 sources
    { name: "f37 IP リテラル（メタデータのアドレス）", json: decl([src({ url: "https://169.254.169.254/x.otf" })]), ok: false },
    { name: "f38 IP リテラル（ポート付き）", json: decl([src({ url: "https://127.0.0.1:8443/x.otf" })]), ok: false },
    { name: "f39 localhost", json: decl([src({ url: "https://localhost/x.otf" })]), ok: false },
    { name: "f40 単一ラベルのホスト", json: decl([src({ url: "https://minio/x.otf" })]), ok: false },
    { name: "f41 ライセンスの url が IP リテラル", json: decl(undefined, lic({ url: "https://10.0.0.1/LICENSE" })), ok: false },
    { name: "f42 ポート付きの名前は通る", json: decl([src({ url: "https://fonts.example.org:8443/v1/X.otf" })]), ok: true },
    { name: "f43 原本 16 個は通る", json: decl(Array.from({ length: 16 }, (_, i) => src({ fontstack: `X ${i}` }))), ok: true },
    { name: "f44 原本 17 個は落ちる", json: decl(Array.from({ length: 17 }, (_, i) => src({ fontstack: `X ${i}` }))), ok: false },
]

const failures: string[] = []
for (const c of CASES) {
    const ts = CheckFontSources(c.json) === null
    let jq: boolean
    try {
        execFileSync("jq", ["-r", jqProgram], { input: JSON.stringify(c.json), stdio: ["pipe", "pipe", "pipe"] })
        jq = true
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            console.error("[FONT_SOURCES] NG jq が無い（brew install jq など）")
            process.exit(1)
        }
        jq = false
    }
    if (ts !== c.ok || jq !== c.ok) { failures.push(`${c.name}：期待 ${c.ok ? "通る" : "落ちる"}・CheckFontSources ${ts ? "通った" : "落とした"}・jq ${jq ? "通した" : "落とした"}`) }
}
// ---- unzip_pbf.sh: writes only entries with expected names, under names it chooses
const PBF = "fs/Noto X"
/** Makes a zip from entries (name -> size of contents; contents are zeros, which compress well) */
const makeZip = (file: string, entries: [string, number][]) => {
    execFileSync("python3", ["-c", [
        "import sys, json, zipfile",
        "z = zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED)",
        "[z.writestr(n, bytes(size)) for n, size in json.loads(sys.argv[2])]",
        "z.close()",
    ].join("\n"), file, JSON.stringify(entries)])
}
const ZIP_CASES: { name: string, entries: [string, number][], ok: boolean, files?: string[] }[] = [
    { name: "u1 ふつう（ほかのディレクトリ・pbf でないもの・下の段は取らない）", ok: true, files: ["0-255.pbf", "256-511.pbf"],
        entries: [[`${PBF}/0-255.pbf`, 10], [`${PBF}/256-511.pbf`, 10], [`${PBF}/readme.txt`, 10], [`${PBF}/sub/512-767.pbf`, 10], ["fs/Noto Y/0-255.pbf", 10]] },
    { name: "u2 zip slip（../・絶対パス・似た名前）は取らない", ok: true, files: ["0-255.pbf"],
        entries: [[`${PBF}/0-255.pbf`, 10], [`${PBF}/../../../evil.pbf`, 10], [`/${PBF}/1-2.pbf`, 10], [`${PBF}x/3-4.pbf`, 10], [`${PBF}/5-6.pbf/../../evil2.pbf`, 10]] },
    { name: "u3 1 つが大きすぎる（zip bomb）", ok: false, entries: [[`${PBF}/0-255.pbf`, 5 * 1024 * 1024]] },
    { name: "u4 0-255.pbf が無い", ok: false, entries: [[`${PBF}/256-511.pbf`, 10]] },
    { name: "u5 多すぎる", ok: false, entries: Array.from({ length: 257 }, (_, i): [string, number] => [`${PBF}/${i * 256}-${i * 256 + 255}.pbf`, 1]) },
]
const zipResults: Record<string, unknown> = {}
for (const c of ZIP_CASES) {
    const root = mkdtempSync(path.join(tmpdir(), "kz-unzip-pbf-"))
    try {
        const zip = path.join(root, "in.zip")
        const dest = path.join(root, "out", "dest")
        makeZip(zip, c.entries)
        let ok = true
        try { execFileSync("sh", ["-c", '. "$1"; unzip_pbf "$2" "$3" "$4"', "sh", UNZIP_PBF, zip, PBF, dest], { stdio: ["ignore", "pipe", "pipe"] }) } catch { ok = false }
        const files = existsSync(dest) ? readdirSync(dest).sort() : []
        // Nothing written outside the output (elsewhere under root)
        const all = (dir: string): string[] => readdirSync(dir).flatMap(n => statSync(path.join(dir, n)).isDirectory() ? all(path.join(dir, n)) : [path.relative(root, path.join(dir, n))])
        const outside = all(root).filter(f => f !== "in.zip" && !f.startsWith(`out${path.sep}dest${path.sep}`))
        const biggest = Math.max(0, ...files.map(f => statSync(path.join(dest, f)).size))
        zipResults[c.name] = { ok, files, outside, biggest }
        if (ok !== c.ok) { failures.push(`${c.name}：期待 ${c.ok ? "通る" : "落ちる"}・${ok ? "通った" : "落ちた"}`) }
        if (c.files && JSON.stringify(files) !== JSON.stringify(c.files)) { failures.push(`${c.name}：取り出したもの ${JSON.stringify(files)}`) }
        if (outside.length) { failures.push(`${c.name}：出力先の外に書いた ${JSON.stringify(outside)}`) }
        if (biggest > 4 * 1024 * 1024 + 1) { failures.push(`${c.name}：上限を超えて書いた（${biggest} バイト）`) }
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}

for (const f of failures) { console.error("[FONT_SOURCES] NG", f) }
console.log(`[FONT_SOURCES] 宣言 ${CASES.length} 件・zip ${ZIP_CASES.length} 件・NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
