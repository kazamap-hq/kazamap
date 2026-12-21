// Official review signatures for packs: the content hash (contentHash), the signature file format, verification, and whether to admit a pack.
// Used by gen.mjs (verifies during the build), sign.mjs (issues signatures; the pack repository's signing job) and the cases
// (harness/signature_cases.ts). Depends on Node only.
//
// Signature file (kazamap-plugin.sig directly under the pack; not part of contentHash):
//   { "format": 1, "payload": "<JSON as base64url>", "signature": "<Ed25519 signature as base64, over the payload JSON bytes>" }
//   payload JSON: { "format": 1, "id", "version", "contentHash": "sha256:<hex>", "reviewedAt", "expires", "kid" } (times in ISO 8601 UTC)
//   What is signed is exactly the bytes decoded from the base64url payload string (no reliance on JSON canonicalization).
//
// Trust table (plugin-api/trust.json, shipped with the core; nothing is fetched from the network, so builds work in closed networks):
//   keys: kid -> { "x": "<Ed25519 public key, 32 bytes as base64url (JWK x)>", "notAfter"?: ISO } (several, to allow key rotation)
//   revoked: [{ "id", "version"?, "contentHash"?, "reason" }] (revoked if either version or contentHash matches)
//   minimumVersions: { "<id>": "<version>" } (prevents rolling back to older versions)
// While keys is empty (before the official key exists), unsigned packs are admitted with a warning.
//
// SECURITY (pack signatures): which files go into the hash (ExcludedFromContentHash), the id matching the location, expiry, revocation,
// minimum versions, and the admission decision (DecidePackAdmission). When changing: an unsigned or mismatched pack must not be admitted
// once a key exists, unless it is named in KAZAMAP_PLUGINS_UNSIGNED.
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export const SIG_FILE = "kazamap-plugin.sig"
export const SIG_FORMAT = 1
const CONTENT_HASH_HEADER = "kazamap-pack-content-v1\n"

/**
 * What is left out of contentHash: .git (git internals), node_modules (packs have no dependencies) and the signature file only directly
 * under the pack; *.golden.actual.json (written when a contract test fails) only under test/; .DS_Store (made by Finder) anywhere.
 * SECURITY (pack signatures): the locations are fixed because gen.mjs copies data/ etc. as a whole. If .git, node_modules or
 * *.golden.actual.json were skipped at any depth, a manifest pointing there could swap contents after signing.
 * When changing: only leave out files that gen.mjs never imports or reads (if gen.mjs starts reading one, remove it from here).
 */
export const ExcludedFromContentHash = (rel, isDir) => {
    const parts = rel.split("/")
    const name = parts[parts.length - 1]
    if (parts.length === 1 && (name === ".git" || name === "node_modules")) { return true }
    if (isDir) { return false }
    if (name === ".DS_Store" || rel === SIG_FILE) { return true }
    return parts[0] === "test" && /\.golden\.actual\.json$/.test(name)
}

/**
 * Hash of the pack tree's contents ("sha256:<hex>"). Does not rely on the git tree hash, so it can be computed when shipped as a zip.
 * One line "<sha256 of contents> <relative path, / separated>\n" per file, sorted by the UTF-8 bytes of the relative path, prefixed
 * with a version line, then sha256. Contents are hashed as is, line endings included (the template's .gitattributes stops git from
 * converting them). Empty directories are not included.
 * Throws on symbolic links and anything that is not a regular file: a link can point outside the pack, so the signed scope would be unclear.
 */
export const PackContentHash = dir => {
    const entries = []
    const walk = (abs, rel) => {
        for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
            const r = rel ? `${rel}/${e.name}` : e.name
            if (ExcludedFromContentHash(r, e.isDirectory())) { continue }
            const p = path.join(abs, e.name)
            if (e.isSymbolicLink()) { throw new Error(`${r} is a symbolic link`) }
            if (e.isDirectory()) { walk(p, r); continue }
            if (!e.isFile()) { throw new Error(`${r} is not a regular file`) }
            entries.push({ rel: r, hash: createHash("sha256").update(fs.readFileSync(p)).digest("hex") })
        }
    }
    walk(dir, "")
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.rel, "utf8"), Buffer.from(b.rel, "utf8")))
    const h = createHash("sha256").update(CONTENT_HASH_HEADER)
    for (const e of entries) {
        if (/[\n\r]/.test(e.rel)) { throw new Error(`${JSON.stringify(e.rel)} has a line break in its name`) }
        h.update(`${e.hash} ${e.rel}\n`)
    }
    return `sha256:${h.digest("hex")}`
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const HASH_RE = /^sha256:[0-9a-f]{64}$/
const KID_RE = /^[A-Za-z0-9._-]{1,64}$/
/**
 * ISO 8601 UTC that also parses as a time. ISO_RE alone accepts month 13 or hour 25; Date.parse then returns NaN, every comparison
 * with expires or notAfter is false, and the signature would behave as if it had no expiry.
 */
const isIsoDate = s => typeof s === "string" && ISO_RE.test(s) && Number.isFinite(Date.parse(s))

/** payload JSON, built with a fixed key order. The UTF-8 of this string is what gets signed */
export const SignaturePayloadJson = ({ id, version, contentHash, reviewedAt, expires, kid }) =>
    JSON.stringify({ format: SIG_FORMAT, id, version, contentHash, reviewedAt, expires, kid })

/** Contents of the signature file (a JSON string) */
export const SignatureFileJson = (payloadJson, signatureB64) =>
    JSON.stringify({ format: SIG_FORMAT, payload: Buffer.from(payloadJson, "utf8").toString("base64url"), signature: signatureB64 }, null, 2) + "\n"

/** Reads a signature file. null if the shape is wrong */
export const ParseSignatureFile = text => {
    let raw
    try { raw = JSON.parse(text) } catch { return null }
    if (!raw || typeof raw !== "object" || raw.format !== SIG_FORMAT || typeof raw.payload !== "string" || typeof raw.signature !== "string") { return null }
    if (!B64URL_RE.test(raw.payload) || !B64_RE.test(raw.signature)) { return null }
    const bytes = Buffer.from(raw.payload, "base64url")
    let payload
    try { payload = JSON.parse(bytes.toString("utf8")) } catch { return null }
    if (!payload || typeof payload !== "object" || payload.format !== SIG_FORMAT) { return null }
    for (const k of ["id", "version", "contentHash", "reviewedAt", "expires", "kid"]) { if (typeof payload[k] !== "string") { return null } }
    if (!HASH_RE.test(payload.contentHash) || !isIsoDate(payload.reviewedAt) || !isIsoDate(payload.expires) || !KID_RE.test(payload.kid)) { return null }
    return { payload, payloadBytes: bytes, signature: Buffer.from(raw.signature, "base64") }
}

/** Reads the trust table. Throws if the shape is wrong, which stops the build */
export const ParseTrust = text => {
    const raw = JSON.parse(text)
    if (!raw || typeof raw !== "object" || raw.format !== 1) { throw new Error("trust.json: format must be 1") }
    const keys = raw.keys ?? {}
    if (typeof keys !== "object" || Array.isArray(keys)) { throw new Error("trust.json: keys must be an object") }
    for (const [kid, k] of Object.entries(keys)) {
        if (!KID_RE.test(kid)) { throw new Error(`trust.json: invalid kid ${JSON.stringify(kid)}`) }
        if (typeof k?.x !== "string" || !B64URL_RE.test(k.x) || Buffer.from(k.x, "base64url").length !== 32) { throw new Error(`trust.json: keys.${kid}.x must be a 32-byte Ed25519 public key (base64url)`) }
        if (k.notAfter !== undefined && !isIsoDate(k.notAfter)) { throw new Error(`trust.json: keys.${kid}.notAfter must be an ISO date (UTC)`) }
    }
    const revoked = raw.revoked ?? []
    if (!Array.isArray(revoked)) { throw new Error("trust.json: revoked must be an array") }
    for (const r of revoked) {
        if (typeof r?.id !== "string" || (r.version === undefined && r.contentHash === undefined)) { throw new Error("trust.json: each revoked entry needs id and version or contentHash") }
        if (r.contentHash !== undefined && !HASH_RE.test(r.contentHash)) { throw new Error(`trust.json: revoked ${r.id}: bad contentHash`) }
        if (r.version !== undefined && ParseVersion(r.version) === null) { throw new Error(`trust.json: revoked ${r.id}: version must be a version like 1.2.3`) }
    }
    const minimumVersions = raw.minimumVersions ?? {}
    if (typeof minimumVersions !== "object" || Array.isArray(minimumVersions)) { throw new Error("trust.json: minimumVersions must be an object") }
    for (const [id, v] of Object.entries(minimumVersions)) {
        if (ParseVersion(v) === null) { throw new Error(`trust.json: minimumVersions.${id} must be a version like 1.2.3`) }
    }
    return { keys, revoked, minimumVersions }
}

/** "1.2.3" (a leading v and a trailing -pre are allowed). null if unreadable */
export const ParseVersion = v => {
    const m = typeof v === "string" ? /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]+))?$/.exec(v) : null
    return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null } : null
}

/** Negative if a < b. A prerelease comes before the release with the same numbers (prereleases compare as strings, not full semver rules) */
export const CompareVersions = (a, b) => {
    for (let i = 0; i < 3; i++) { if (a.nums[i] !== b.nums[i]) { return a.nums[i] - b.nums[i] } }
    if (a.pre === b.pre) { return 0 }
    if (a.pre === null) { return 1 }
    if (b.pre === null) { return -1 }
    return a.pre < b.pre ? -1 : 1
}

/**
 * Verifies a pack's signature.
 *   { status: "signed", kid, reviewedAt, expires, contentHash }
 *   { status: "unsigned", reason, detail? }
 * reason: none (no signature file), malformed (wrong shape), unknown_key (kid not in the trust table, or the key had expired), bad_signature,
 *   id_mismatch (the signature's id, the manifest's id and the directory name do not all agree), version_mismatch (signature and
 *   manifest versions differ), content_mismatch (contents changed after signing), content_unreadable (symbolic links etc.; the hash
 *   cannot be computed), expired, revoked, below_minimum (older than the minimum version)
 * Order: cheap shape checks -> signature -> contents. Contents are not hashed for a signature that does not verify
 */
export const VerifyPackSignature = ({ dir, manifest, trust, now = new Date() }) => {
    const unsigned = (reason, detail) => ({ status: "unsigned", reason, ...(detail ? { detail } : {}) })
    const sigPath = path.join(dir, SIG_FILE)
    let text
    try {
        const st = fs.lstatSync(sigPath)
        if (!st.isFile()) { return unsigned("malformed", `${SIG_FILE} is not a regular file`) }
        text = fs.readFileSync(sigPath, "utf8")
    } catch {
        return unsigned("none")
    }
    const sig = ParseSignatureFile(text)
    if (!sig) { return unsigned("malformed") }
    const { payload } = sig
    const key = Object.hasOwn(trust.keys, payload.kid) ? trust.keys[payload.kid] : undefined
    if (!key) { return unsigned("unknown_key", payload.kid) }
    let ok = false
    try {
        const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.x }, format: "jwk" })
        ok = sig.signature.length === 64 && cryptoVerify(null, sig.payloadBytes, publicKey, sig.signature)
    } catch { ok = false }
    if (!ok) { return unsigned("bad_signature") }
    // The key's expiry is checked against the signing time (reviewedAt), so signatures made with the previous key stay valid after rotation.
    // Not compared as strings: with and without milliseconds, the string order can be reversed.
    if (key.notAfter && Date.parse(payload.reviewedAt) > Date.parse(key.notAfter)) { return unsigned("unknown_key", `${payload.kid} was not valid at ${payload.reviewedAt}`) }
    const dirName = path.basename(path.resolve(dir))
    if (payload.id !== manifest?.id || payload.id !== dirName) {
        return unsigned("id_mismatch", `signature ${payload.id} / manifest ${String(manifest?.id)} / directory ${dirName}`)
    }
    if (payload.version !== manifest?.version) { return unsigned("version_mismatch", `signature ${payload.version} / manifest ${String(manifest?.version)}`) }
    if (Date.parse(payload.expires) <= now.getTime()) { return unsigned("expired", payload.expires) }
    let contentHash
    try { contentHash = PackContentHash(dir) } catch (e) { return unsigned("content_unreadable", e.message) }
    if (contentHash !== payload.contentHash) { return unsigned("content_mismatch") }
    // Versions are parsed before comparing, so "v1.0.0" and "1.0.0" match (a string comparison would let a revoked version through)
    const signedVersion = ParseVersion(payload.version)
    const sameVersion = r => r.version !== undefined && (signedVersion
        ? CompareVersions(ParseVersion(r.version), signedVersion) === 0
        : r.version === payload.version)
    const hit = trust.revoked.find(r => r.id === payload.id && (sameVersion(r) || r.contentHash === contentHash))
    if (hit) { return unsigned("revoked", hit.reason ?? "") }
    const min = Object.hasOwn(trust.minimumVersions, payload.id) ? trust.minimumVersions[payload.id] : undefined
    if (min !== undefined) {
        const v = ParseVersion(payload.version)
        // An unreadable version does not meet the minimum (fail closed)
        if (!v || CompareVersions(v, ParseVersion(min)) < 0) { return unsigned("below_minimum", `${payload.version} < ${min}`) }
    }
    return { status: "signed", kid: payload.kid, reviewedAt: payload.reviewedAt, expires: payload.expires, contentHash }
}

/**
 * Whether to admit a pack (gen.mjs). result is the VerifyPackSignature result.
 *   signed -> admit
 *   unsigned, and the id is in KAZAMAP_PLUGINS_UNSIGNED -> admit (allowed: "named")
 *   unsigned, and the trust table has no keys (before the official key exists) -> admit (allowed: "no_keys"; with a warning)
 *   anything else -> do not admit
 * SECURITY (pack signatures): only a pack's own id can be named. A bundling pack's id does not count, and there is no way to allow all.
 */
export const DecidePackAdmission = (result, { id, namedUnsigned, trust }) => {
    if (result.status === "signed") { return { admit: true, review: result } }
    if (namedUnsigned.includes(id)) { return { admit: true, review: { ...result, allowed: "named" } } }
    if (Object.keys(trust.keys).length === 0) { return { admit: true, review: { ...result, allowed: "no_keys" } } }
    return { admit: false, review: result }
}
