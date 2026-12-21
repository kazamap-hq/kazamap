import { randomBytes } from "node:crypto"
import { First } from "kazamap-shared/helpers/db"
import type { AiUserKeySecret } from "kazamap-shared/types/ai"

// Per-user decryption secret for a user's own AI key (table ai_user_keys).
//
// SECURITY (storage of personal AI keys): the key itself is stored in the browser (IndexedDB) as AES-GCM ciphertext; the API only holds the
// 32-byte random secret that decrypts it, so the key value never reaches the API.
// - Only the signed-in user gets the secret (GET /ai/user_key/secret: cookie session only, no API keys, subject to ai.user_key.access;
//   the response is no-store).
// - The secret is created on first request and is not recreated when the key is registered again. It is deleted only by callers of
//   ForgetAiUserKey: password reset or change (WritePasswordVersion), local-admin password change and MFA setup, the user's own
//   DELETE /ai/user_key/secret, and an admin's DELETE /users/:uid/ai_user_key. Signing out does not delete it.
// - After deletion, ciphertext left on any device is unusable. The next secret gets a new key_id, so browsers drop their ciphertext
//   without trying to decrypt it.

const SECRET_BYTES = 32

type Row = { key_id: string, secret: Buffer }

const toSecret = (row: Row): AiUserKeySecret => ({ key_id: row.key_id, secret: row.secret.toString("base64") })

/**
 * The user's decryption secret, created if missing (if two requests race, both get the row that was inserted first).
 * created tells whether this call created it (for the audit log).
 */
export const GetAiUserKeySecret = async (userUid: string): Promise<{ secret: AiUserKeySecret, created: boolean }> => {
    const inserted = await First<Row>(
        `INSERT INTO $T{ai_user_keys} (user_uid, key_id, secret) VALUES ($1, $2, $3)
         ON CONFLICT (user_uid) DO NOTHING
         RETURNING key_id, secret`,
        [userUid, randomBytes(9).toString("base64url"), randomBytes(SECRET_BYTES)],
    )
    if (inserted) { return { secret: toSecret(inserted), created: true } }
    // Conflicted with an existing row (a separate statement, so the winner's commit is visible). If it was deleted in between, create it again.
    const row = await First<Row>(`SELECT key_id, secret FROM $T{ai_user_keys} WHERE user_uid = $1`, [userUid])
    return row ? { secret: toSecret(row), created: false } : await GetAiUserKeySecret(userUid)
}

/**
 * Deletes the secret if it was created before the given time. Used for Firebase password resets, which do not reach kazamap:
 * the next sign-in compares the time the password changed. Returns true if deleted.
 */
export const ForgetAiUserKeyOlderThan = async (userUid: string, at: Date): Promise<boolean> => {
    return !!(await First(`DELETE FROM $T{ai_user_keys} WHERE user_uid = $1 AND created_at < $2 RETURNING user_uid`, [userUid, at]))
}

/** Deletes the secret (ciphertext on every device becomes unusable). Returns true if deleted, false if there was none. */
export const ForgetAiUserKey = async (userUid: string): Promise<boolean> => {
    return !!(await First(`DELETE FROM $T{ai_user_keys} WHERE user_uid = $1 RETURNING user_uid`, [userUid]))
}
