import crypto from "node:crypto"
import { Eval } from "kazamap-shared/helpers/redis"

/**
 * TOTP (RFC 6238) building blocks, used for local-admin two-factor authentication.
 *
 * - Fixed to HMAC-SHA1, 6 digits, 30 seconds (a combination every authenticator app reads; not configurable).
 * - The secret is 20 random bytes in base32 (RFC 4648, no padding).
 * - Verification allows one step before and after (+-30 seconds).
 * - Written with node:crypto without extra dependencies (the RFC 6238 appendix B and RFC 4648 test vectors are in the golden totp.ts).
 *
 * SECURITY (authentication, MFA):
 * - Codes are compared with timingSafeEqual (after equalizing lengths).
 * - Steps that passed are remembered in Redis, and codes of the same or an earlier step no longer pass (ClaimTotpStep; RFC 6238 5.2).
 */

export const TOTP_DIGITS = 6
export const TOTP_PERIOD_SEC = 30
/** Number of steps allowed before and after */
export const TOTP_WINDOW = 1

const SECRET_BYTES = 20
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
const USED_KEY_PREFIX = "totp_used:"

/** Encodes base32 (RFC 4648, no padding) */
export const Base32Encode = (buf: Buffer): string => {
    let bits = 0
    let value = 0
    let out = ""
    for (const byte of buf) {
        value = (value << 8) | byte
        bits += 8
        while (bits >= 5) {
            out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
            bits -= 5
        }
    }
    if (bits > 0) { out += BASE32_ALPHABET[(value << (5 - bits)) & 31] }
    return out
}

/** Decodes base32 (lower case, spaces and `=` allowed). null if other characters appear */
export const Base32Decode = (text: string): Buffer | null => {
    const clean = text.replace(/[\s=]/g, "").toUpperCase()
    const bytes: number[] = []
    let bits = 0
    let value = 0
    for (const ch of clean) {
        const idx = BASE32_ALPHABET.indexOf(ch)
        if (idx < 0) { return null }
        value = (value << 5) | idx
        bits += 5
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 255)
            bits -= 8
        }
    }
    return Buffer.from(bytes)
}

/** A new secret (base32) */
export const GenerateTotpSecret = (): string => Base32Encode(crypto.randomBytes(SECRET_BYTES))

/** The step number for a time */
export const TotpStepOf = (nowMs: number = Date.now()): number => Math.floor(nowMs / 1000 / TOTP_PERIOD_SEC)

/** The code for a step (HOTP of RFC 4226; digits can be changed to check test vectors) */
export const TotpCode = (key: Buffer, step: number, digits: number = TOTP_DIGITS): string => {
    const counter = Buffer.alloc(8)
    counter.writeBigUInt64BE(BigInt(step))
    const hmac = crypto.createHmac("sha1", key).update(counter).digest()
    const offset = hmac[hmac.length - 1] & 0x0f
    const bin = hmac.readUInt32BE(offset) & 0x7fffffff
    return String(bin % 10 ** digits).padStart(digits, "0")
}

/** Whether it has the shape of a 6-digit code (also used to tell it from recovery codes) */
export const IsTotpCodeShape = (code: string): boolean => new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(code)

/**
 * Verifies a code. Returns the matching step number, or null.
 * Every step in the window is computed and compared, so the time taken does not depend on which one matched.
 */
export const VerifyTotp = (secret: string, code: string, nowMs: number = Date.now()): number | null => {
    const key = Base32Decode(secret)
    if (!key?.length || !IsTotpCodeShape(code)) { return null }
    const given = Buffer.from(code)
    const current = TotpStepOf(nowMs)
    let matched: number | null = null
    for (let d = -TOTP_WINDOW; d <= TOTP_WINDOW; d++) {
        if (crypto.timingSafeEqual(Buffer.from(TotpCode(key, current + d)), given)) { matched = current + d }
    }
    return matched
}

// Replaces only when later than the remembered step (one script, so the same code arriving twice at once passes only once)
const CLAIM_STEP_SCRIPT = `
local used = tonumber(redis.call('GET', KEYS[1]) or '-1')
if tonumber(ARGV[1]) <= used then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1`

/**
 * Remembers a step that passed. false if a code of this step (or a later one) already passed (reuse of the same code).
 * Kept until the allowed window has passed (after that VerifyTotp rejects it anyway).
 */
export const ClaimTotpStep = async (uid: string, step: number): Promise<boolean> =>
    Number(await Eval(CLAIM_STEP_SCRIPT, [USED_KEY_PREFIX + uid], [step, TOTP_PERIOD_SEC * (TOTP_WINDOW * 2 + 1)])) === 1

/**
 * URL for authenticator apps (Key Uri Format). issuer is kazamap, the label `<username>@<host>`, so several environments in the same
 * app can be told apart.
 */
export const TotpUri = (secret: string, username: string, host: string | undefined, issuer = "kazamap"): string => {
    const account = host ? `${username}@${host}` : username
    const query = new URLSearchParams({ secret, issuer, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD_SEC) })
    return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?${query.toString()}`
}
