// Golden test for the key that decrypts a user's own AI key (GET and DELETE /ai/user_key/secret, DELETE /users/:uid/ai_user_key).
//
// - GET /ai/user_key/secret must not be readable from a page on another origin (Sec-Fetch-Site, Origin)
// - Endpoint settings: GET and DELETE /ai/user_key/secret are role user + denyApiKey; DELETE /users/:uid/... is admin + denyApiKey (denyApiKey itself is covered by the api_keys golden)
// - GET: creates a key if none exists (32 bytes, key_id); the second call returns the same key; other users get different keys; Cache-Control: no-store; ai.user_key.access (omitted, none, admin) gives 403
// - Deleting: the user's own DELETE (a later GET returns a new key); admin's DELETE /users/:uid/ai_user_key (404 for an unknown user); password reset (WritePasswordVersion);
//   the user changing their own password (password, local-admin). Other users' keys stay. Audit log ([AI_AUDIT] user_key_created only when created, user_key_forgotten)
// - The browser-side crypto (ImportAiSecret, SealAiUserKey, OpenAiUserKey in webui/src/manager/ai_user_key.ts, the part that does not touch IndexedDB)
//   round-trips through node's crypto.subtle: the key is not extractable; decrypting fails for another user, another provider or a replaced key
// - Key values are not in this output (only lengths and whether they are equal)
//
//   cd api && npx tsx test/golden/ai_user_key.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; needs the ai_user_keys table from migrate, run npm run golden:bootstrap) and
// Redis (GOLDEN_REDIS_URL, default redis://localhost:6380/15; keys get the golden_aiuk: prefix and are removed at the end)

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { captureAuditLogs, compareGolden, resetSql, RunService, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "ai_user_key.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const A_UID = "GOLD-AIUK-USER-0001"
const B_UID = "GOLD-AIUK-USER-0002"
const OIDC_UID = "GOLD-AIUK-OIDC-0001"
const ADMIN_UID = "GOLD-AIUK-LOCALADMN"
const MISSING_UID = "GOLD-AIUK-MISSING01"
const UIDS = [A_UID, B_UID, OIDC_UID, ADMIN_UID]

const OLD_PASSWORD = "old-password-1"
const NEW_PASSWORD = "new-password-2"
const ADMIN_OLD = "admin-old-password"
const ADMIN_NEW = "admin-new-password"

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12, number_required: true }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_aiuk:"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { Reload } = await import("kazamap-shared/helpers/config")
const { hashPassword } = await import("@src/manager/password")
const { LoadPasswordUser, WritePasswordVersion } = await import("@src/manager/password_reset")
const { ChangeOwnPassword } = await import("@src/manager/password_change")
const { ImportAiSecret, OpenAiUserKey, SealAiUserKey } = await import("../../../webui/src/manager/ai_user_key")

type Caller = Record<string, unknown>
const pwUser = (uid: string, subject: string): Caller => ({ isApi: false, role: "user", uid, provider: "password", subject })
const A_USER = pwUser(A_UID, "a@example.jp")
const B_USER = pwUser(B_UID, "b@example.jp")
const OIDC_USER: Caller = { isApi: false, role: "user", uid: OIDC_UID, provider: "https://idp.example.jp", subject: "sub-1" }
const ADMIN_USER: Caller = { isApi: false, role: "admin", uid: ADMIN_UID, provider: "local-admin", subject: "admin" }

const writeApp = (app: Record<string, unknown>) => {
    writeFileSync(path.join(configDir, "app.yaml"), yaml.dump(app))
    Reload("app")
}

type Secret = { key_id: string, secret: string }
/** GET /ai/user_key/secret. Does not return the key value; returns the shape and the value itself separately (for comparing; not printed) */
const getKey = async (user: Caller | undefined, routePath: string[] = ["secret"], headers?: Record<string, string>) => {
    const res = await RunService(Services.ai.get_user_key, { path: routePath, queryString: {} }, { userInfo: { user }, ...(headers ? { headers, cookies: { kazamap_sid: "x" } } : {}) })
    const body = res.body as any
    if (res.statusCode && res.statusCode !== 200) { return { out: { status: res.statusCode, reason: body?.reason ?? null }, secret: null } }
    const secret = body.rows[0] as Secret
    return {
        out: {
            status: 200,
            cache_control: res.headers?.["Cache-Control"] ?? null,
            key_id_length: secret.key_id.length,
            secret_bytes: Buffer.from(secret.secret, "base64").length,
            fields: Object.keys(secret).sort(),
        },
        secret,
    }
}
const deleteSelf = async (user: Caller | undefined, routePath: string[] = ["secret"]) => {
    const res = await RunService(Services.ai.delete_user_key, { path: routePath, queryString: {} }, { userInfo: { user } })
    return res.statusCode && res.statusCode !== 200 ? { status: res.statusCode } : { status: 200, rows: (res.body as any).rows }
}
const deleteByAdmin = async (uid: string, rest: string[] = ["ai_user_key"]) => {
    const res = await RunService(Services.users.delete_index, { path: [uid, ...rest], queryString: {} }, { userInfo: { user: ADMIN_USER } })
    return res.statusCode && res.statusCode !== 200 ? { status: res.statusCode } : { status: 200, rows: (res.body as any).rows }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const audit = captureAuditLogs()
const result: Record<string, unknown> = {}

const keyRows = async () => (await admin.query(
    `SELECT user_uid, key_id FROM ${SYSTEM_SCHEMA}.ai_user_keys WHERE user_uid = ANY($1) ORDER BY user_uid`, [UIDS],
)).rows as { user_uid: string, key_id: string }[]
/** Who owns the keys currently in the DB (key_id is not printed) */
const holders = async () => (await keyRows()).map(r => r.user_uid)
const keyIdOf = async (uid: string) => (await keyRows()).find(r => r.user_uid === uid)?.key_id ?? null

try {
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.ai_user_keys WHERE user_uid = ANY($1)`, [[...UIDS, MISSING_UID]])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1`, [ADMIN_UID])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
    const oldHash = await hashPassword(OLD_PASSWORD)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role) VALUES
            ($1, 'password', 'a@example.jp', 'a@example.jp', $5, 'a', 'user'),
            ($2, 'password', 'b@example.jp', 'b@example.jp', $5, 'b', 'user'),
            ($3, 'https://idp.example.jp', 'sub-1', 'oidc@example.jp', NULL, 'oidc', 'user'),
            ($4, 'local-admin', 'admin', NULL, NULL, 'admin', 'admin')`,
        [A_UID, B_UID, OIDC_UID, ADMIN_UID, oldHash],
    )
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.local_admins (uid, password_hash) VALUES ($1, $2)`, [ADMIN_UID, await hashPassword(ADMIN_OLD)])
    await Redis.Clear()
    writeApp({})

    const optsOf = (def: unknown) => (def as [unknown, unknown])[1]
    result["00 endpoint settings"] = {
        "GET /ai/user_key/secret": optsOf(Services.ai.get_user_key),
        "DELETE /ai/user_key/secret": optsOf(Services.ai.delete_user_key),
        "DELETE /users/:uid/…": optsOf(Services.users.delete_index),
    }

    // ---------------------------------------------------------------- Handing out
    const a1 = await getKey(A_USER)
    const a2 = await getKey(A_USER)
    const b1 = await getKey(B_USER)
    const o1 = await getKey(OIDC_USER)
    result["01 GET (no ai = default user)"] = {
        "first call (creates)": a1.out,
        "second call gives the same key": a1.secret?.key_id === a2.secret?.key_id && a1.secret?.secret === a2.secret?.secret,
        "another user gets a different key": a1.secret?.key_id !== b1.secret?.key_id && a1.secret?.secret !== b1.secret?.secret,
        "OIDC users can use it too": o1.out.status,
        "call without a uid (guest)": (await getKey({ isApi: false, role: "guest" })).out,
        "/ai/user_key (no secret) is 404": (await getKey(A_USER, [])).out,
        "other path levels are 404": (await getKey(A_USER, ["x"])).out,
        "levels below secret are 404": (await getKey(A_USER, ["secret", "x"])).out,
        // Not readable from a page on another origin (same check as the CSRF gateway)
        "Sec-Fetch-Site: same-origin": (await getKey(A_USER, ["secret"], { "sec-fetch-site": "same-origin" })).out.status,
        "Sec-Fetch-Site: same-site is 403": (await getKey(A_USER, ["secret"], { "sec-fetch-site": "same-site" })).out,
        "Sec-Fetch-Site: cross-site is 403": (await getKey(A_USER, ["secret"], { "sec-fetch-site": "cross-site" })).out,
        "different Origin (no Sec-Fetch-Site) is 403": (await getKey(A_USER, ["secret"], { origin: "https://evil.example.jp", host: "kazamap.example.jp" })).out,
        "DB rows": await holders(),
        "audit log (only on creation; the second call leaves none)": audit.take(),
    }

    writeApp({ ai: { user_key: { access: "none" } } })
    const noneUser = await getKey(A_USER)
    const noneAdmin = await getKey(ADMIN_USER)
    writeApp({ ai: { user_key: { access: "admin" } } })
    const adminOnlyUser = await getKey(A_USER)
    const adminOnlyAdmin = await getKey(ADMIN_USER)
    writeApp({ ai: { provider: "anthropic", api_key: "x", user_key: { access: "bogus" } } })
    const bogus = await getKey(A_USER)
    writeApp({})
    result["02 ai.user_key.access"] = {
        "none: user": noneUser.out,
        "none: admin": noneAdmin.out,
        "admin: user": adminOnlyUser.out,
        "admin: admin": adminOnlyAdmin.out.status,
        "unknown values close access (none)": bogus.out.status,
        "keys are kept while none (just unusable)": await holders(),
        "audit log (only the one line for creating the admin key)": audit.take(),
    }

    // ---------------------------------------------------------------- Browser-side crypto (webui/src/manager/ai_user_key.ts)
    const SAMPLE_KEY = "sk-ant-golden-user-key-0123456789"
    const aKey = await ImportAiSecret(a1.secret!)
    const bKey = await ImportAiSecret(b1.secret!)
    const sealed = await SealAiUserKey(aKey.key, aKey.keyId, A_UID, "anthropic", SAMPLE_KEY)
    const sealedAgain = await SealAiUserKey(aKey.key, aKey.keyId, A_UID, "anthropic", SAMPLE_KEY)
    const tampered = { ...sealed, data: (() => { const d = new Uint8Array(sealed.data.slice(0)); d[0] ^= 1; return d.buffer })() }
    result["03 browser crypto"] = {
        "key extractable (false = value cannot be read)": aKey.key.extractable,
        "key usages": [...aKey.key.usages].sort(),
        "key cannot be exported": await globalThis.crypto.subtle.exportKey("raw", aKey.key).then(() => "exported", e => (e as Error).name.replace(/Exception$/, "Error")),
        "iv is 12 bytes": sealed.iv.length,
        "no key string in the ciphertext": !Buffer.from(sealed.data).toString("latin1").includes(SAMPLE_KEY),
        "different ciphertext each time even for the same key (iv)": Buffer.from(sealed.data).toString("hex") !== Buffer.from(sealedAgain.data).toString("hex"),
        "round-trips for the same user and provider": (await OpenAiUserKey(aKey.key, aKey.keyId, A_UID, "anthropic", sealed)) === SAMPLE_KEY,
        "does not round-trip under another provider name": await OpenAiUserKey(aKey.key, aKey.keyId, A_UID, "openai", sealed),
        "does not round-trip under another uid (even with the same key)": await OpenAiUserKey(aKey.key, aKey.keyId, B_UID, "anthropic", sealed),
        "does not round-trip under another user's key (even with a matching key_id)": await OpenAiUserKey(bKey.key, aKey.keyId, A_UID, "anthropic", sealed),
        "not tried when key_id differs": await OpenAiUserKey(aKey.key, bKey.keyId, A_UID, "anthropic", sealed),
        "broken ciphertext does not round-trip": await OpenAiUserKey(aKey.key, aKey.keyId, A_UID, "anthropic", tampered),
    }

    // ---------------------------------------------------------------- The user deletes it
    audit.take()
    const selfDelete = await deleteSelf(A_USER)
    const afterSelf = await getKey(A_USER)
    const newKey = await ImportAiSecret(afterSelf.secret!)
    result["04 own DELETE /ai/user_key/secret"] = {
        "response": selfDelete,
        "GET afterwards gives a new key": afterSelf.secret?.key_id !== a1.secret?.key_id && afterSelf.secret?.secret !== a1.secret?.secret,
        "old ciphertext does not round-trip under the new key (even with a matching key_id)": await OpenAiUserKey(newKey.key, aKey.keyId, A_UID, "anthropic", sealed),
        "DELETE by an OIDC user": await deleteSelf(OIDC_USER),
        "second call (already gone; same response, deleted is false in the audit log)": await deleteSelf(OIDC_USER),
        "/ai/user_key (no secret) is 404": await deleteSelf(A_USER, []),
        "other path levels are 404": await deleteSelf(A_USER, ["x"]),
        "other users' keys remain": (await holders()).includes(B_UID),
        "audit log": audit.take(),
    }

    // ---------------------------------------------------------------- Admin deletes it
    await getKey(OIDC_USER)
    result["05 admin DELETE /users/:uid/ai_user_key"] = {
        "delete": await deleteByAdmin(OIDC_UID),
        "already gone": await deleteByAdmin(OIDC_UID),
        "unknown user is 404": await deleteByAdmin(MISSING_UID),
        "extra path levels are 404": await deleteByAdmin(OIDC_UID, ["ai_user_key", "x"]),
        "unknown operation is 404": await deleteByAdmin(OIDC_UID, ["x"]),
        "DB rows": await holders(),
        "audit log": audit.take(),
    }

    // ---------------------------------------------------------------- Password
    await getKey(A_USER)
    await getKey(ADMIN_USER)
    const bBefore = await keyIdOf(B_UID)
    const before = await holders()
    const aRow = await LoadPasswordUser("uid", A_UID)
    await WritePasswordVersion(aRow!, NEW_PASSWORD)
    const afterReset = await holders()
    await getKey(A_USER)
    const changed = await ChangeOwnPassword(A_USER as any, NEW_PASSWORD, "newer-password-3")
    const afterChange = await holders()
    const adminChanged = await ChangeOwnPassword(ADMIN_USER as any, ADMIN_OLD, ADMIN_NEW)
    result["06 removed when the password changes"] = {
        "before": before,
        "after a reset (WritePasswordVersion)": afterReset,
        "own change (password)": { result: changed, holders: afterChange },
        "own change (local-admin)": { result: adminChanged, holders: await holders() },
        "other users' keys are untouched": (await keyIdOf(B_UID)) === bBefore,
    }
} finally {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.ai_user_keys WHERE user_uid = ANY($1)`, [[...UIDS, MISSING_UID]]).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1`, [ADMIN_UID]).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS]).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
