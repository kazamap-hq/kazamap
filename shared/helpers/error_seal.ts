// SECURITY (encryption): seals error reports with a public key.
//
// - The receiver (AWS) stores only ciphertext; only the triage role decrypts. The private key never leaves the KMS asymmetric key
//   (RSA_3072). kazamap holds only the public key.
// - Format: each report gets a random AES-256-GCM key that encrypts the contents (the report JSON); that key is wrapped with
//   RSA-OAEP (SHA-256, KMS's RSAES_OAEP_SHA_256).
// - Only the envelope { v, kid, enc_key, nonce, ct } goes out (schema and install are inside the ciphertext). v and kid are in
//   the AAD, so the ciphertext cannot be moved to an envelope of another key or version.
// - kid is the first 16 hex digits of the SHA-256 of the public key (SPKI DER). Triage picks the KMS key by kid, so reports from
//   older kazamap installs stay readable after a key rotation.
// - No outside dependencies (only Node's crypto). This file is copied into the receiver and triage of kazamap-ops
//   (receiver/scripts/sync-vendor.sh), so it must not import other files.
// - "What is shown is what is sent" is kept on the plain text before sealing. Seal right before sending.

import { createCipheriv, createDecipheriv, createHash, createPublicKey, KeyObject, publicEncrypt, randomBytes, constants } from "node:crypto"

export const ERROR_REPORT_ENVELOPE_VERSION = 1
/** Key size (KMS RSA_3072) */
export const ERROR_REPORT_SEAL_RSA_BITS = 3072
/** Maximum contents to seal, in UTF-8 bytes. Same as ERROR_REPORT_MAX_BYTES in types/error_report.ts (checked by the error_seal golden test) */
export const ERROR_REPORT_SEAL_PLAIN_MAX_BYTES = 32 * 1024

const NONCE_BYTES = 12
const TAG_BYTES = 16
const ENC_KEY_BYTES = ERROR_REPORT_SEAL_RSA_BITS / 8
const KID_RE = /^[0-9a-f]{16}$/
const B64URL_RE = /^[A-Za-z0-9_-]+$/

/** The envelope that goes out */
export interface ErrorReportEnvelope {
    v: typeof ERROR_REPORT_ENVELOPE_VERSION
    /** Public key id (16 hex digits) */
    kid: string
    /** AES key wrapped with RSA-OAEP (base64url) */
    enc_key: string
    /** AES-GCM nonce (base64url) */
    nonce: string
    /** Ciphertext + tag (base64url) */
    ct: string
}

const b64urlLen = (bytes: number) => Math.ceil(bytes * 4 / 3)

/** Maximum envelope JSON, in UTF-8 bytes. The receiver does not read a body larger than this */
export const ERROR_REPORT_ENVELOPE_MAX_BYTES =
    JSON.stringify({ v: ERROR_REPORT_ENVELOPE_VERSION, kid: "0".repeat(16), enc_key: "", nonce: "", ct: "" }).length
    + b64urlLen(ENC_KEY_BYTES) + b64urlLen(NONCE_BYTES) + b64urlLen(ERROR_REPORT_SEAL_PLAIN_MAX_BYTES + TAG_BYTES)

const aadOf = (v: number, kid: string) => Buffer.from(`kazamap:error-report:v${v}:${kid}`, "utf8")

/** Reads a PEM public key. Only 3072-bit RSA keys; surrounding whitespace is trimmed. A private key PEM or any other key gives null */
export const ParseErrorReportPublicKey = (pem: unknown): KeyObject | null => {
    if (typeof pem !== "string" || !pem.trim().startsWith("-----BEGIN PUBLIC KEY-----")) { return null }
    try {
        const key = createPublicKey({ key: pem.trim(), format: "pem" })
        return key.asymmetricKeyType === "rsa" && key.asymmetricKeyDetails?.modulusLength === ERROR_REPORT_SEAL_RSA_BITS ? key : null
    } catch {
        return null
    }
}

/** Public key id: the first 16 hex digits of the SHA-256 of the SPKI DER */
export const ErrorReportKeyIdOf = (key: KeyObject): string =>
    createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16)

/** Seals a report. plain is the JSON to send. Throws if it exceeds the limit; the contents never appear in the exception */
export const SealErrorReport = (plain: string, key: KeyObject): ErrorReportEnvelope => {
    const data = Buffer.from(plain, "utf8")
    if (data.length > ERROR_REPORT_SEAL_PLAIN_MAX_BYTES) { throw new Error("error report is too large to seal") }
    const kid = ErrorReportKeyIdOf(key)
    const dataKey = randomBytes(32)
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv("aes-256-gcm", dataKey, nonce)
    cipher.setAAD(aadOf(ERROR_REPORT_ENVELOPE_VERSION, kid))
    const ct = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()])
    const encKey = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, dataKey)
    dataKey.fill(0)
    return { v: ERROR_REPORT_ENVELOPE_VERSION, kid, enc_key: encKey.toString("base64url"), nonce: nonce.toString("base64url"), ct: ct.toString("base64url") }
}

/** Reads base64url. undefined if malformed or if encoding it again does not give the same string (non-canonical) */
const fromB64url = (s: unknown): Buffer | undefined => {
    if (typeof s !== "string" || !B64URL_RE.test(s)) { return undefined }
    const b = Buffer.from(s, "base64url")
    return b.toString("base64url") === s ? b : undefined
}

/**
 * Checks the shape of an envelope without opening it (used by the receiver and triage).
 * undefined for unknown fields or versions, malformed values, and values of the wrong size.
 */
export const ErrorReportEnvelopeOf = (raw: unknown): ErrorReportEnvelope | undefined => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) { return undefined }
    const { v, kid, enc_key, nonce, ct, ...rest } = raw as Record<string, unknown>
    if (Object.keys(rest).length || v !== ERROR_REPORT_ENVELOPE_VERSION || typeof kid !== "string" || !KID_RE.test(kid)) { return undefined }
    if (fromB64url(enc_key)?.length !== ENC_KEY_BYTES || fromB64url(nonce)?.length !== NONCE_BYTES) { return undefined }
    const c = fromB64url(ct)
    if (!c || c.length <= TAG_BYTES || c.length > ERROR_REPORT_SEAL_PLAIN_MAX_BYTES + TAG_BYTES) { return undefined }
    return { v, kid, enc_key: enc_key as string, nonce: nonce as string, ct: ct as string }
}

/**
 * Unwraps the wrapped AES key (KMS Decrypt in triage). Throws unknown_kid when no key matches kid, and unavailable when KMS
 * is temporarily unreachable (a retry may succeed). Any other failure becomes unwrap_failed.
 */
export type ErrorReportKeyUnwrap = (kid: string, encKey: Buffer) => Promise<Buffer>

/**
 * Opens an envelope and returns the contents as a JSON string (used by triage). Throws for a malformed envelope, a wrong key
 * or tampered data. The reason is a short name only (bad_envelope, unknown_kid, unavailable, unwrap_failed, bad_data_key,
 * decrypt_failed); KMS and OpenSSL messages are not exposed.
 */
export const OpenErrorReport = async (envelope: ErrorReportEnvelope, unwrap: ErrorReportKeyUnwrap): Promise<string> => {
    const e = ErrorReportEnvelopeOf(envelope)
    if (!e) { throw new Error("bad_envelope") }
    const dataKey = await unwrap(e.kid, Buffer.from(e.enc_key, "base64url")).catch((err: unknown) => {
        const reason = (err as Error)?.message
        throw new Error(reason === "unknown_kid" || reason === "unavailable" ? reason : "unwrap_failed")
    })
    if (dataKey.length !== 32) { throw new Error("bad_data_key") }
    const ct = Buffer.from(e.ct, "base64url")
    try {
        const decipher = createDecipheriv("aes-256-gcm", dataKey, Buffer.from(e.nonce, "base64url"))
        decipher.setAAD(aadOf(e.v, e.kid))
        decipher.setAuthTag(ct.subarray(ct.length - TAG_BYTES))
        return Buffer.concat([decipher.update(ct.subarray(0, ct.length - TAG_BYTES)), decipher.final()]).toString("utf8")
    } catch {
        throw new Error("decrypt_failed")
    } finally {
        dataKey.fill(0)
    }
}
