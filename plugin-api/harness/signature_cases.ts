// Cases for official review signatures (plugin-api/signature.mjs). Packs signed with a test key (a fresh Ed25519 key each run) are broken
// by edits, swapped signatures, expiry, revocation, minimum versions etc., and VerifyPackSignature must reject them for the expected reason.
// Also runs gen.mjs --list0 (where the admission decision by signature applies) with a copy of the core (only plugin-api's .mjs files and
// trust.json) in a temp directory.
// SECURITY (pack signatures): these cases pin the holes the verification must keep closed.
//
//   cd api && npx tsx ../plugin-api/harness/signature_cases.ts
//   (npm run plugin:sig)
import { execFileSync } from "node:child_process"
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
    DecidePackAdmission, PackContentHash, ParseTrust, SIG_FILE, SignatureFileJson, SignaturePayloadJson, VerifyPackSignature,
} from "../signature.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "..")
const failures: string[] = []
const root = mkdtempSync(path.join(tmpdir(), "kz-sig-"))

const { privateKey, publicKey } = generateKeyPairSync("ed25519")
const other = generateKeyPairSync("ed25519")
const X = publicKey.export({ format: "jwk" }).x as string
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z")
const DAY = 86400_000
type Trust = ReturnType<typeof ParseTrust>
const trustOf = (o: Record<string, unknown> = {}): Trust => ParseTrust(JSON.stringify({ format: 1, keys: { test1: { x: X } }, revoked: [], minimumVersions: {}, ...o }))

/** Makes a pack (directory named by id, manifest, shared/index.ts, one data file) */
const makePack = (parent: string, id: string, version = "1.2.0") => {
    const dir = path.join(parent, id)
    mkdirSync(path.join(dir, "shared"), { recursive: true })
    mkdirSync(path.join(dir, "data"), { recursive: true })
    writeFileSync(path.join(dir, "kazamap-plugin.json"), JSON.stringify({ id, apiVersion: 1, version, name: { en_US: id } }))
    writeFileSync(path.join(dir, "shared/index.ts"), "export default {}\n")
    writeFileSync(path.join(dir, "data/table.csv"), "a,b\r\n1,2\r\n")
    return dir
}
/** Writes a signature (o breaks the payload, key uses another key, tamper breaks the signature bytes) */
const signPack = (dir: string, o: Record<string, string> = {}, { key = privateKey, tamper = false }: { key?: typeof privateKey, tamper?: boolean } = {}) => {
    const manifest = JSON.parse(readFileSync(path.join(dir, "kazamap-plugin.json"), "utf8"))
    const now = Date.now()
    const payload = SignaturePayloadJson({
        id: manifest.id, version: manifest.version, contentHash: PackContentHash(dir),
        reviewedAt: iso(new Date(now - DAY)), expires: iso(new Date(now + 30 * DAY)), kid: "test1", ...o,
    })
    const sig = cryptoSign(null, Buffer.from(payload, "utf8"), key)
    if (tamper) { sig[0] ^= 1 }
    writeFileSync(path.join(dir, SIG_FILE), SignatureFileJson(payload, sig.toString("base64")))
}
const manifestOf = (dir: string) => JSON.parse(readFileSync(path.join(dir, "kazamap-plugin.json"), "utf8"))

let n = 0
/** One case: setup makes and breaks the pack, then the expected status and reason are checked */
const verifyCase = (name: string, expect: string, setup: (dir: string) => { dir?: string, trust?: Trust, now?: Date } | void) => {
    const parent = path.join(root, `v${++n}`)
    mkdirSync(parent)
    const dir = makePack(parent, "zz")
    const o = setup(dir) ?? {}
    const d = o.dir ?? dir
    const r = VerifyPackSignature({ dir: d, manifest: manifestOf(d), trust: o.trust ?? trustOf(), now: o.now })
    const got = r.status === "signed" ? "signed" : `unsigned:${r.reason}`
    if (got !== expect) { failures.push(`${name}：期待 ${expect}・結果 ${got}${"detail" in r && r.detail ? `（${r.detail}）` : ""}`) }
}

try {
    // ---- passes
    verifyCase("s1 署名したバージョン", "signed", d => { signPack(d) })
    verifyCase("s2 署名の後に contentHash の外のもの（.git・.DS_Store・*.golden.actual.json・node_modules）を足した", "signed", d => {
        signPack(d)
        mkdirSync(path.join(d, ".git"))
        writeFileSync(path.join(d, ".git/HEAD"), "ref: x\n")
        writeFileSync(path.join(d, ".DS_Store"), "x")
        mkdirSync(path.join(d, "test"))
        writeFileSync(path.join(d, "test/contract.golden.actual.json"), "{}")
        mkdirSync(path.join(d, "node_modules"))
        writeFileSync(path.join(d, "node_modules/x.js"), "x")
    })
    verifyCase("s3 最小のバージョンをちょうど満たす", "signed", d => { signPack(d); return { trust: trustOf({ minimumVersions: { zz: "1.2.0" } }) } })
    verifyCase("s4 失効の一覧に別のバージョン", "signed", d => { signPack(d); return { trust: trustOf({ revoked: [{ id: "zz", version: "1.1.0", reason: "x" }] }) } })
    verifyCase("s5 鍵の期限は署名した時で見る（今は期限の後でも、期限の前に署名したものは通す）", "signed", d => {
        signPack(d, { reviewedAt: iso(new Date(Date.now() - 10 * DAY)) })
        return { trust: trustOf({ keys: { test1: { x: X, notAfter: iso(new Date(Date.now() - 5 * DAY)) } } }) }
    })

    // ---- rejected
    verifyCase("n1 署名のファイルが無い", "unsigned:none", () => {})
    verifyCase("n2 署名の後にファイルの中身を変えた", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, "shared/index.ts"), "export default { x: 1 }\n") })
    verifyCase("n3 署名の後にファイルを足した", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, "shared/extra.ts"), "export {}\n") })
    verifyCase("n4 署名の後にファイルを消した", "unsigned:content_mismatch", d => { signPack(d); rmSync(path.join(d, "data/table.csv")) })
    verifyCase("n5 署名の後に名前だけ変えた（中身は同じ）", "unsigned:content_mismatch", d => {
        signPack(d)
        cpSync(path.join(d, "data/table.csv"), path.join(d, "data/table2.csv"))
        rmSync(path.join(d, "data/table.csv"))
    })
    verifyCase("n6 改行を CRLF から LF に変えた（git の変換）", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, "data/table.csv"), "a,b\n1,2\n") })
    verifyCase("n7 下の階層の .sig は contentHash に入る（直下だけ外す）", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, `data/${SIG_FILE}`), "{}") })
    verifyCase("n8 別の id のパックの署名を付け替えた（M-8）", "unsigned:id_mismatch", d => {
        const parent = path.dirname(d)
        const yy = makePack(parent, "yy")
        signPack(yy)
        cpSync(path.join(yy, SIG_FILE), path.join(d, SIG_FILE))
    })
    verifyCase("n9 置いたディレクトリ名が違う（マニフェストの id ごと書き換えても、署名の id と合わない）", "unsigned:id_mismatch", d => {
        signPack(d)
        const moved = path.join(path.dirname(d), "xx")
        cpSync(d, moved, { recursive: true })
        return { dir: moved }
    })
    verifyCase("n10 マニフェストの id とディレクトリ名を両方変えた", "unsigned:id_mismatch", d => {
        signPack(d)
        const moved = path.join(path.dirname(d), "ww")
        cpSync(d, moved, { recursive: true })
        writeFileSync(path.join(moved, "kazamap-plugin.json"), JSON.stringify({ ...manifestOf(moved), id: "ww" }))
        return { dir: moved }
    })
    verifyCase("n11 マニフェストのバージョンを上げた（署名は前のバージョン）", "unsigned:version_mismatch", d => {
        signPack(d)
        writeFileSync(path.join(d, "kazamap-plugin.json"), JSON.stringify({ ...manifestOf(d), version: "1.3.0" }))
    })
    verifyCase("n12 期限切れ", "unsigned:expired", d => { signPack(d); return { now: new Date(Date.now() + 31 * DAY) } })
    verifyCase("n13 失効（バージョン）", "unsigned:revoked", d => { signPack(d); return { trust: trustOf({ revoked: [{ id: "zz", version: "1.2.0", reason: "CVE" }] }) } })
    // Versions are parsed before comparing (a leading v is the same version)
    verifyCase("n13b 失効（バージョンに v を付けた）", "unsigned:revoked", d => { signPack(d); return { trust: trustOf({ revoked: [{ id: "zz", version: "v1.2.0", reason: "CVE" }] }) } })
    verifyCase("n14 失効（中身のハッシュ）", "unsigned:revoked", d => {
        signPack(d)
        return { trust: trustOf({ revoked: [{ id: "zz", contentHash: PackContentHash(d), reason: "CVE" }] }) }
    })
    verifyCase("n15 最小のバージョンより古い（M-6）", "unsigned:below_minimum", d => { signPack(d); return { trust: trustOf({ minimumVersions: { zz: "1.2.1" } }) } })
    verifyCase("n16 最小のバージョンより古い（プレリリース）", "unsigned:below_minimum", d => {
        writeFileSync(path.join(d, "kazamap-plugin.json"), JSON.stringify({ ...manifestOf(d), version: "1.2.0-rc.1" }))
        signPack(d)
        return { trust: trustOf({ minimumVersions: { zz: "1.2.0" } }) }
    })
    verifyCase("n17 読めないバージョンは最小のバージョンを満たさない", "unsigned:below_minimum", d => {
        writeFileSync(path.join(d, "kazamap-plugin.json"), JSON.stringify({ ...manifestOf(d), version: "latest" }))
        signPack(d)
        return { trust: trustOf({ minimumVersions: { zz: "0.0.1" } }) }
    })
    verifyCase("n18 信頼の表に無い kid", "unsigned:unknown_key", d => { signPack(d, { kid: "test2" }) })
    verifyCase("n19 kid が Object の持ち物の名前（constructor）", "unsigned:unknown_key", d => { signPack(d, { kid: "constructor" }) })
    verifyCase("n20 鍵の期限の後に署名した", "unsigned:unknown_key", d => {
        signPack(d)
        return { trust: trustOf({ keys: { test1: { x: X, notAfter: iso(new Date(Date.now() - 2 * DAY)) } } }) }
    })
    verifyCase("n20b 鍵の期限の 0.5 秒後に署名した（署名した時にだけミリ秒。文字列で比べると . が Z より前で通ってしまう。R-3）", "unsigned:unknown_key", d => {
        signPack(d, { reviewedAt: "2026-01-01T00:00:00.500Z" })
        return { trust: trustOf({ keys: { test1: { x: X, notAfter: "2026-01-01T00:00:00Z" } } }) }
    })
    // .git, node_modules and *.golden.actual.json below the top level are in contentHash (because data/ is copied as a whole)
    for (const sub of ["data/.git", "data/node_modules"]) {
        verifyCase(`n20c 署名の後に ${sub}/ を足した`, "unsigned:content_mismatch", d => {
            signPack(d)
            mkdirSync(path.join(d, sub))
            writeFileSync(path.join(d, sub, "x.csv"), "x")
        })
    }
    verifyCase("n20d 署名の後に data/*.golden.actual.json を足した", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, "data/table.golden.actual.json"), "{}") })
    verifyCase("n21 別の鍵で署名した（kid は信頼している名前）", "unsigned:bad_signature", d => { signPack(d, {}, { key: other.privateKey }) })
    verifyCase("n22 署名のバイトを崩した", "unsigned:bad_signature", d => { signPack(d, {}, { tamper: true }) })
    verifyCase("n23 payload を書き換えた（署名は前の payload）", "unsigned:bad_signature", d => {
        signPack(d)
        const f = JSON.parse(readFileSync(path.join(d, SIG_FILE), "utf8"))
        const p = JSON.parse(Buffer.from(f.payload, "base64url").toString("utf8"))
        f.payload = Buffer.from(JSON.stringify({ ...p, expires: "2999-01-01T00:00:00Z" }), "utf8").toString("base64url")
        writeFileSync(path.join(d, SIG_FILE), JSON.stringify(f))
    })
    verifyCase("n24 署名のファイルが JSON でない", "unsigned:malformed", d => { writeFileSync(path.join(d, SIG_FILE), "not json") })
    verifyCase("n25 payload に欄が足りない", "unsigned:malformed", d => {
        const payload = JSON.stringify({ format: 1, id: "zz", version: "1.2.0", kid: "test1" })
        writeFileSync(path.join(d, SIG_FILE), SignatureFileJson(payload, cryptoSign(null, Buffer.from(payload), privateKey).toString("base64")))
    })
    // Dates shaped like ISO that do not parse as times (Date.parse is NaN); otherwise every expiry comparison would be false, as if there were no expiry
    for (const [name, o] of [["n25b expires が 13 月", { expires: "2026-13-01T00:00:00Z" }], ["n25c reviewedAt が 25 時", { reviewedAt: "2026-01-01T25:00:00Z" }]] as const) {
        verifyCase(name, "unsigned:malformed", d => { signPack(d, o) })
    }
    verifyCase("n26 署名のファイルがディレクトリ", "unsigned:malformed", d => { mkdirSync(path.join(d, SIG_FILE)) })
    verifyCase("n27 署名のファイルがシンボリックリンク", "unsigned:malformed", d => {
        signPack(d)
        cpSync(path.join(d, SIG_FILE), path.join(path.dirname(d), "elsewhere.sig"))
        rmSync(path.join(d, SIG_FILE))
        symlinkSync(path.join(path.dirname(d), "elsewhere.sig"), path.join(d, SIG_FILE))
    })
    verifyCase("n28 パックの中にシンボリックリンク（署名の後）", "unsigned:content_unreadable", d => { signPack(d); symlinkSync("/etc/hosts", path.join(d, "data/hosts")) })

    // ---- admission decision (DecidePackAdmission)
    const empty = ParseTrust(JSON.stringify({ format: 1, keys: {} }))
    const unsignedResult = { status: "unsigned" as const, reason: "none" as const }
    const decide: [string, ReturnType<typeof DecidePackAdmission>, boolean, string | undefined][] = [
        ["d1 鍵が無いあいだは未署名も取り込む（no_keys）", DecidePackAdmission(unsignedResult, { id: "jp", namedUnsigned: [], trust: empty }), true, "no_keys"],
        ["d2 鍵があれば未署名は取り込まない", DecidePackAdmission(unsignedResult, { id: "jp", namedUnsigned: [], trust: trustOf() }), false, undefined],
        ["d3 名指しすれば取り込む（named）", DecidePackAdmission(unsignedResult, { id: "jp", namedUnsigned: ["jp"], trust: trustOf() }), true, "named"],
        ["d4 別の id の名指しでは取り込まない", DecidePackAdmission(unsignedResult, { id: "jp", namedUnsigned: ["us", "all_jp"], trust: trustOf() }), false, undefined],
    ]
    for (const [name, r, admit, allowed] of decide) {
        const got = r.review.status === "unsigned" ? (r.review as { allowed?: string }).allowed : undefined
        if (r.admit !== admit || got !== allowed) { failures.push(`${name}：admit ${r.admit}・allowed ${got}`) }
    }

    // ---- trust table shape (a key expiry that does not parse as a time stops the build)
    {
        n++
        let threw = false
        try { trustOf({ keys: { test1: { x: X, notAfter: "2026-02-30T24:61:00Z" } } }) } catch { threw = true }
        if (!threw) { failures.push("t1 鍵の notAfter が時刻として読めないのに trust.json を受けた") }
    }
    {
        n++
        let threw = false
        try { trustOf({ revoked: [{ id: "zz", version: "latest", reason: "x" }] }) } catch { threw = true }
        if (!threw) { failures.push("t2 失効のバージョンがバージョンとして読めないのに trust.json を受けた") }
    }

    // ---- gen.mjs --list0 (where the admission decision by signature applies). A copy of the core in a temp directory, run with a replaced trust.json
    type GenOpts = { keys: boolean, sign: boolean, tamper?: boolean, env?: Record<string, string>, args?: string[], before?: (zz: string, qq: string) => void, after?: (zz: string, qq: string) => void }
    const genCase = (name: string, { keys, sign, tamper = false, env = {}, args = [], before, after }: GenOpts, expect: string[]) => {
        const base = path.join(root, `g${++n}`)
        const core = path.join(base, "plugin-api")
        mkdirSync(core, { recursive: true })
        for (const f of ["gen.mjs", "guard_keys.mjs", "signature.mjs"]) { cpSync(path.join(API_DIR, f), path.join(core, f)) }
        writeFileSync(path.join(core, "trust.json"), JSON.stringify({ format: 1, keys: keys ? { test1: { x: X } } : {} }))
        const plugins = path.join(base, "plugins")
        const bundle = path.join(plugins, "all_zz")
        mkdirSync(bundle, { recursive: true })
        writeFileSync(path.join(bundle, "kazamap-plugin.json"), JSON.stringify({ id: "all_zz", apiVersion: 1, version: "1.0.0", kind: "bundle", name: { en_US: "zz" }, packs: [{ path: "zz" }] }))
        const zz = makePack(bundle, "zz")
        const qq = makePack(plugins, "qq")
        before?.(zz, qq)
        if (sign) { signPack(zz); signPack(qq) }
        if (tamper) { writeFileSync(path.join(zz, "data/table.csv"), "changed") }
        after?.(zz, qq)
        let out = ""
        try {
            out = execFileSync(process.execPath, [path.join(core, "gen.mjs"), "--list0", "--plugins", plugins, "--out", path.join(base, "shared/plugins.gen.ts"), ...args], {
                env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
            })
        } catch (e) {
            failures.push(`${name}：gen.mjs が止まった（${(e as { stderr?: string }).stderr?.split("\n").find(l => l.includes("ERROR") || l.includes("Stopping")) ?? e}）`)
            return
        }
        const got = out.split("\0").filter(Boolean).map(p => path.basename(p)).sort()
        if (JSON.stringify(got) !== JSON.stringify([...expect].sort())) { failures.push(`${name}：期待 ${JSON.stringify(expect)}・結果 ${JSON.stringify(got)}`) }
    }
    genCase("g1 鍵が無い・未署名 → 並べる（今の状態）", { keys: false, sign: false }, ["qq", "zz"])
    genCase("g2 鍵がある・未署名 → 並べない", { keys: true, sign: false }, [])
    genCase("g3 鍵がある・未署名・パックの id で名指し → それだけ並べる", { keys: true, sign: false, env: { KAZAMAP_PLUGINS_UNSIGNED: "zz" } }, ["zz"])
    genCase("g4 鍵がある・未署名・まとめのパックの id で名指し → 並べない", { keys: true, sign: false, env: { KAZAMAP_PLUGINS_UNSIGNED: "all_zz" } }, [])
    genCase("g5 鍵がある・署名あり → 並べる", { keys: true, sign: true }, ["qq", "zz"])
    genCase("g6 鍵がある・署名の後に書き換えた → そのパックだけ並べない", { keys: true, sign: true, tamper: true }, ["qq"])
    genCase("g7 鍵がある・未署名・--ignore-signatures（CI の判定）→ 並べる", { keys: true, sign: false, args: ["--ignore-signatures"] }, ["qq", "zz"])
    // The duplicate check runs after the signatures decide what is imported (so packs not imported cannot stop the build)
    const guide = (dir: string) => { mkdirSync(path.join(dir, "guides/ja_JP"), { recursive: true }); writeFileSync(path.join(dir, "guides/ja_JP/x.md"), "# x") }
    genCase("g8 鍵がある・未署名の qq が zz と同じ手引き → qq だけ外してビルドは止めない", { keys: true, sign: false, before: (zz, qq) => { guide(zz); guide(qq); signPack(zz) } }, ["zz"])
    // Only regular files count as guides (empty directories are not in contentHash)
    genCase("g9 署名の後に *.md という名前の空のディレクトリ → 署名は保たれ、止めない", { keys: true, sign: true, before: zz => guide(zz), after: (_zz, qq) => mkdirSync(path.join(qq, "guides/ja_JP/x.md"), { recursive: true }) }, ["qq", "zz"])
} finally {
    rmSync(root, { recursive: true, force: true })
}

for (const f of failures) { console.error("[SIGNATURE] NG", f) }
console.log(`[SIGNATURE] 見本 ${n} 件・判断 4 件・NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
