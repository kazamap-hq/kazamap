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
    console.error(`[FONT_SOURCES] NG no JQ_CHECK='…' in ${BUILD_ALL}`)
    process.exit(1)
}

const SHA = "a".repeat(64)
const src = (o: Record<string, unknown> = {}) => ({ fontstack: "Noto Sans X Regular", url: "https://example.org/v1/X-Regular.otf", sha256: SHA, ...o })
const lic = (o: Record<string, unknown> = {}) => ({ id: "OFL-1.1", url: "https://example.org/v1/LICENSE", sha256: SHA, ...o })
const decl = (sources: unknown[] = [src()], license: unknown = lic(), extra: Record<string, unknown> = {}) => ({ sources, license, ...extra })

const CASES: { name: string, json: unknown, ok: boolean }[] = [
    { name: "f1 ordinary declaration", json: decl(), ok: true },
    { name: "f2 TTF, two weights, Apache-2.0", json: decl([src(), src({ fontstack: "Noto Sans X Bold", url: "https://example.org/v1/X-Bold.ttf" })], lic({ id: "Apache-2.0" })), ok: true },
    // Names that escape the output directory
    { name: "f3 .. in fontstack", json: decl([src({ fontstack: "../x" })]), ok: false },
    { name: "f4 / in fontstack", json: decl([src({ fontstack: "a/b" })]), ok: false },
    { name: "f5 fontstack starts with .", json: decl([src({ fontstack: ".hidden" })]), ok: false },
    { name: "f6 fontstack starts with - (clashes with the build's -license marker)", json: decl([src({ fontstack: "-license" })]), ok: false },
    { name: "f7 newline in fontstack", json: decl([src({ fontstack: "a\nb" })]), ok: false },
    { name: "f8 tab in fontstack", json: decl([src({ fontstack: "a\tb" })]), ok: false },
    { name: "f9 duplicate fontstack", json: decl([src(), src({ url: "https://example.org/v1/Y.otf" })]), ok: false },
    // Fetch targets
    { name: "f10 http", json: decl([src({ url: "http://example.org/v1/X.otf" })]), ok: false },
    { name: "f11 file:", json: decl([src({ url: "file:///etc/passwd.otf" })]), ok: false },
    { name: "f12 query string", json: decl([src({ url: "https://example.org/x.otf?.otf" })]), ok: false },
    { name: "f13 quote and $", json: decl([src({ url: "https://example.org/$(id)'.otf" })]), ok: false },
    { name: "f14 .ttc (several fonts in one file)", json: decl([src({ url: "https://example.org/v1/X.ttc" })]), ok: false },
    { name: "f15 URL that looks like a curl option", json: decl([src({ url: "-o/etc/x.otf" })]), ok: false },
    // sha256, license, shape
    { name: "f16 uppercase sha256", json: decl([src({ sha256: "A".repeat(64) })]), ok: false },
    { name: "f17 short sha256", json: decl([src({ sha256: "a".repeat(63) })]), ok: false },
    { name: "f18 license not on the allow list", json: decl(undefined, lic({ id: "GPL-3.0" })), ok: false },
    { name: "f19 no full license text", json: decl(undefined, { id: "OFL-1.1" }), ok: false },
    { name: "f20 unknown field (source)", json: decl([src({ build: "sh x.sh" })]), ok: false },
    { name: "f21 unknown field (top level)", json: decl(undefined, undefined, { script: "x" }), ok: false },
    { name: "f22 empty sources", json: decl([]), ok: false },
    { name: "f23 array", json: [decl()], ok: false },
    // The built pbf zip
    { name: "f24 zip with dir", json: decl([src({ url: "https://example.org/v2/noto-sans.zip", dir: "fonts/Noto Sans X Regular" })]), ok: true },
    { name: "f25 two from the same zip", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "A" }), src({ fontstack: "Noto Sans X Bold", url: "https://example.org/v2/a.zip", dir: "B" })]), ok: true },
    { name: "f26 zip without dir", json: decl([src({ url: "https://example.org/v2/a.zip" })]), ok: false },
    { name: "f27 dir on an OTF", json: decl([src({ dir: "A" })]), ok: false },
    { name: "f28 .. in dir", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "A/../B" })]), ok: false },
    { name: "f29 dir starts with /", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "/A" })]), ok: false },
    { name: "f30 wildcard in dir", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "A*" })]), ok: false },
    { name: "f31 dir with five levels", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "a/b/c/d/e" })]), ok: false },
    // Trailing newline (jq's $ also matches before a trailing newline, so jq uses \A and \z)
    { name: "f32 newline at the end of fontstack", json: decl([src({ fontstack: "Noto X\n" })]), ok: false },
    { name: "f33 newline at the end of url", json: decl([src({ url: "https://example.org/v1/X.otf\n" })]), ok: false },
    { name: "f34 newline at the end of sha256", json: decl([src({ sha256: `${SHA}\n` })]), ok: false },
    { name: "f35 newline at the end of dir", json: decl([src({ url: "https://example.org/v2/a.zip", dir: "A\n" })]), ok: false },
    { name: "f36 newline at the end of the license url", json: decl(undefined, lic({ url: "https://example.org/v1/LICENSE\n" })), ok: false },
    // Fetch hosts are names only, and at most 16 sources
    { name: "f37 IP literal (metadata address)", json: decl([src({ url: "https://169.254.169.254/x.otf" })]), ok: false },
    { name: "f38 IP literal (with a port)", json: decl([src({ url: "https://127.0.0.1:8443/x.otf" })]), ok: false },
    { name: "f39 localhost", json: decl([src({ url: "https://localhost/x.otf" })]), ok: false },
    { name: "f40 single-label host", json: decl([src({ url: "https://minio/x.otf" })]), ok: false },
    { name: "f41 license url is an IP literal", json: decl(undefined, lic({ url: "https://10.0.0.1/LICENSE" })), ok: false },
    { name: "f42 a name with a port passes", json: decl([src({ url: "https://fonts.example.org:8443/v1/X.otf" })]), ok: true },
    { name: "f43 16 sources pass", json: decl(Array.from({ length: 16 }, (_, i) => src({ fontstack: `X ${i}` }))), ok: true },
    { name: "f44 17 sources fail", json: decl(Array.from({ length: 17 }, (_, i) => src({ fontstack: `X ${i}` }))), ok: false },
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
            console.error("[FONT_SOURCES] NG jq is missing (brew install jq or similar)")
            process.exit(1)
        }
        jq = false
    }
    if (ts !== c.ok || jq !== c.ok) { failures.push(`${c.name}: expected ${c.ok ? "pass" : "fail"}, CheckFontSources ${ts ? "passed" : "failed"}, jq ${jq ? "passed" : "failed"}`) }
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
    { name: "u1 ordinary (other directories, non-pbf files and lower levels are not taken)", ok: true, files: ["0-255.pbf", "256-511.pbf"],
        entries: [[`${PBF}/0-255.pbf`, 10], [`${PBF}/256-511.pbf`, 10], [`${PBF}/readme.txt`, 10], [`${PBF}/sub/512-767.pbf`, 10], ["fs/Noto Y/0-255.pbf", 10]] },
    { name: "u2 zip slip (../, absolute paths, similar names) is not taken", ok: true, files: ["0-255.pbf"],
        entries: [[`${PBF}/0-255.pbf`, 10], [`${PBF}/../../../evil.pbf`, 10], [`/${PBF}/1-2.pbf`, 10], [`${PBF}x/3-4.pbf`, 10], [`${PBF}/5-6.pbf/../../evil2.pbf`, 10]] },
    { name: "u3 one file is too large (zip bomb)", ok: false, entries: [[`${PBF}/0-255.pbf`, 5 * 1024 * 1024]] },
    { name: "u4 no 0-255.pbf", ok: false, entries: [[`${PBF}/256-511.pbf`, 10]] },
    { name: "u5 too many files", ok: false, entries: Array.from({ length: 257 }, (_, i): [string, number] => [`${PBF}/${i * 256}-${i * 256 + 255}.pbf`, 1]) },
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
        if (ok !== c.ok) { failures.push(`${c.name}: expected ${c.ok ? "pass" : "fail"}, ${ok ? "passed" : "failed"}`) }
        if (c.files && JSON.stringify(files) !== JSON.stringify(c.files)) { failures.push(`${c.name}: extracted ${JSON.stringify(files)}`) }
        if (outside.length) { failures.push(`${c.name}: wrote outside the output ${JSON.stringify(outside)}`) }
        if (biggest > 4 * 1024 * 1024 + 1) { failures.push(`${c.name}: wrote more than the limit (${biggest} bytes)`) }
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}

for (const f of failures) { console.error("[FONT_SOURCES] NG", f) }
console.log(`[FONT_SOURCES] ${CASES.length} declarations, ${ZIP_CASES.length} zips, NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
