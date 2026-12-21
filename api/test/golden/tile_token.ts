// Golden test for signed tokens for private layer tiles (shared/helpers/tile_token.ts). SECURITY (tile token verification): changing the signing or verification must keep every failure case below failing.
//
// - Round trip of sign -> verify. default omits the tenant field; a tenant goes into s.
// - Time buckets: issuing in the same bucket gives the same token (shared by a CDN) and the next bucket changes it. The remaining life is 1 to 2 times the bucket.
// - Verification fails for tampering (payload, signature), expiry, another layer, another tenant, an unknown kid, a swapped kid, an exp too far ahead, and a malformed shape.
// - Key rotation (old and new keys are accepted side by side; once the old one is removed, an old token is unknown_kid).
// - Key loading (PEM, base64, a raw 32 bytes, several keys; a private key, an RSA key, or any unreadable value makes the whole thing an error) and keygen.
// - Tokens for map images (l is map:<public_id>).
//
//   cd api && npx tsx test/golden/tile_token.ts
//
// No DB or Redis is used (it goes into golden:common). Keys are generated every time, so kid and the token strings themselves do not appear in the golden.

import { generateKeyPairSync, sign as cryptoSign } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import {
    CheckTileTokenBucketSeconds, GenerateTileTokenKeyPair, ParseTileSignKey, ParseTileVerifyKeys, SignTileToken, TILE_TOKEN_MAX_LIFETIME_SECONDS,
    TileKeyStateOf, TileSignKey, TileTokenExpiryOf, TileTokenKeyIdOf, TileTokenMapSubject, TileVerifyKeys, VerifyTileToken,
} from "kazamap-shared/helpers/tile_token"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tile_token.golden.json")

const BUCKET = 600
/** 123 seconds from a bucket boundary (1800000000 is a multiple of 600). */
const NOW = 1_800_000_123

const pairA = GenerateTileTokenKeyPair()
const pairB = GenerateTileTokenKeyPair()
const keyA: TileSignKey = ParseTileSignKey(pairA.signKey)
const keyB: TileSignKey = ParseTileSignKey(pairB.signKey)
const verifyA: TileVerifyKeys = ParseTileVerifyKeys(pairA.verifyKey)
const verifyAB: TileVerifyKeys = ParseTileVerifyKeys(`${pairA.verifyKey},${pairB.verifyKey}`)

const sign = (o: { layerId?: string, tenant?: string | null, key?: TileSignKey, now?: number } = {}) =>
    SignTileToken({ layerId: o.layerId ?? "layer_1", tenant: o.tenant === undefined ? null : o.tenant, key: o.key ?? keyA, bucketSeconds: BUCKET, now: o.now ?? NOW })

const verdict = (token: string, o: { layerId?: string, tenant?: string | null, keys?: TileVerifyKeys, now?: number } = {}): string => {
    const v = VerifyTileToken(token, { layerId: o.layerId ?? "layer_1", tenant: o.tenant === undefined ? null : o.tenant, keys: o.keys ?? verifyA, now: o.now ?? NOW })
    return v.ok ? "ok" : v.reason
}

const thrown = (f: () => unknown): string => { try { f(); return "ok" } catch (e) { return `error:${(e as Error).message}` } }

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url")
const payloadOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))
/** Replaces the payload and signs it again with key (to check that shape validation works before the signature, and to make another content with a valid signature). */
const resign = (payload: unknown, key: TileSignKey = keyA) => {
    const p = b64(payload)
    return `kzt1.${p}.${cryptoSign(null, Buffer.from(`kzt1.${p}`, "ascii"), key.privateKey).toString("base64url")}`
}
// Change one character (keeping the base64url shape).
const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1)

const result: Record<string, unknown> = {}

const t1 = sign()
const tTenant = sign({ tenant: "acme" })
result["1 round trip"] = {
    "verification passes": verdict(t1),
    "three segments with kzt1 prefix": t1.split(".").length === 3 && t1.startsWith("kzt1."),
    "default payload fields": Object.keys(payloadOf(t1)),
    "tenant payload fields": Object.keys(payloadOf(tTenant)),
    "tenant's s": payloadOf(tTenant).s,
    "kid is the key's kid": payloadOf(t1).kid === keyA.kid && keyA.kid === pairA.kid,
    "tenant token passes for the tenant": verdict(tTenant, { tenant: "acme" }),
    "exp of the response": VerifyTileToken(t1, { layerId: "layer_1", tenant: null, keys: verifyA, now: NOW }),
}

const start = Math.floor(NOW / BUCKET) * BUCKET
result["2 time buckets"] = {
    "exp (boundary + 2 buckets)": payloadOf(t1).exp,
    "exp is a multiple of the bucket": payloadOf(t1).exp % BUCKET === 0,
    "same token at the start and end of a bucket": sign({ now: start }) === sign({ now: start + BUCKET - 1 }),
    "same token at different times in a bucket": sign({ now: NOW }) === sign({ now: NOW + 400 }),
    "changes in the next bucket": sign({ now: start }) !== sign({ now: start + BUCKET }),
    "a different layer gets a different token": sign({ layerId: "layer_2" }) !== t1,
    "minimum remaining (issued at the end of a bucket)": TileTokenExpiryOf(start + BUCKET - 1, BUCKET) - (start + BUCKET - 1),
    "maximum remaining (issued at the start of a bucket)": TileTokenExpiryOf(start, BUCKET) - start,
    "token issued at the end of a bucket still passes one bucket later": verdict(sign({ now: start + BUCKET - 1 }), { now: start + BUCKET * 2 - 1 }),
    "bucket 60": thrown(() => CheckTileTokenBucketSeconds(60)),
    "bucket 3600": thrown(() => CheckTileTokenBucketSeconds(3600)),
    "bucket 59": thrown(() => CheckTileTokenBucketSeconds(59)),
    "bucket 3601": thrown(() => CheckTileTokenBucketSeconds(3601)),
    "bucket 600.5": thrown(() => CheckTileTokenBucketSeconds(600.5)),
    "bucket NaN": thrown(() => CheckTileTokenBucketSeconds(NaN)),
}

const exp = payloadOf(t1).exp as number
const [, p1, s1] = t1.split(".")
result["3 verification fails"] = {
    "passes exactly at expiry": verdict(t1, { now: exp }),
    "1 second after expiry": verdict(t1, { now: exp + 1 }),
    "another layer": verdict(t1, { layerId: "layer_2" }),
    "default token on a tenant": verdict(t1, { tenant: "acme" }),
    "tenant token on default": verdict(tTenant),
    "tenant token on another tenant": verdict(tTenant, { tenant: "other" }),
    "unknown kid (verified with B's key only)": verdict(t1, { keys: ParseTileVerifyKeys(pairB.verifyKey) }),
    "token made with B's key verified with A only": verdict(sign({ key: keyB })),
    "payload l rewritten (signature unchanged)": verdict(`kzt1.${b64({ ...payloadOf(t1), l: "layer_2" })}.${s1}`, { layerId: "layer_2" }),
    "payload exp extended (signature unchanged)": verdict(`kzt1.${b64({ ...payloadOf(t1), exp: exp + BUCKET })}.${s1}`, { now: exp + 1 }),
    "kid swapped to B (A's signature unchanged)": verdict(`kzt1.${b64({ ...payloadOf(t1), kid: keyB.kid })}.${s1}`, { keys: verifyAB }),
    "change one character of the signature": verdict(`kzt1.${p1}.${flip(s1, 10)}`),
    "change the version prefix (kzt2)": verdict(`kzt2.${p1}.${s1}`),
    "another signature with the version prefix changed too (signed as kzt2 but claiming kzt1)": verdict(`kzt1.${p1}.${cryptoSign(null, Buffer.from(`kzt2.${p1}`, "ascii"), keyA.privateKey).toString("base64url")}`),
    "exp too far ahead (valid signature)": verdict(resign({ l: "layer_1", exp: NOW + TILE_TOKEN_MAX_LIFETIME_SECONDS + 1, kid: keyA.kid })),
    "exp exactly at the limit (valid signature)": verdict(resign({ l: "layer_1", exp: NOW + TILE_TOKEN_MAX_LIFETIME_SECONDS, kid: keyA.kid })),
}

result["4 malformed shapes"] = {
    "empty": verdict(""),
    "2 segments": verdict(`kzt1.${p1}`),
    "4 segments": verdict(`${t1}.x`),
    "with base64 = padding": verdict(`kzt1.${p1}=.${s1}`),
    "non-base64url character": verdict(`kzt1.${p1}.${s1.slice(0, -1)}+`),
    "63-byte signature": verdict(`kzt1.${p1}.${Buffer.from(s1, "base64url").subarray(0, 63).toString("base64url")}`),
    "too long": verdict(`kzt1.${b64({ l: "layer_1", exp, kid: keyA.kid, pad: "x".repeat(600) })}.${s1}`),
    "payload is not JSON": verdict(`kzt1.${Buffer.from("not json").toString("base64url")}.${s1}`),
    "payload is an array": verdict(resign([1, 2])),
    "unknown field (valid signature)": verdict(resign({ ...payloadOf(t1), who: "u1" })),
    "no l (valid signature)": verdict(resign({ exp, kid: keyA.kid })),
    "empty s (valid signature)": verdict(resign({ l: "layer_1", s: "", exp, kid: keyA.kid })),
    "exp is a string (valid signature)": verdict(resign({ l: "layer_1", exp: String(exp), kid: keyA.kid })),
    "exp is fractional (valid signature)": verdict(resign({ l: "layer_1", exp: exp + 0.5, kid: keyA.kid })),
    "wrong kid shape (valid signature)": verdict(resign({ l: "layer_1", exp, kid: "XYZ" })),
    "not a string": verdict(123 as unknown as string),
}

result["5 key rotation"] = {
    "with old and new keys, A's token passes": verdict(t1, { keys: verifyAB }),
    "with old and new keys, B's token passes": verdict(sign({ key: keyB }), { keys: verifyAB }),
    "number of keys loaded": verifyAB.size,
    "A's token after removing old key A": verdict(t1, { keys: ParseTileVerifyKeys(pairB.verifyKey) }),
}

const ed = generateKeyPairSync("ed25519")
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
const edPrivPem = ed.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const edPubPem = ed.publicKey.export({ type: "spki", format: "pem" }).toString()
const edRaw = ed.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64")
const edKid = TileTokenKeyIdOf(ed.publicKey)
const kidsOf = (keys: TileVerifyKeys) => [...keys.keys()].map(k => k === edKid ? "ed" : k === pairA.kid ? "A" : k === pairB.kid ? "B" : "?")
const verifyKeysOf = (text: string): unknown => { try { return kidsOf(ParseTileVerifyKeys(text)) } catch (e) { return `error:${(e as Error).message}` } }
const signKeyOf = (text: string): string => { try { const k = ParseTileSignKey(text); return k.kid === edKid ? "ok:ed" : k.kid === pairA.kid ? "ok:A" : "ok:?" } catch (e) { return `error:${(e as Error).message}` } }

result["6 loading the signing key (TILE_SIGN_KEY)"] = {
    "keygen base64": signKeyOf(pairA.signKey),
    "PEM (PKCS#8)": signKeyOf(edPrivPem),
    "whitespace around PEM": signKeyOf(`\n  ${edPrivPem}\n`),
    "public key PEM": signKeyOf(edPubPem),
    "RSA private key": signKeyOf(rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
    "garbage": signKeyOf("not a key"),
}

result["7 loading the verification keys (TILE_VERIFY_KEYS)"] = {
    "one keygen base64": verifyKeysOf(pairA.verifyKey),
    "two separated by a comma": verifyKeysOf(`${pairA.verifyKey},${pairB.verifyKey}`),
    "two separated by newline and whitespace": verifyKeysOf(`${pairA.verifyKey}\n  ${pairB.verifyKey}\n`),
    "same key twice (merged into one)": verifyKeysOf(`${pairA.verifyKey},${pairA.verifyKey}`),
    "PEM": verifyKeysOf(edPubPem),
    "two PEMs": verifyKeysOf(`${edPubPem}\n${ParseTileVerifyKeys(pairA.verifyKey).get(pairA.kid)!.export({ type: "spki", format: "pem" })}`),
    "raw 32 bytes": verifyKeysOf(edRaw),
    "characters outside the PEM": verifyKeysOf(`${edPubPem}\nextra`),
    "private key PEM": verifyKeysOf(edPrivPem),
    "RSA public key": verifyKeysOf(rsa.publicKey.export({ type: "spki", format: "pem" }).toString()),
    "one is unreadable (the whole input is an error)": verifyKeysOf(`${pairA.verifyKey},AAAA`),
    "not base64": verifyKeysOf(`${pairA.verifyKey},not*base64`),
    "comma only": verifyKeysOf(","),
}

const stateOf = (raw: string | undefined) => {
    const s = TileKeyStateOf(raw, ParseTileVerifyKeys)
    return s.state === "invalid" ? `invalid:${s.error}` : s.state
}
result["8 env state"] = {
    "unset": stateOf(undefined),
    "empty": stateOf(""),
    "whitespace only": stateOf("  \n"),
    "key": stateOf(pairA.verifyKey),
    "unreadable (does not fall back to off)": stateOf("garbage"),
}

// Tokens for map images: l is map:<public_id>. public_id has the same shape as layer_id (up to 40 chars), so it may be longer by the prefix.
const mapSubject = TileTokenMapSubject("m".repeat(40))
const tMap = sign({ layerId: mapSubject })
result["9 map token (l is map:<public_id>)"] = {
    "l": TileTokenMapSubject("pub_1"),
    "round trip with a 40-char public_id": verdict(tMap, { layerId: mapSubject }),
    "a map token does not pass for a layer": verdict(sign({ layerId: TileTokenMapSubject("layer_1") })),
    "a layer token does not pass for a map": verdict(t1, { layerId: TileTokenMapSubject("layer_1") }),
    "a 41-char public_id cannot be made": thrown(() => sign({ layerId: TileTokenMapSubject("m".repeat(41)) })),
    "44 chars without the prefix cannot be made": thrown(() => sign({ layerId: "m".repeat(44) })),
    "an empty public_id cannot be made": thrown(() => sign({ layerId: TileTokenMapSubject("") })),
}

compareGolden(GOLDEN_PATH, result)
