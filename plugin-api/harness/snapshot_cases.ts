// Runs cases for diff mode (check.ts --base). Copies a pack twice into a temp directory (base and current), edits the current side
// (sometimes the base side), runs check.ts --base <base> --json, and checks the level of the whole PR and the items that should appear.
// SECURITY (pack review levels): the level decides how much a person reviews, so a level that comes out too low (L1 where L2 is due) is a hole.
// The cases (which pack, which file, what edit) live in the pack repository (a file exporting PACK_DIR and CASES; for the Japan pack,
// plugins/all_jp/test/harness/snapshot_cases_jp.ts). A string to replace that is not found in the pack is a failure.
// Without a cases file, only the shared host keys are checked.
//
//   cd api && npx tsx ../plugin-api/harness/snapshot_cases.ts [<cases file>]
//   (npm run plugin:diff -- [<cases file>]; 1-2 seconds per case)
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { HostKey, type RiskLevel, type SnapshotChange } from "../snapshot"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHECK = path.resolve(HERE, "../check.ts")
const API = path.resolve(HERE, "../../api")

/** Edits a file in the pack (throws if from is not found, meaning the case's target is missing) */
export type SnapshotEdit = { file: string, from: string, to: string } | { file: string, write: string } | { symlink: string, target: string }
export type SnapshotCase = {
    name: string
    current?: SnapshotEdit[]
    base?: SnapshotEdit[]
    /** git ref passed to --base (the base is not copied, and the current side is the real pack) */
    ref?: string
    /** Makes the copied pack a git root (the shape of a pack repository), commits it, applies current, then runs with --base HEAD */
    ownRepo?: boolean
    level: RiskLevel
    /** Items that should appear (text contained in kind, item or detail; the level must match too) */
    expect?: { level: RiskLevel, text: string }[]
    /** Text that must not appear (at any level) */
    absent?: string[]
    /** Whether the full lists (what needs human review) appear */
    full?: boolean
}

/** The pack's .git (a file pointing to the parent's modules in a submodule) is not copied (copying it would break the commit after git init; packs are git roots) */
const notGit = (src: string) => path.basename(src) !== ".git"

const apply = (dir: string, edits: SnapshotEdit[]) => {
    for (const e of edits) {
        if ("symlink" in e) { symlinkSync(e.target, path.join(dir, e.symlink)); continue }
        const file = path.join(dir, e.file)
        if ("write" in e) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, e.write); continue }
        const text = readFileSync(file, "utf8")
        if (!text.includes(e.from)) { throw new Error(`"${e.from.slice(0, 60)}" is not in ${e.file} (when the pack changes, update what the case replaces too)`) }
        writeFileSync(file, text.replace(e.from, e.to))
    }
}

// Shared host keys (SHARED_HOSTS)
const HOST_KEYS: [string, string][] = [
    ["https://raw.githubusercontent.com/notofonts/noto-cjk/main/x.otf", "raw.githubusercontent.com/notofonts/noto-cjk"],
    ["https://web.archive.org/web/2020/https://a.example/x.zip", "web.archive.org/web/2020/https://a.example/x.zip"],
    ["https://web.archive.org/web/2020/https://b.example/x.zip", "web.archive.org/web/2020/https://b.example/x.zip"],
    ["https://onedrive.live.com/download?cid=1&resid=2", "onedrive.live.com/download?cid=1&resid=2"],
    ["https://codeload.github.com/someone/repo/zip/main", "codeload.github.com/someone/repo"],
    ["https://user-images.githubusercontent.com/123/abc.png", "user-images.githubusercontent.com/123/abc.png"],
    ["https://app.box.com/s/abc", "app.box.com/s/abc"],
    ["https://nlftp.mlit.go.jp/ksj/x.zip", "nlftp.mlit.go.jp"],
    ["web.archive.org", "web.archive.org"],
]

let hostNg = 0
for (const [url, key] of HOST_KEYS) {
    const got = HostKey(url)
    if (got !== key) { hostNg++; console.log(`NG HostKey(${url}) = ${got} (expected ${key})`) }
}
console.log(`${hostNg ? "NG" : "ok"} ${HOST_KEYS.length} shared host keys`)

const casesFile = process.argv[2]
const { PACK_DIR, CASES } = casesFile
    ? await import(pathToFileURL(path.resolve(casesFile)).href) as { PACK_DIR: string, CASES: SnapshotCase[] }
    : { PACK_DIR: "", CASES: [] as SnapshotCase[] }
const PACK_NAME = PACK_DIR ? path.basename(PACK_DIR) : ""

const root = mkdtempSync(path.join(tmpdir(), "kz-diff-cases-"))
process.on("exit", () => rmSync(root, { recursive: true, force: true }))
let ng = hostNg
for (const [i, c] of CASES.entries()) {
    const dir = path.join(root, String(i))
    const base = path.join(dir, "base", PACK_NAME)
    const current = path.join(dir, "current", PACK_NAME)
    let result: { level: RiskLevel | null, changes: SnapshotChange[] | null }
    let stdout = ""
    // A shallow checkout (the CI default) has no old commits. Reported as skipped, not as a failure
    if (c.ref) {
        try { execFileSync("git", ["-C", PACK_DIR, "cat-file", "-e", `${c.ref}^{commit}`], { stdio: "ignore" }) } catch {
            console.log(`skip ${c.name} (${c.ref} is not in the git history)`)
            continue
        }
    }
    try {
        if (!c.ref && !c.ownRepo) {
            cpSync(PACK_DIR, base, { recursive: true, filter: notGit })
            apply(base, c.base ?? [])
        }
        cpSync(PACK_DIR, current, { recursive: true, filter: notGit })
        if (c.ownRepo) {
            const git = (...a: string[]) => execFileSync("git", ["-C", current, "-c", "user.name=kz", "-c", "user.email=kz@example.invalid", "-c", "commit.gpgsign=false", ...a], { stdio: "ignore" })
            git("init", "-q")
            git("add", "-A")
            git("commit", "-q", "-m", "base")
        }
        apply(current, c.current ?? [])
        const out = path.join(dir, "result.json")
        // With a ref, the current side is also the real pack (it must be inside git)
        const packDir = c.ref ? PACK_DIR : current
        try {
            stdout = execFileSync("npx", ["tsx", CHECK, packDir, "--base", c.ref ?? (c.ownRepo ? "HEAD" : base), "--json", out], { cwd: API, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
        } catch (e) {
            stdout = (e as { stdout?: string }).stdout ?? ""
            if (!existsSync(out)) { throw new Error(`check.ts wrote no result: ${(e as Error).message.split("\n").slice(0, 3).join(" ")}`) }
        }
        result = JSON.parse(readFileSync(out, "utf8"))
    } catch (e) {
        console.log(`NG ${c.name}: ${(e as Error).message}`)
        ng++
        continue
    }
    const problems: string[] = []
    if (result.level !== c.level) { problems.push(`level L${result.level} (expected L${c.level})`) }
    const text = (ch: SnapshotChange) => `${ch.kind} ${ch.item} ${ch.detail}`
    for (const e of c.expect ?? []) {
        if (!result.changes?.some(ch => ch.level === e.level && text(ch).includes(e.text))) { problems.push(`no "${e.text}" at L${e.level}`) }
    }
    if (c.expect && c.expect.length === 0 && result.changes?.length) { problems.push(`there are changes: ${result.changes.map(text).join(" / ").slice(0, 200)}`) }
    for (const a of c.absent ?? []) {
        if (result.changes?.some(ch => text(ch).includes(a))) { problems.push(`"${a}" appeared`) }
    }
    const shownFull = stdout.includes("### Needs human review")
    if (c.full !== undefined && shownFull !== c.full) { problems.push(c.full ? "the full lists did not appear" : "the full lists appeared") }
    if (problems.length) {
        ng++
        console.log(`NG ${c.name}: ${problems.join(", ")}`)
        for (const ch of result.changes ?? []) { console.log(`     L${ch.level} ${text(ch).slice(0, 160)}`) }
    } else {
        console.log(`ok ${c.name} (L${result.level})`)
    }
}
console.log(`[SNAPSHOT_DIFF] ${CASES.length} cases, NG ${ng}`)
process.exit(ng ? 1 : 0)
