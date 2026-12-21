import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, KeyObject, sign as cryptoSign, verify as cryptoVerify } from "node:crypto"

// Tile tokens: permission to serve tiles of a private layer in strict mode. The API signs them and tile-server verifies them.
// The API and tile-server share this one implementation (like safe_fetch, never two copies). It depends on Node's crypto,
// so the web UI must not import it.
//
// SECURITY (authorization):
// - Keys are Ed25519 (asymmetric). The API signs with the private key (TILE_SIGN_KEY); tile-server only verifies with public keys
//   (TILE_VERIFY_KEYS, may be several). A leaked tile-server cannot create tokens.
// - Format: kzt1.<b64url(payload JSON)>.<b64url(64-byte signature)>. The ASCII of "kzt1.<payload>" is signed, so the version
//   prefix is covered by the signature.
// - payload is { l: layer_id, s?: tenant (omitted for default), exp: unix seconds, kid }. No other fields are accepted.
//   "Who" is not included: the API decides whether the user may view the layer before issuing.
// - kid is the first 16 hex digits of the SHA-256 of the public key (SPKI DER), the same rule as error_seal. It follows from the key,
//   so the configured kid and key cannot disagree. For rotation, tile-server accepts old and new public keys side by side;
//   drop the old one when done.
// - exp is aligned to time-bucket boundaries (ExpiryOf). Users viewing the same layer within one bucket get the same token,
//   hence the same URL, so a CDN can share it. Ed25519 signatures are deterministic (RFC 8032), so the same payload gives the same token.
// - Verification order: shape -> kid -> signature -> layer_id -> tenant -> expiry. Payload values are not trusted before the
//   signature is checked (only their shape is looked at).
// - Only canonical base64url is accepted, so another spelling of the same bytes cannot become another URL (another cache entry).
// When changing: keep the signature check before any use of payload values, and keep extra fields rejected.

export const TILE_TOKEN_PREFIX = "kzt1"

/** Default and range of the bucket length (seconds). A token's remaining lifetime is 1 to 2 buckets (ExpiryOf) */
export const TILE_TOKEN_BUCKET_SECONDS_DEFAULT = 600
export const TILE_TOKEN_BUCKET_SECONDS_MIN = 60
export const TILE_TOKEN_BUCKET_SECONDS_MAX = 3600

/**
 * How far ahead an exp may be at verification (seconds): a token made with the longest bucket (2x) plus clock skew.
 * An exp beyond this is rejected even with a valid signature, so a misconfigured API cannot spread long-lived tokens.
 */
const CLOCK_SKEW_SECONDS = 300
export const TILE_TOKEN_MAX_LIFETIME_SECONDS = TILE_TOKEN_BUCKET_SECONDS_MAX * 2 + CLOCK_SKEW_SECONDS

/** Maximum token length (a payload is about 100 bytes). Longer strings are not parsed */
const TOKEN_MAX_LENGTH = 512
const SIGNATURE_BYTES = 64
const RAW_PUBLIC_KEY_BYTES = 32
const KID_RE = /^[0-9a-f]{16}$/
const B64URL_RE = /^[A-Za-z0-9_-]+$/
/** Maximum length of layer_id and tenant names (40, as in tile-server's LAYER_ID_PATTERN and tenant names) */
const NAME_MAX_LENGTH = 40

/**
 * Prefix of l in tokens for map images (`GET /maps/<public_id>/...`, `/pmtiles/_maps/<public_id>/...`).
 * `:` never appears in a layer_id (`[A-Za-z0-9_-]`), so a layer token can never pass as a map token or the other way round.
 */
export const TILE_TOKEN_MAP_PREFIX = "map:"

/** l of a token for map images (`map:<public_id>`) */
export const TileTokenMapSubject = (publicId: string): string => `${TILE_TOKEN_MAP_PREFIX}${publicId}`

/** SPKI DER prefix of Ed25519 (followed by the 32-byte public key; RFC 8410) */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")

/** Signing key (held by the API) */
export interface TileSignKey {
    privateKey: KeyObject
    kid: string
}

/** Verification keys (held by tile-server; kid -> public key) */
export type TileVerifyKeys = ReadonlyMap<string, KeyObject>

/** Why verification failed. For logs only; the response to the user carries just 403 and a reason */
export type TileTokenFailure = "malformed" | "unknown_kid" | "bad_signature" | "wrong_layer" | "wrong_tenant" | "expired" | "too_long"

export type TileTokenVerdict = { ok: true, exp: number } | { ok: false, reason: TileTokenFailure }

/** State of a key from env. off: not set (no tile token check). invalid: set but unreadable */
export type TileKeyState<T> = { state: "off" } | { state: "on", value: T } | { state: "invalid", error: string }

const nowSeconds = () => Math.floor(Date.now() / 1000)

const isB64url = (s: string) => B64URL_RE.test(s) && Buffer.from(s, "base64url").toString("base64url") === s

const isEd25519 = (key: KeyObject) => key.asymmetricKeyType === "ed25519"

/** Public key id: the first 16 hex digits of the SHA-256 of the SPKI DER */
export const TileTokenKeyIdOf = (publicKey: KeyObject): string =>
    createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16)

/**
 * Checks the bucket length (an integer from MIN to MAX). Throws otherwise (used at API startup and when checking settings).
 */
export const CheckTileTokenBucketSeconds = (seconds: number): number => {
    if (!Number.isInteger(seconds) || seconds < TILE_TOKEN_BUCKET_SECONDS_MIN || seconds > TILE_TOKEN_BUCKET_SECONDS_MAX) {
        throw new Error(`tile token bucket must be an integer from ${TILE_TOKEN_BUCKET_SECONDS_MIN} to ${TILE_TOKEN_BUCKET_SECONDS_MAX} seconds: ${seconds}`)
    }
    return seconds
}

/**
 * A token's exp (unix seconds): the start of the current bucket plus two buckets, so 1 to 2 buckets remain.
 * Within one bucket everyone gets the same value, so a CDN can share the URL.
 */
export const TileTokenExpiryOf = (now: number, bucketSeconds: number): number => {
    const b = CheckTileTokenBucketSeconds(bucketSeconds)
    return Math.floor(now / b) * b + b * 2
}

/** Picks out PEM blocks (-----BEGIN ...----- to -----END ...-----) */
const PEM_BLOCK_RE = /-----BEGIN ([A-Z ]+)-----[\s\S]*?-----END \1-----/g

/**
 * Reads the signing key (TILE_SIGN_KEY): a PKCS#8 PEM, or its DER in base64 on one line (what kazamap tile-token keygen prints).
 * Ed25519 only.
 */
export const ParseTileSignKey = (text: string): TileSignKey => {
    const t = text.trim()
    let privateKey: KeyObject
    try {
        privateKey = t.startsWith("-----BEGIN")
            ? createPrivateKey({ key: t, format: "pem" })
            : createPrivateKey({ key: Buffer.from(t, "base64"), format: "der", type: "pkcs8" })
    } catch {
        throw new Error("TILE_SIGN_KEY is not a private key (PKCS#8 PEM, or its DER in base64)")
    }
    if (!isEd25519(privateKey)) { throw new Error(`TILE_SIGN_KEY must be an Ed25519 key (got ${privateKey.asymmetricKeyType})`) }
    return { privateKey, kid: TileTokenKeyIdOf(createPublicKey(privateKey)) }
}

/** One public key: SPKI PEM, SPKI DER in base64, or the raw 32 bytes in base64 */
const parsePublicKey = (entry: string): KeyObject => {
    if (entry.startsWith("-----BEGIN")) {
        if (/PRIVATE KEY-----/.test(entry)) { throw new Error("TILE_VERIFY_KEYS has a private key; put only public keys on the tile-server") }
        return createPublicKey({ key: entry, format: "pem" })
    }
    const der = Buffer.from(entry, "base64")
    if (der.toString("base64").replace(/=+$/, "") !== entry.replace(/=+$/, "")) { throw new Error("TILE_VERIFY_KEYS has an entry that is not base64") }
    return createPublicKey({ key: der.length === RAW_PUBLIC_KEY_BYTES ? Buffer.concat([ED25519_SPKI_PREFIX, der]) : der, format: "der", type: "spki" })
}

/**
 * Reads the verification keys (TILE_VERIFY_KEYS): PEM blocks one after another, or base64 separated by commas, spaces or newlines
 * (list old and new keys during rotation).
 * If any entry is unreadable the whole value is an error, so a configuration mistake is never silently run with only part of the keys.
 */
export const ParseTileVerifyKeys = (text: string): TileVerifyKeys => {
    const t = text.trim()
    const entries = t.startsWith("-----BEGIN") ? [...t.matchAll(PEM_BLOCK_RE)].map(m => m[0]) : t.split(/[\s,]+/).filter(Boolean)
    if (!entries.length) { throw new Error("TILE_VERIFY_KEYS has no keys") }
    if (t.startsWith("-----BEGIN") && t.replace(PEM_BLOCK_RE, "").trim()) { throw new Error("TILE_VERIFY_KEYS has text outside the PEM blocks") }
    const keys = new Map<string, KeyObject>()
    for (const entry of entries) {
        let key: KeyObject
        try {
            key = parsePublicKey(entry)
        } catch (e) {
            throw new Error((e as Error).message.startsWith("TILE_VERIFY_KEYS") ? (e as Error).message : "TILE_VERIFY_KEYS has an entry that is not a public key")
        }
        if (!isEd25519(key)) { throw new Error(`TILE_VERIFY_KEYS must have Ed25519 keys only (got ${key.asymmetricKeyType})`) }
        keys.set(TileTokenKeyIdOf(key), key)
    }
    return keys
}

/**
 * Creates a key pair (kazamap tile-token keygen). Both are DER in base64 on one line, easy to put in env.
 * signKey (PKCS#8) goes to the API's TILE_SIGN_KEY; verifyKey (SPKI) goes to tile-server's TILE_VERIFY_KEYS.
 */
export const GenerateTileTokenKeyPair = (): { signKey: string, verifyKey: string, kid: string } => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    return {
        signKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
        verifyKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        kid: TileTokenKeyIdOf(publicKey),
    }
}

/**
 * Key state from an env value. Empty or whitespace only is off. Unreadable is invalid,
 * and callers must not treat invalid as "not set" (that would turn the check off).
 */
export const TileKeyStateOf = <T>(raw: string | undefined, parse: (text: string) => T): TileKeyState<T> => {
    if (!raw?.trim()) { return { state: "off" } }
    try {
        return { state: "on", value: parse(raw) }
    } catch (e) {
        return { state: "invalid", error: (e as Error).message }
    }
}

const signingInput = (payloadB64: string) => Buffer.from(`${TILE_TOKEN_PREFIX}.${payloadB64}`, "ascii")

const validName = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= NAME_MAX_LENGTH

/** l: a layer_id or `map:<public_id>` */
const validSubject = (v: unknown): v is string =>
    typeof v === "string" && validName(v.startsWith(TILE_TOKEN_MAP_PREFIX) ? v.slice(TILE_TOKEN_MAP_PREFIX.length) : v)

/**
 * Creates a token (API). SECURITY (authorization): give it only to users who passed the share/view check for that layer or map.
 * layerId is a layer_id or a map's `map:<public_id>` (TileTokenMapSubject).
 * tenant is the tenant name in servers.yaml; null for default (s is left out of the payload).
 * The field order is fixed (l, s, exp, kid), so the same input in the same bucket gives the same string.
 */
export const SignTileToken = (p: { layerId: string, tenant: string | null, key: TileSignKey, bucketSeconds: number, now?: number }): string => {
    if (!validSubject(p.layerId)) { throw new Error("invalid layer id for a tile token") }
    if (p.tenant !== null && !validName(p.tenant)) { throw new Error("invalid tenant for a tile token") }
    const exp = TileTokenExpiryOf(p.now ?? nowSeconds(), p.bucketSeconds)
    const payload = p.tenant === null ? { l: p.layerId, exp, kid: p.key.kid } : { l: p.layerId, s: p.tenant, exp, kid: p.key.kid }
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
    const sig = cryptoSign(null, signingInput(payloadB64), p.key.privateKey)
    return `${TILE_TOKEN_PREFIX}.${payloadB64}.${sig.toString("base64url")}`
}

interface TilePayload {
    l: string
    s?: string
    exp: number
    kid: string
}

/** Shape of a payload (set of fields and their types). The values are compared only after the signature is checked */
const payloadOf = (payloadB64: string): TilePayload | null => {
    let v: unknown
    try {
        v = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"))
    } catch {
        return null
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) { return null }
    const o = v as Record<string, unknown>
    if (!Object.keys(o).every(k => ["l", "s", "exp", "kid"].includes(k))) { return null }
    if (!validSubject(o.l) || ("s" in o && !validName(o.s))) { return null }
    if (!Number.isSafeInteger(o.exp) || (o.exp as number) <= 0) { return null }
    if (typeof o.kid !== "string" || !KID_RE.test(o.kid)) { return null }
    return o as unknown as TilePayload
}

/**
 * Verifies a token (tile-server, before serving /tiles, /pmtiles and /maps). layerId is the one in the request path
 * (`map:<public_id>` for maps); tenant is the current tenant (null for default).
 * It passes only when: the shape is valid, kid is known, the signature is valid, l equals layerId, s equals the tenant
 * (no s for default), and now <= exp <= now + the maximum lifetime.
 */
export const VerifyTileToken = (token: string, p: { layerId: string, tenant: string | null, keys: TileVerifyKeys, now?: number }): TileTokenVerdict => {
    const fail = (reason: TileTokenFailure): TileTokenVerdict => ({ ok: false, reason })
    if (typeof token !== "string" || token.length > TOKEN_MAX_LENGTH) { return fail("malformed") }
    const parts = token.split(".")
    if (parts.length !== 3 || parts[0] !== TILE_TOKEN_PREFIX || !isB64url(parts[1]) || !isB64url(parts[2])) { return fail("malformed") }
    const sig = Buffer.from(parts[2], "base64url")
    if (sig.length !== SIGNATURE_BYTES) { return fail("malformed") }
    const payload = payloadOf(parts[1])
    if (!payload) { return fail("malformed") }
    const key = p.keys.get(payload.kid)
    if (!key) { return fail("unknown_kid") }
    let valid = false
    try {
        valid = cryptoVerify(null, signingInput(parts[1]), key, sig)
    } catch {
        valid = false
    }
    if (!valid) { return fail("bad_signature") }
    if (payload.l !== p.layerId) { return fail("wrong_layer") }
    if ((payload.s ?? null) !== p.tenant) { return fail("wrong_tenant") }
    const now = p.now ?? nowSeconds()
    if (payload.exp < now) { return fail("expired") }
    if (payload.exp > now + TILE_TOKEN_MAX_LIFETIME_SECONDS) { return fail("too_long") }
    return { ok: true, exp: payload.exp }
}
