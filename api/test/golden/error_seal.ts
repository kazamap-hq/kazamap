// Golden test for the part that wraps error reports (shared/helpers/error_seal.ts). Security critical.
//
// - Seal -> open round trip; the nonce and ciphertext change every time; no plaintext appears in the envelope
// - Cannot be opened: a key id mismatch (opening with another key), tampered AAD (swapping kid or v), tampered ciphertext
// - Envelope shape (unknown fields, version, base64url shape, length) and the size limit (up to 32 KiB can be sealed; more throws; the envelope JSON limit)
// - The public key must be RSA 3072 bits only (2048, EC, private keys and garbage are rejected)
// - Same shape as the routing KMS (RSAES_OAEP_SHA_256): opens with OAEP SHA-256 (MGF1 also SHA-256)
//
//   cd api && npx tsx test/golden/error_seal.ts
//
// No DB or Redis (part of golden:common). The key is generated every time, so the key id itself is not printed in the golden

import { constants, generateKeyPairSync, KeyObject, privateDecrypt } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import {
    ERROR_REPORT_ENVELOPE_MAX_BYTES, ERROR_REPORT_SEAL_PLAIN_MAX_BYTES, ErrorReportEnvelope, ErrorReportEnvelopeOf, ErrorReportKeyIdOf, ErrorReportKeyUnwrap,
    OpenErrorReport, ParseErrorReportPublicKey, SealErrorReport,
} from "kazamap-shared/helpers/error_seal"
import { ERROR_REPORT_MAX_BYTES } from "kazamap-shared/types/error_report"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "error_seal.golden.json")

const rsa = (bits: number) => generateKeyPairSync("rsa", { modulusLength: bits, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } })
const A = rsa(3072)
const B = rsa(3072)
const keyA = ParseErrorReportPublicKey(A.publicKey)!
const keyB = ParseErrorReportPublicKey(B.publicKey)!
const kidA = ErrorReportKeyIdOf(keyA)
const kidB = ErrorReportKeyIdOf(keyB)

/** Stands in for KMS Decrypt (picks the key by kid; an unknown kid throws) */
const unwrapWith = (keys: Record<string, string>): ErrorReportKeyUnwrap => async (kid, encKey) => {
    const pem = keys[kid]
    if (!pem) { throw new Error("unknown_kid") }
    return privateDecrypt({ key: pem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, encKey)
}
const unwrapA = unwrapWith({ [kidA]: A.privateKey })

const opened = async (e: unknown, unwrap = unwrapA): Promise<string> => {
    try { return `ok:${await OpenErrorReport(e as ErrorReportEnvelope, unwrap)}` } catch (err) { return `error:${(err as Error).message}` }
}
const thrown = (f: () => unknown): string => { try { f(); return "ok" } catch (e) { return `error:${(e as Error).message}` } }

const MARK = "GOLDEN-PLAIN-山田-0001"
const plain = JSON.stringify({ schema: 2, message: MARK, install: "0123456789abcdef" })
const e1 = SealErrorReport(plain, keyA)
const e2 = SealErrorReport(plain, keyA)

// Change one character (staying in base64url shape)
const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1)

const result: Record<string, unknown> = {}

result["1 round trip"] = {
    "opens": (await opened(e1)) === `ok:${plain}`,
    "envelope fields": Object.keys(e1),
    "v": e1.v,
    "kid is the public key id (16 hex digits)": e1.kid === kidA && /^[0-9a-f]{16}$/.test(e1.kid),
    "a different key gives a different kid": kidA !== kidB,
    "the same kid after parsing the PEM again": ErrorReportKeyIdOf(ParseErrorReportPublicKey(A.publicKey)!) === kidA,
    "length of enc_key (384 bytes)": Buffer.from(e1.enc_key, "base64url").length,
    "length of nonce (12 bytes)": Buffer.from(e1.nonce, "base64url").length,
    "ciphertext = plaintext + 16-byte tag": Buffer.from(e1.ct, "base64url").length - Buffer.byteLength(plain),
    "nonce changes every time": e1.nonce !== e2.nonce,
    "enc_key and ciphertext change every time": e1.enc_key !== e2.enc_key && e1.ct !== e2.ct,
    "no plaintext in the envelope": !JSON.stringify(e1).includes(MARK) && !JSON.stringify(e1).includes("schema") && !JSON.stringify(e1).includes("install"),
    "passes the envelope shape check": !!ErrorReportEnvelopeOf(JSON.parse(JSON.stringify(e1))),
}

result["2 cannot open"] = {
    "unknown kid (the key id does not match)": await opened(e1, unwrapWith({ [kidB]: B.privateKey })),
    "KMS unreachable (stays unavailable; the classification is kept)": await opened(e1, async () => { throw new Error("unavailable") }),
    "other KMS failure (the text is not shown)": await opened(e1, async () => { throw new Error("InvalidCiphertextException: secret detail") }),
    "kid replaced with B's (tries to open with B's key)": await opened({ ...e1, kid: kidB }, unwrapWith({ [kidA]: A.privateKey, [kidB]: B.privateKey })),
    "kid replaced (opened with A's key = different AAD)": await opened({ ...e1, kid: kidB }, unwrapWith({ [kidB]: A.privateKey })),
    "v set to 2 (rejected by shape)": await opened({ ...e1, v: 2 }),
    "ciphertext rewritten": await opened({ ...e1, ct: flip(e1.ct, 5) }),
    "tag rewritten": await opened({ ...e1, ct: flip(e1.ct, e1.ct.length - 3) }),
    "nonce rewritten": await opened({ ...e1, nonce: flip(e1.nonce, 2) }),
    "enc_key rewritten": await opened({ ...e1, enc_key: flip(e1.enc_key, 10) }),
    "enc_key replaced with another envelope's": await opened({ ...e1, enc_key: e2.enc_key }),
    "sealed with B's key but with A's id": await opened({ ...SealErrorReport(plain, keyB), kid: kidA }),
}

// 20 bytes = 27 characters, and the low 2 bits of the last character are unused. Setting them still reads, but writing back gives a different character
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
const nonCanonical = (b: Buffer) => {
    const s = b.toString("base64url")
    return s.slice(0, -1) + B64URL[B64URL.indexOf(s.at(-1)!) ^ 1]
}
const shape = (e: unknown) => ErrorReportEnvelopeOf(e) ? "ok" : "rejected"
const maxPlain = "x".repeat(ERROR_REPORT_SEAL_PLAIN_MAX_BYTES)
const maxEnvelope = SealErrorReport(maxPlain, keyA)
result["3 envelope shape"] = {
    "unknown field": shape({ ...e1, schema: 2 }),
    "missing fields": shape({ v: e1.v, kid: e1.kid, enc_key: e1.enc_key, nonce: e1.nonce }),
    "v is a string": shape({ ...e1, v: "1" }),
    "kid is upper case": shape({ ...e1, kid: e1.kid.toUpperCase().replace(/[0-9]/g, "A") }),
    "kid has 15 digits": shape({ ...e1, kid: e1.kid.slice(1) }),
    // Base64 of a random nonce may not contain + or / (about 60% of the time; then it passes as base64url), so always use a value that contains + and /
    "+ and = of base64": shape({ ...e1, nonce: Buffer.alloc(12, 0xfb).toString("base64") }),
    "base64url that does not round-trip (the spare bits are not 0)": shape({ ...e1, ct: nonCanonical(Buffer.alloc(20, 7)) }),
    "enc_key is 256 bytes (RSA 2048)": shape({ ...e1, enc_key: Buffer.alloc(256, 1).toString("base64url") }),
    "nonce is 16 bytes": shape({ ...e1, nonce: Buffer.alloc(16, 1).toString("base64url") }),
    "ciphertext is only the tag": shape({ ...e1, ct: Buffer.alloc(16, 1).toString("base64url") }),
    "ciphertext is the limit + 1": shape({ ...e1, ct: Buffer.alloc(ERROR_REPORT_SEAL_PLAIN_MAX_BYTES + 17, 1).toString("base64url") }),
    "array": shape([e1]),
    "null": shape(null),
}

result["4 size"] = {
    "the sealable limit equals ERROR_REPORT_MAX_BYTES": ERROR_REPORT_SEAL_PLAIN_MAX_BYTES === ERROR_REPORT_MAX_BYTES,
    "exactly the limit can be sealed and opened": (await opened(maxEnvelope)) === `ok:${maxPlain}`,
    "limit + 1 throws (the contents are not shown)": thrown(() => SealErrorReport(maxPlain + "y", keyA)),
    "Japanese is counted in UTF-8 bytes": thrown(() => SealErrorReport("あ".repeat(Math.floor(ERROR_REPORT_SEAL_PLAIN_MAX_BYTES / 3) + 1), keyA)),
    "JSON size of the envelope at the limit = ERROR_REPORT_ENVELOPE_MAX_BYTES": Buffer.byteLength(JSON.stringify(maxEnvelope)) === ERROR_REPORT_ENVELOPE_MAX_BYTES,
    "ERROR_REPORT_ENVELOPE_MAX_BYTES": ERROR_REPORT_ENVELOPE_MAX_BYTES,
}

const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } })
const parsed = (pem: unknown) => ParseErrorReportPublicKey(pem) instanceof KeyObject ? "ok" : "rejected"
result["5 public key"] = {
    "RSA 3072": parsed(A.publicKey),
    "RSA 2048": parsed(rsa(2048).publicKey),
    "RSA 4096": parsed(rsa(4096).publicKey),
    "EC P-256": parsed(ec.publicKey),
    "PEM of a private key": parsed(A.privateKey),
    "surrounding whitespace and newlines are accepted": parsed(`\n  ${A.publicKey}\n`),
    "corrupt the PEM contents": parsed(A.publicKey.replace(/[A-Za-z]{8}/, "AAAAAAAA")),
    "not a string": parsed(123),
    "empty": parsed(""),
}

compareGolden(GOLDEN_PATH, result)
