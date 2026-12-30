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
    if (got !== expect) { failures.push(`${name}: expected ${expect}, got ${got}${"detail" in r && r.detail ? ` (${r.detail})` : ""}`) }
}

try {
    // ---- passes
    verifyCase("s1 signed version", "signed", d => { signPack(d) })
    verifyCase("s2 files outside contentHash (.git, .DS_Store, *.golden.actual.json, node_modules) added after signing", "signed", d => {
        signPack(d)
        mkdirSync(path.join(d, ".git"))
        writeFileSync(path.join(d, ".git/HEAD"), "ref: x\n")
        writeFileSync(path.join(d, ".DS_Store"), "x")
        mkdirSync(path.join(d, "test"))
        writeFileSync(path.join(d, "test/contract.golden.actual.json"), "{}")
        mkdirSync(path.join(d, "node_modules"))
        writeFileSync(path.join(d, "node_modules/x.js"), "x")
    })
    verifyCase("s3 exactly the minimum version", "signed", d => { signPack(d); return { trust: trustOf({ minimumVersions: { zz: "1.2.0" } }) } })
    verifyCase("s4 another version in the revocation list", "signed", d => { signPack(d); return { trust: trustOf({ revoked: [{ id: "zz", version: "1.1.0", reason: "x" }] }) } })
    verifyCase("s5 key expiry is checked at signing time (signed before the expiry passes even if it is past now)", "signed", d => {
        signPack(d, { reviewedAt: iso(new Date(Date.now() - 10 * DAY)) })
        return { trust: trustOf({ keys: { test1: { x: X, notAfter: iso(new Date(Date.now() - 5 * DAY)) } } }) }
    })

    // ---- rejected
    verifyCase("n1 no signature file", "unsigned:none", () => {})
    verifyCase("n2 file content changed after signing", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, "shared/index.ts"), "export default { x: 1 }\n") })
    verifyCase("n3 file added after signing", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, "shared/extra.ts"), "export {}\n") })
    verifyCase("n4 file removed after signing", "unsigned:content_mismatch", d => { signPack(d); rmSync(path.join(d, "data/table.csv")) })
    verifyCase("n5 only a name changed after signing (same content)", "unsigned:content_mismatch", d => {
        signPack(d)
        cpSync(path.join(d, "data/table.csv"), path.join(d, "data/table2.csv"))
        rmSync(path.join(d, "data/table.csv"))
    })
    verifyCase("n6 line endings changed from CRLF to LF (git conversion)", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, "data/table.csv"), "a,b\n1,2\n") })
    verifyCase("n7 .sig below the top level is in contentHash (only the top one is left out)", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, `data/${SIG_FILE}`), "{}") })
    verifyCase("n8 signature moved from a pack with another id", "unsigned:id_mismatch", d => {
        const parent = path.dirname(d)
        const yy = makePack(parent, "yy")
        signPack(yy)
        cpSync(path.join(yy, SIG_FILE), path.join(d, SIG_FILE))
    })
    verifyCase("n9 placed under another directory name (rewriting the manifest id as well does not match the signed id)", "unsigned:id_mismatch", d => {
        signPack(d)
        const moved = path.join(path.dirname(d), "xx")
        cpSync(d, moved, { recursive: true })
        return { dir: moved }
    })
    verifyCase("n10 both the manifest id and the directory name changed", "unsigned:id_mismatch", d => {
        signPack(d)
        const moved = path.join(path.dirname(d), "ww")
        cpSync(d, moved, { recursive: true })
        writeFileSync(path.join(moved, "kazamap-plugin.json"), JSON.stringify({ ...manifestOf(moved), id: "ww" }))
        return { dir: moved }
    })
    verifyCase("n11 manifest version raised (signature of the previous version)", "unsigned:version_mismatch", d => {
        signPack(d)
        writeFileSync(path.join(d, "kazamap-plugin.json"), JSON.stringify({ ...manifestOf(d), version: "1.3.0" }))
    })
    verifyCase("n12 expired", "unsigned:expired", d => { signPack(d); return { now: new Date(Date.now() + 31 * DAY) } })
    verifyCase("n13 revoked (version)", "unsigned:revoked", d => { signPack(d); return { trust: trustOf({ revoked: [{ id: "zz", version: "1.2.0", reason: "CVE" }] }) } })
    // Versions are parsed before comparing (a leading v is the same version)
    verifyCase("n13b revoked (version with a leading v)", "unsigned:revoked", d => { signPack(d); return { trust: trustOf({ revoked: [{ id: "zz", version: "v1.2.0", reason: "CVE" }] }) } })
    verifyCase("n14 revoked (content hash)", "unsigned:revoked", d => {
        signPack(d)
        return { trust: trustOf({ revoked: [{ id: "zz", contentHash: PackContentHash(d), reason: "CVE" }] }) }
    })
    verifyCase("n15 older than the minimum version", "unsigned:below_minimum", d => { signPack(d); return { trust: trustOf({ minimumVersions: { zz: "1.2.1" } }) } })
    verifyCase("n16 older than the minimum version (prerelease)", "unsigned:below_minimum", d => {
        writeFileSync(path.join(d, "kazamap-plugin.json"), JSON.stringify({ ...manifestOf(d), version: "1.2.0-rc.1" }))
        signPack(d)
        return { trust: trustOf({ minimumVersions: { zz: "1.2.0" } }) }
    })
    verifyCase("n17 a version that cannot be parsed does not meet the minimum version", "unsigned:below_minimum", d => {
        writeFileSync(path.join(d, "kazamap-plugin.json"), JSON.stringify({ ...manifestOf(d), version: "latest" }))
        signPack(d)
        return { trust: trustOf({ minimumVersions: { zz: "0.0.1" } }) }
    })
    verifyCase("n18 kid not in the trust table", "unsigned:unknown_key", d => { signPack(d, { kid: "test2" }) })
    verifyCase("n19 kid is a name Object has (constructor)", "unsigned:unknown_key", d => { signPack(d, { kid: "constructor" }) })
    verifyCase("n20 signed after the key expired", "unsigned:unknown_key", d => {
        signPack(d)
        return { trust: trustOf({ keys: { test1: { x: X, notAfter: iso(new Date(Date.now() - 2 * DAY)) } } }) }
    })
    verifyCase("n20b signed 0.5 seconds after the key expired (only the signing time has milliseconds; compared as strings it would pass, since . sorts before Z)", "unsigned:unknown_key", d => {
        signPack(d, { reviewedAt: "2026-01-01T00:00:00.500Z" })
        return { trust: trustOf({ keys: { test1: { x: X, notAfter: "2026-01-01T00:00:00Z" } } }) }
    })
    // .git, node_modules and *.golden.actual.json below the top level are in contentHash (because data/ is copied as a whole)
    for (const sub of ["data/.git", "data/node_modules"]) {
        verifyCase(`n20c ${sub}/ added after signing`, "unsigned:content_mismatch", d => {
            signPack(d)
            mkdirSync(path.join(d, sub))
            writeFileSync(path.join(d, sub, "x.csv"), "x")
        })
    }
    verifyCase("n20d data/*.golden.actual.json added after signing", "unsigned:content_mismatch", d => { signPack(d); writeFileSync(path.join(d, "data/table.golden.actual.json"), "{}") })
    verifyCase("n21 signed with another key (kid is a trusted name)", "unsigned:bad_signature", d => { signPack(d, {}, { key: other.privateKey }) })
    verifyCase("n22 signature bytes corrupted", "unsigned:bad_signature", d => { signPack(d, {}, { tamper: true }) })
    verifyCase("n23 payload rewritten (signature of the previous payload)", "unsigned:bad_signature", d => {
        signPack(d)
        const f = JSON.parse(readFileSync(path.join(d, SIG_FILE), "utf8"))
        const p = JSON.parse(Buffer.from(f.payload, "base64url").toString("utf8"))
        f.payload = Buffer.from(JSON.stringify({ ...p, expires: "2999-01-01T00:00:00Z" }), "utf8").toString("base64url")
        writeFileSync(path.join(d, SIG_FILE), JSON.stringify(f))
    })
    verifyCase("n24 signature file is not JSON", "unsigned:malformed", d => { writeFileSync(path.join(d, SIG_FILE), "not json") })
    verifyCase("n25 payload lacks fields", "unsigned:malformed", d => {
        const payload = JSON.stringify({ format: 1, id: "zz", version: "1.2.0", kid: "test1" })
        writeFileSync(path.join(d, SIG_FILE), SignatureFileJson(payload, cryptoSign(null, Buffer.from(payload), privateKey).toString("base64")))
    })
    // Dates shaped like ISO that do not parse as times (Date.parse is NaN); otherwise every expiry comparison would be false, as if there were no expiry
    for (const [name, o] of [["n25b expires in month 13", { expires: "2026-13-01T00:00:00Z" }], ["n25c reviewedAt at hour 25", { reviewedAt: "2026-01-01T25:00:00Z" }]] as const) {
        verifyCase(name, "unsigned:malformed", d => { signPack(d, o) })
    }
    verifyCase("n26 signature file is a directory", "unsigned:malformed", d => { mkdirSync(path.join(d, SIG_FILE)) })
    verifyCase("n27 signature file is a symbolic link", "unsigned:malformed", d => {
        signPack(d)
        cpSync(path.join(d, SIG_FILE), path.join(path.dirname(d), "elsewhere.sig"))
        rmSync(path.join(d, SIG_FILE))
        symlinkSync(path.join(path.dirname(d), "elsewhere.sig"), path.join(d, SIG_FILE))
    })
    verifyCase("n28 symbolic link inside the pack (after signing)", "unsigned:content_unreadable", d => { signPack(d); symlinkSync("/etc/hosts", path.join(d, "data/hosts")) })

    // ---- admission decision (DecidePackAdmission)
    const empty = ParseTrust(JSON.stringify({ format: 1, keys: {} }))
    const unsignedResult = { status: "unsigned" as const, reason: "none" as const }
    const decide: [string, ReturnType<typeof DecidePackAdmission>, boolean, string | undefined][] = [
        ["d1 unsigned packs are admitted while there are no keys (no_keys)", DecidePackAdmission(unsignedResult, { id: "jp", namedUnsigned: [], trust: empty }), true, "no_keys"],
        ["d2 unsigned packs are not admitted once there are keys", DecidePackAdmission(unsignedResult, { id: "jp", namedUnsigned: [], trust: trustOf() }), false, undefined],
        ["d3 admitted when named (named)", DecidePackAdmission(unsignedResult, { id: "jp", namedUnsigned: ["jp"], trust: trustOf() }), true, "named"],
        ["d4 naming another id does not admit it", DecidePackAdmission(unsignedResult, { id: "jp", namedUnsigned: ["us", "all_jp"], trust: trustOf() }), false, undefined],
    ]
    for (const [name, r, admit, allowed] of decide) {
        const got = r.review.status === "unsigned" ? (r.review as { allowed?: string }).allowed : undefined
        if (r.admit !== admit || got !== allowed) { failures.push(`${name}: admit ${r.admit}, allowed ${got}`) }
    }

    // ---- trust table shape (a key expiry that does not parse as a time stops the build)
    {
        n++
        let threw = false
        try { trustOf({ keys: { test1: { x: X, notAfter: "2026-02-30T24:61:00Z" } } }) } catch { threw = true }
        if (!threw) { failures.push("t1 accepted trust.json although a key's notAfter does not parse as a time") }
    }
    {
        n++
        let threw = false
        try { trustOf({ revoked: [{ id: "zz", version: "latest", reason: "x" }] }) } catch { threw = true }
        if (!threw) { failures.push("t2 accepted trust.json although a revoked version does not parse as a version") }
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
            failures.push(`${name}: gen.mjs stopped (${(e as { stderr?: string }).stderr?.split("\n").find(l => l.includes("ERROR") || l.includes("Stopping")) ?? e})`)
            return
        }
        const got = out.split("\0").filter(Boolean).map(p => path.basename(p)).sort()
        if (JSON.stringify(got) !== JSON.stringify([...expect].sort())) { failures.push(`${name}: expected ${JSON.stringify(expect)}, got ${JSON.stringify(got)}`) }
    }
    genCase("g1 no keys, unsigned → listed (the current state)", { keys: false, sign: false }, ["qq", "zz"])
    genCase("g2 keys, unsigned → not listed", { keys: true, sign: false }, [])
    genCase("g3 keys, unsigned, named by pack id → only that one is listed", { keys: true, sign: false, env: { KAZAMAP_PLUGINS_UNSIGNED: "zz" } }, ["zz"])
    genCase("g4 keys, unsigned, named by the bundle's id → not listed", { keys: true, sign: false, env: { KAZAMAP_PLUGINS_UNSIGNED: "all_zz" } }, [])
    genCase("g5 keys, signed → listed", { keys: true, sign: true }, ["qq", "zz"])
    genCase("g6 keys, changed after signing → only that pack is not listed", { keys: true, sign: true, tamper: true }, ["qq"])
    genCase("g7 keys, unsigned, --ignore-signatures (the CI check) → listed", { keys: true, sign: false, args: ["--ignore-signatures"] }, ["qq", "zz"])
    // The duplicate check runs after the signatures decide what is imported (so packs not imported cannot stop the build)
    const guide = (dir: string) => { mkdirSync(path.join(dir, "guides/ja_JP"), { recursive: true }); writeFileSync(path.join(dir, "guides/ja_JP/x.md"), "# x") }
    genCase("g8 keys, unsigned qq has the same guide as zz → only qq is left out and the build goes on", { keys: true, sign: false, before: (zz, qq) => { guide(zz); guide(qq); signPack(zz) } }, ["zz"])
    // Only regular files count as guides (empty directories are not in contentHash)
    genCase("g9 empty directory named *.md after signing → the signature stays valid and the build goes on", { keys: true, sign: true, before: zz => guide(zz), after: (_zz, qq) => mkdirSync(path.join(qq, "guides/ja_JP/x.md"), { recursive: true }) }, ["qq", "zz"])
} finally {
    rmSync(root, { recursive: true, force: true })
}

for (const f of failures) { console.error("[SIGNATURE] NG", f) }
console.log(`[SIGNATURE] ${n} cases, 4 decisions, NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
