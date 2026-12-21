import crypto from "node:crypto"

/**
 * Password hashing and verification, plus helpers for temporary passwords and password subjects.
 *
 * Hashing uses Node's built-in scrypt (a memory-hard KDF). The design calls for argon2id, but argon2 is a native module and does not
 * fit the single esbuild bundle (without --packages=external), so scrypt, which needs no extra dependency, is used. Callers depend only
 * on the string interface of hashPassword / verifyPassword, so switching to argon2 later means replacing this module only (the stored
 * format includes the algorithm id, so existing hashes can coexist).
 */

const ALGO = "scrypt"
const SCRYPT_N = 16384 // CPU/memory cost (2^14)
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_LEN = 64
const SALT_LEN = 16

const scryptAsync = (password: crypto.BinaryLike, salt: crypto.BinaryLike, keylen: number, options: crypto.ScryptOptions): Promise<Buffer> =>
    new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, keylen, options, (err, derived) => (err ? reject(err) : resolve(derived)))
    })

/**
 * Hashes a password and returns a self-describing string.
 * Format: `scrypt$N$r$p$<salt(base64)>$<hash(base64)>`
 * The parameters are included, so existing hashes still verify after the cost is changed.
 */
export const hashPassword = async (password: string): Promise<string> => {
    const salt = crypto.randomBytes(SALT_LEN)
    const derived = await scryptAsync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
    return [ALGO, SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString("base64"), derived.toString("base64")].join("$")
}

/** Checks a plaintext password against a string from hashPassword (constant-time comparison) */
export const verifyPassword = async (password: string, stored: string): Promise<boolean> => {
    const parts = stored.split("$")
    if (parts.length !== 6 || parts[0] !== ALGO) { return false }

    const N = Number(parts[1])
    const r = Number(parts[2])
    const p = Number(parts[3])
    const salt = Buffer.from(parts[4], "base64")
    const expected = Buffer.from(parts[5], "base64")
    if (!N || !r || !p || salt.length === 0 || expected.length === 0) { return false }

    const derived = await scryptAsync(password, salt, expected.length, { N, r, p })
    return crypto.timingSafeEqual(derived, expected)
}

let dummyHash: Promise<string> | undefined

/**
 * Even without a stored hash, computes as much with a dummy hash before returning false.
 * SECURITY (authentication): returning quickly only for unknown users would reveal through the response time whether an account
 * exists (account enumeration).
 */
export const verifyPasswordOrDummy = async (password: string, stored: string | null | undefined): Promise<boolean> => {
    if (stored) { return verifyPassword(password, stored) }
    dummyHash ??= hashPassword(crypto.randomBytes(16).toString("hex"))
    await verifyPassword(password, await dummyHash)
    return false
}

/** Characters for temporary passwords (without the easily confused 0 O 1 l I; only symbols that survive copying) */
const TEMP_CHARSETS = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "-_!#%+="]
/** Minimum length of a temporary password (the policy's min_length if longer) */
const TEMP_MIN_LENGTH = 16

/**
 * Temporary password used when an admin creates a user. It always contains an upper-case letter, a lower-case letter, a digit and a
 * symbol, so it passes whatever policy auth.yaml has. Length is max(16, min_length). Uses crypto.randomInt (unbiased).
 */
export const GenerateTempPassword = (minLength = 0): string => {
    const length = Math.max(TEMP_MIN_LENGTH, minLength)
    const all = TEMP_CHARSETS.join("")
    const chars = TEMP_CHARSETS.map(set => set[crypto.randomInt(set.length)])
    while (chars.length < length) { chars.push(all[crypto.randomInt(all.length)]) }
    // Shuffle so the required characters are not always at the front (Fisher-Yates)
    for (let i = chars.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]]
    }
    return chars.join("")
}

/** Password policy checks live in shared (shared/auth/password_policy.ts) because the web UI uses them too */
/**
 * subject of a type: password user (subject = email). Email addresses are case-insensitive.
 * Stored in this form at creation (the email column keeps what was typed, for sending and display); PASSWORD_SUBJECT_MATCH lower-cases
 * both sides when matching (so rows stored with upper case are still found).
 */
export const PasswordSubject = (email: string): string => email.trim().toLowerCase()

/** Condition for finding a password user in users_live by subject ($1). One person per address is enforced at creation (CreateInvitedUser in users.ts) */
export const PASSWORD_SUBJECT_MATCH = "provider = 'password' AND lower(subject) = lower($1)"

export { ValidatePasswordPolicy as validatePasswordPolicy, type PasswordPolicyError } from "kazamap-shared/auth/password_policy"
