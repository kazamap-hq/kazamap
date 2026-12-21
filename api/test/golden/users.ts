// Golden test for admin user management and invitations (manager/users.ts, service/users.ts; signup).
//
// - List: kind (password, local-admin, external) and state (active, invited, invite_expired). properties and password_hash are not returned
// - Create: input checks; the same address (case-insensitive); pg_role only for roles the connection role is a member of (excluding the owner of kazamap's tile schema);
//   nothing is created unless type is password
// - Invite: the link is an invite (7 days); sent by mail or returned as a link; no login while invited; login works once the password is set
// - Temporary password (initial: password): generated automatically, or chosen by an admin (checked against the rules); sent by mail (not returned to the admin) or returned;
//   if it cannot be sent, the generated one is returned; the first login always forces a change regardless of settings
// - Re-issue (POST /users/:uid/password_link): for an invited user it is an invite and the previous link becomes invalid. Revoke (DELETE /users/:uid): only while invited; the link is invalid too
//
//   cd api && npx tsx test/golden/users.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; default redis://localhost:6380/15; keys get the golden_users: prefix and are removed at the end).
// Mail is swapped with SetMailTransport (nothing is sent).

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, captureAuditLogs, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "users.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const PW_UID = "GOLD-US-USER-000001"
const ADMIN_UID = "GOLD-US-LOCALADMIN1"
const OIDC_UID = "GOLD-US-OIDC-USER01"
const CALLER_UID = "GOLD-US-CALLER-0001"
const SEED_UIDS = [PW_UID, ADMIN_UID, OIDC_UID]
const EMAIL_PREFIX = "golden-users-"
/** A role the connection role (kazamap_app) is a member of, and a role it is not. */
const MEMBER_ROLE = "golden_users_member"
const OTHER_ROLE = "golden_users_other"
/** The tile schema (TILE_SERVER_SYSTEM_SCHEMA swapped for the golden) and its owner. The connection role is a member but it must not appear as a candidate. */
const TILE_SCHEMA = "golden_users_tile"
const TILE_OWNER_ROLE = "golden_users_tile_owner"
process.env.TILE_SERVER_SYSTEM_SCHEMA = TILE_SCHEMA

const MAIL = { transport: "smtp", host: "smtp.example.jp", port: 587, from: "kazamap <noreply@example.jp>", default_locale: "ja_JP" }
setupConfig({ role_check_cache_sec: 0, mail: MAIL })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_users:"
process.env.API_BASE_URL = "https://kazamap.example.jp/api"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { Put: PutConfig } = await import("kazamap-shared/helpers/config")
const { SetMailTransport } = await import("@src/manager/mail")
const { resetAuthConfigCache } = await import("@src/manager/auth_config")
const Token = await import("@src/manager/password_token")

type Sent = { to: string[], subject: string, text: string }
const sent: Sent[] = []
SetMailTransport({ send: async (_mail, message) => { sent.push({ to: message.to, subject: message.subject, text: message.text }) } })

const call = async (service: string, method: string, routePath: string[], data?: Record<string, unknown>, queryString: Record<string, unknown> = {}) => {
    const def = Services[service][method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString, data }, { userInfo: { user: { uid: CALLER_UID, role: "admin" } } })
    const body = res.body as any
    if (res.statusCode && res.statusCode !== 200) { return { status: res.statusCode } }
    return body.result === false ? { result: false, reason: body.reason } : { result: true, ...(body.rows?.[0] ?? {}) }
}

const TOKEN_IN_URL = /https:\/\/kazamap\.example\.jp\/password\/set#token=([A-Za-z0-9_-]{43})/
const tokenOf = (s: string) => s.match(TOKEN_IN_URL)?.[1] ?? null
const maskMail = (m: Sent) => ({ to: m.to, subject: m.subject, text: m.text.replace(TOKEN_IN_URL, "https://kazamap.example.jp/password/set#token=<TOKEN>").split("\n") })
const isIso = (v: unknown) => _.isString(v) && Number.isFinite(Date.parse(v))
/** Hides uids, times and links. */
const mask = (v: any): any => {
    if (!v || typeof v !== "object") { return v }
    const out: any = { ...v }
    if ("uid" in out) { out.uid = /^[0-9A-Za-z-]{19}$/.test(out.uid) ? (SEED_UIDS.includes(out.uid) ? out.uid : "<UID>") : out.uid }
    for (const k of ["expires_at", "invite_expires_at", "created_at"]) { if (k in out) { out[k] = isIso(out[k]) ? "<ISO>" : out[k] } }
    if ("url" in out) { out.url = TOKEN_IN_URL.test(out.url) ? "https://kazamap.example.jp/password/set#token=<TOKEN>" : out.url }
    return out
}
/** Only the golden's users from the list (other users in the dev DB are ignored). */
const listGolden = async () => {
    const res = await call("users", "get_index", [])
    return {
        password_auth: res.password_auth,
        mail: res.mail,
        users: (res.users as any[]).filter(u => SEED_UIDS.includes(u.uid) || u.email?.startsWith(EMAIL_PREFIX)).map(mask),
    }
}
const create = (data: Record<string, unknown>) => call("users", "post_index", [], data)
const passwordLink = (uid: string, send: boolean) => call("users", "post_index", [uid, "password_link"], { send })
const cancel = (uid: string) => call("users", "delete_index", [uid])
const tokenState = (token: unknown) => call("auth", "post_password", ["token"], { token })
const signin = (email: string, password: string) => call("auth", "post_signin", [], { email, password })
const NEW_PASSWORD = "golden-users-new-password"

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

const cleanupSql = () => `
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN (${SEED_UIDS.map(u => `'${u}'`).join(",")}) OR email LIKE '${EMAIL_PREFIX}%' OR subject ILIKE '${EMAIL_PREFIX}%';
`

// Operation records ([USERS_AUDIT]: invitations and changes to the usable roles) are collected from the start and shown in 13.
const audits = captureAuditLogs()
try {
    await admin.query(`DROP SCHEMA IF EXISTS ${TILE_SCHEMA}`)
    await admin.query(resetSql([MEMBER_ROLE, OTHER_ROLE, TILE_OWNER_ROLE]))
    await admin.query(`CREATE SCHEMA ${TILE_SCHEMA} AUTHORIZATION ${TILE_OWNER_ROLE}`)
    await admin.query(`GRANT ${MEMBER_ROLE}, ${TILE_OWNER_ROLE} TO kazamap_app`)
    await admin.query(`REVOKE ${OTHER_ROLE} FROM kazamap_app`)
    await admin.query(cleanupSql())
    await admin.query(`
INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, properties) VALUES
    ('${PW_UID}', 'password', '${EMAIL_PREFIX}pw@example.jp', '${EMAIL_PREFIX}pw@example.jp', 'scrypt$old', 'pw', 'user', '{"note": "hidden"}'),
    ('${ADMIN_UID}', 'local-admin', 'golden-users-admin', NULL, NULL, 'admin', 'admin', NULL),
    ('${OIDC_UID}', 'https://idp.example.jp', 'sub-1', '${EMAIL_PREFIX}oidc@example.jp', NULL, 'oidc', 'user', NULL);
`)
    await Redis.Clear()

    result["00 list (before creating)"] = await listGolden()

    result["01 pg_role candidates (only the golden's roles)"] = await (async () => {
        const res = await call("users", "get_pg_roles", [])
        return { sql_mode: res.sql_mode, roles: (res.roles as any[]).filter(r => r.name.startsWith("golden_users_")) }
    })()

    result["02 create: input checks"] = {
        "no address": await create({ role: "user", send: false }),
        "wrong address shape": await create({ email: "not-an-email", role: "user", send: false }),
        "wrong role (system)": await create({ email: `${EMAIL_PREFIX}a@example.jp`, role: "system", send: false }),
        "display name too long": await create({ email: `${EMAIL_PREFIX}a@example.jp`, display_name: "x".repeat(101), role: "user", send: false }),
        "pg_role: not a member": await create({ email: `${EMAIL_PREFIX}a@example.jp`, role: "user", pg_role: OTHER_ROLE, send: false }),
        "pg_role: starts with pg_": await create({ email: `${EMAIL_PREFIX}a@example.jp`, role: "user", pg_role: "pg_read_all_data", send: false }),
        "pg_role: does not exist": await create({ email: `${EMAIL_PREFIX}a@example.jp`, role: "user", pg_role: "golden_users_nobody", send: false }),
        "pg_role: owner of the tile schema (cannot be chosen even as a member)": await create({ email: `${EMAIL_PREFIX}a@example.jp`, role: "user", pg_role: TILE_OWNER_ROLE, send: false }),
        // The set of usable roles. All are excluded from candidates; the default is inside the set.
        "pg_roles: the default is not in the set": await create({ email: `${EMAIL_PREFIX}a@example.jp`, role: "user", pg_role: MEMBER_ROLE, pg_roles: [], send: false }),
        "pg_roles: contains a non-member": await create({ email: `${EMAIL_PREFIX}a@example.jp`, role: "user", pg_roles: [MEMBER_ROLE, OTHER_ROLE], send: false }),
        "pg_roles: wrong shape": await create({ email: `${EMAIL_PREFIX}a@example.jp`, role: "user", pg_roles: MEMBER_ROLE, send: false }),
        "same address (case-insensitive)": await create({ email: ` ${EMAIL_PREFIX.toUpperCase()}PW@example.jp `, role: "user", send: false }),
        "nothing created": (await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.users WHERE email = '${EMAIL_PREFIX}a@example.jp'`)).rows[0].count,
    }

    // ---- Invite (return the link) ----
    sent.length = 0
    const copied = await create({ email: `  ${EMAIL_PREFIX}copy@example.jp `, display_name: " Copy ", role: "user", pg_role: MEMBER_ROLE, send: false })
    const copiedToken = tokenOf(copied.url)
    const copiedRow = (await admin.query(
        `SELECT provider, subject, email, password_hash, display_name, role, pg_role, properties, created_user_uid FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [copied.uid],
    )).rows[0]
    // An address typed in uppercase: subject is lowercased, email keeps the typed form.
    const mixed = await create({ email: `${EMAIL_PREFIX}Mixed@Example.jp`, role: "user", send: false })
    result["03a address typed in uppercase"] = (await admin.query(
        `SELECT subject, email, display_name FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [mixed.uid],
    )).rows[0]
    result["03 invite (return the link)"] = {
        "response": mask(copied),
        "nothing sent": sent.length,
        "users row (no password; created by the admin)": copiedRow,
        "link state": mask(await tokenState(copiedToken)),
        "expires in 7 days": Math.round((Date.parse(copied.expires_at) - Date.now()) / 3600_000),
        "no login while invited (even with an empty password)": [await signin(`${EMAIL_PREFIX}copy@example.jp`, NEW_PASSWORD), await signin(`${EMAIL_PREFIX}copy@example.jp`, "")],
    }

    // Passes a set of usable roles (the default role is omitted = none). When omitted, only the default role (copied above: [MEMBER_ROLE]).
    const withSet = await create({ email: `${EMAIL_PREFIX}set@example.jp`, role: "user", pg_roles: [` ${MEMBER_ROLE} `, MEMBER_ROLE], send: false })
    result["03b invite (set of usable roles)"] = {
        "pass a set (surrounding spaces and duplicates are merged)": (await admin.query(`SELECT pg_role, pg_roles FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [withSet.uid])).rows[0],
        "omitted gives only the default role": (await admin.query(`SELECT pg_role, pg_roles FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [copied.uid])).rows[0],
    }

    // ---- Invite (send by mail) ----
    sent.length = 0
    const mailed = await create({ email: `${EMAIL_PREFIX}mail@example.jp`, role: "admin", send: true })
    result["04 invite (send by mail)"] = {
        "response": mask(mailed),
        "sent mail": sent.map(maskMail),
        "omitting the display name gives the address": (await admin.query(`SELECT display_name, pg_role FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [mailed.uid])).rows[0],
    }

    result["05 list (invited)"] = await listGolden()

    // ---- Re-issue ----
    sent.length = 0
    const reissued = await passwordLink(copied.uid, false)
    const resent = await passwordLink(mailed.uid, true)
    result["06 re-issuing an invite"] = {
        "return the link": mask(reissued),
        "the previous link is invalid": (await tokenState(copiedToken)).status,
        "the new link is an invite": mask(await tokenState(tokenOf(reissued.url))),
        "send": mask(resent),
        "the mail sent uses the invite wording": sent.map(m => m.subject),
    }

    // ---- Expired (set the value's expires_at to the past) ----
    const stored = await Promise.all((await Redis.Keys("pwtoken:*")).map(async k => [k, await Redis.Get(k)] as const))
    const [expKey, expValue] = stored.find(([, v]) => v?.user_uid === mailed.uid && !v?.used)!
    await Redis.Swap(expKey, { ...expValue, expires_at: new Date(Date.now() - 1000).toISOString() }, { existing: true })
    result["07 invite expired"] = {
        "state in the list": (await listGolden()).users.find((u: any) => u.email === `${EMAIL_PREFIX}mail@example.jp`)?.state,
        "re-issuing returns it to invited": await (async () => {
            await passwordLink(mailed.uid, false)
            return (await listGolden()).users.find((u: any) => u.email === `${EMAIL_PREFIX}mail@example.jp`)?.state
        })(),
    }

    // ---- Set the password from an invitation ----
    const accepted = await call("auth", "post_password", ["set"], { token: tokenOf(reissued.url), password: NEW_PASSWORD })
    result["08 set the password from an invite"] = {
        "set": accepted,
        "can sign in": _.pick(await signin(`${EMAIL_PREFIX}copy@example.jp`, NEW_PASSWORD), ["result", "role"]),
        "can sign in even when typed in uppercase": _.pick(await signin(` ${EMAIL_PREFIX.toUpperCase()}Copy@Example.JP `, NEW_PASSWORD), ["result", "role"]),
        "active in the list": (await listGolden()).users.find((u: any) => u.email === `${EMAIL_PREFIX}copy@example.jp`)?.state,
        "links after this are resets": (await tokenState(tokenOf((await passwordLink(copied.uid, false)).url))).purpose,
    }

    // ---- Revoke ----
    const mailedLink = await passwordLink(mailed.uid, false)
    result["09 revoking an invite"] = {
        "a user who set a password cannot be deleted": await cancel(copied.uid),
        "local-admin": await cancel(ADMIN_UID),
        "OIDC user": await cancel(OIDC_UID),
        "nobody": await cancel("GOLD-US-NOBODY-0001"),
        "invited": await cancel(mailed.uid),
        "again": await cancel(mailed.uid),
        "the link is invalid": (await tokenState(tokenOf(mailedLink.url))).status,
        "cannot be used to set a password": await call("auth", "post_password", ["set"], { token: tokenOf(mailedLink.url), password: NEW_PASSWORD }),
        "deletion version (created by the admin)": (await admin.query(
            `SELECT deleted_at IS NOT NULL AS deleted, created_user_uid FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1 ORDER BY id DESC LIMIT 1`, [mailed.uid],
        )).rows[0],
        "disappears from the list": (await listGolden()).users.some((u: any) => u.uid === mailed.uid),
        "the same address can be invited again": (await create({ email: `${EMAIL_PREFIX}mail@example.jp`, role: "user", send: false })).result,
    }

    // ---- Temporary password ----
    const shape = (pw: unknown) => _.isString(pw)
        ? { length: pw.length, upper: /[A-Z]/.test(pw), lower: /[a-z]/.test(pw), number: /[0-9]/.test(pw), symbol: /[^A-Za-z0-9]/.test(pw), ambiguous: /[0O1lI]/.test(pw) }
        : pw
    const maskTemp = (v: any) => mask({ ...v, ...("password" in v ? { password: shape(v.password) } : {}) })
    const rowOf = async (uid: string) => (await admin.query(
        `SELECT password_hash IS NOT NULL AS has_password, properties, created_user_uid FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [uid],
    )).rows[0]
    const { GenerateTempPassword } = await import("@src/manager/password")
    sent.length = 0
    const tempCopy = await create({ email: `${EMAIL_PREFIX}temp-copy@example.jp`, role: "user", initial: "password", send: false })
    const tempMail = await create({ email: `${EMAIL_PREFIX}temp-mail@example.jp`, role: "user", initial: "password", send: true })
    const mailedPassword = sent[0]?.text.match(/(?:仮のパスワード：|Temporary password:\s*)(\S+)/)?.[1]
    result["09b temporary password (generated automatically)"] = {
        "generated shape (length max(16, min_length), character kinds, no look-alike characters)": [shape(GenerateTempPassword()), shape(GenerateTempPassword(24))],
        "differs each time": new Set(Array.from({ length: 5 }, () => GenerateTempPassword())).size,
        "hand over by copy: returned in the response": maskTemp(tempCopy),
        "users row (the flag is set regardless of settings)": await rowOf(tempCopy.uid),
        "can sign in with the returned password": _.pick(await signin(`${EMAIL_PREFIX}temp-copy@example.jp`, tempCopy.password), ["result", "passwordChangeRequired"]),
        "awaiting change in the list": (await listGolden()).users.find((u: any) => u.email === `${EMAIL_PREFIX}temp-copy@example.jp`)?.state ?? null,
        "send by mail: not returned in the response": maskTemp(tempMail),
        "sent mail": sent.map(m => ({ ...maskMail(m), text: m.text.replace(mailedPassword ?? "-", "<PASSWORD>").split("\n") })),
        "can sign in with the password sent": (await signin(`${EMAIL_PREFIX}temp-mail@example.jp`, mailedPassword ?? "")).result,
    }

    // change_password_required: false written by an earlier setup is discarded when read.
    PutConfig("auth", { type: "password", min_length: 12, number_required: true, change_password_required: false })
    resetAuthConfigCache()
    sent.length = 0
    const chosen = await create({ email: `${EMAIL_PREFIX}temp-chosen@example.jp`, role: "user", initial: "password", password: "chosen-password-1", send: false })
    const chosenMail = await create({ email: `${EMAIL_PREFIX}temp-chosen-mail@example.jp`, role: "user", initial: "password", password: "chosen-password-2", send: true })
    SetMailTransport({ send: async () => { throw new Error("smtp down") } })
    const failed = await create({ email: `${EMAIL_PREFIX}temp-failed@example.jp`, role: "user", initial: "password", send: true })
    const failedChosen = await create({ email: `${EMAIL_PREFIX}temp-failed2@example.jp`, role: "user", initial: "password", password: "chosen-password-3", send: true })
    SetMailTransport({ send: async (_mail, message) => { sent.push({ to: message.to, subject: message.subject, text: message.text }) } })
    result["09c temporary password (chosen by an admin)"] = {
        "does not meet the rules": await create({ email: `${EMAIL_PREFIX}temp-bad@example.jp`, role: "user", initial: "password", password: "short", send: false }),
        "no number": await create({ email: `${EMAIL_PREFIX}temp-bad@example.jp`, role: "user", initial: "password", password: "no-number-password", send: false }),
        "wrong way of handing over": await create({ email: `${EMAIL_PREFIX}temp-bad@example.jp`, role: "user", initial: "other", send: false }),
        "nothing created": (await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.users WHERE email = '${EMAIL_PREFIX}temp-bad@example.jp'`)).rows[0].count,
        "chosen, copy: the password is not returned": maskTemp(chosen),
        "users row (the flag is set)": await rowOf(chosen.uid),
        "a change is forced at sign-in": _.pick(await signin(`${EMAIL_PREFIX}temp-chosen@example.jp`, "chosen-password-1"), ["result", "passwordChangeRequired"]),
        "awaiting change in the list": (await listGolden()).users.find((u: any) => u.email === `${EMAIL_PREFIX}temp-chosen@example.jp`)?.state ?? null,
        "chosen, mail": maskTemp(chosenMail),
        "mail wording": sent.map(m => m.text.split("\n").filter(l => /パスワード|password/i.test(l))),
        "cannot send: the generated one is returned": maskTemp(failed),
        "cannot send: the chosen one is not returned": maskTemp(failedChosen),
        "the user is created even if sending fails": (await rowOf(failed.uid)).has_password,
    }
    PutConfig("auth", { type: "password", min_length: 12 })
    resetAuthConfigCache()

    // ---- No mail / not password ----
    PutConfig("app", { role_check_cache_sec: 0 })
    result["10 no mail"] = {
        "mail in the list": (await listGolden()).mail,
        "a temporary password cannot be sent either": await create({ email: `${EMAIL_PREFIX}nomail-temp@example.jp`, role: "user", initial: "password", send: true }),
        "send": await create({ email: `${EMAIL_PREFIX}nomail@example.jp`, role: "user", send: true }),
        "the link can be returned": mask(await create({ email: `${EMAIL_PREFIX}nomail@example.jp`, role: "user", send: false })).result,
    }
    // ---- Permission to write in the query tab. It must not disappear where versions are copied (pg_roles, export_grant, password versions) ----
    {
        const sqlWrite = (uid: string, data: unknown) => call("users", "put_index", [uid, "sql_write"], data as Record<string, unknown>)
        const flags = async () => Object.fromEntries((await admin.query(
            `SELECT uid, sql_write FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = ANY($1) ORDER BY uid`, [SEED_UIDS])).rows.map(r => [r.uid, r.sql_write]))
        const versions = async () => Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1`, [PW_UID])).rows[0].count)
        const { LoadPasswordUser, WritePasswordVersion } = await import("@src/manager/password_reset")
        result["12 permission to write in the query tab"] = {
            "rows of earlier versions are false": await flags(),
            "wrong shape": await sqlWrite(PW_UID, { enabled: "yes" }),
            "an admin row cannot be changed": await sqlWrite(ADMIN_UID, { enabled: false }),
            "user who does not exist": await sqlWrite("GOLD-US-NOBODY-0001", { enabled: true }),
            "grant": await sqlWrite(PW_UID, { enabled: true }),
            "list (admin is always true)": (await listGolden()).users.filter((u: any) => SEED_UIDS.includes(u.uid)).map((u: any) => ({ uid: u.uid, sql_write: u.sql_write })),
            "the same value adds no version": await (async () => {
                const n = await versions()
                await sqlWrite(PW_UID, { enabled: true })
                return (await versions()) - n
            })(),
            "kept when pg_roles changes": await (async () => {
                await call("users", "put_index", [PW_UID, "pg_roles"], { pg_roles: [MEMBER_ROLE], pg_role: MEMBER_ROLE })
                return (await flags())[PW_UID]
            })(),
            "kept when export_grant changes": await (async () => {
                await call("users", "put_index", [PW_UID, "export_grant"], { granted: true })
                return (await flags())[PW_UID]
            })(),
            "kept in a password version too": await (async () => {
                await WritePasswordVersion((await LoadPasswordUser("uid", PW_UID))!, NEW_PASSWORD)
                return (await flags())[PW_UID]
            })(),
            "revoke": await sqlWrite(PW_UID, { enabled: false }),
            "after revoking": await flags(),
        }
    }
    // ---- Changing role (promoting an existing OIDC user to admin). The local-admin row cannot be changed; sql_write etc. are only copied ----
    {
        const setRole = (uid: string, data: unknown) => call("users", "put_index", [uid, "role"], data as Record<string, unknown>)
        const roles = async () => Object.fromEntries((await admin.query(
            `SELECT uid, role, sql_write, pg_roles FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = ANY($1) ORDER BY uid`, [SEED_UIDS])).rows.map(r => [r.uid, _.omit(r, ["uid"])]))
        const versions = async () => Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1`, [OIDC_UID])).rows[0].count)
        result["12b change role"] = {
            "before": await roles(),
            "wrong shape": await setRole(OIDC_UID, { role: "guest" }),
            "no body": await setRole(OIDC_UID, {}),
            "a local-admin row cannot be changed": await setRole(ADMIN_UID, { role: "user" }),
            "user who does not exist": await setRole("GOLD-US-NOBODY-0001", { role: "admin" }),
            "OIDC user to admin": await setRole(OIDC_UID, { role: "admin" }),
            "list": (await listGolden()).users.filter((u: any) => SEED_UIDS.includes(u.uid)).map((u: any) => ({ uid: u.uid, role: u.role, sql_write: u.sql_write })),
            "the same value adds no version": await (async () => {
                const n = await versions()
                await setRole(OIDC_UID, { role: "admin" })
                return (await versions()) - n
            })(),
            "a password user can be changed too": await setRole(PW_UID, { role: "admin" }),
            "after making admin": await roles(),
            "back to user": [await setRole(OIDC_UID, { role: "user" }), await setRole(PW_UID, { role: "user" })],
            "after reverting (other columns unchanged)": await roles(),
        }
    }

    PutConfig("auth", { type: "oidc", client_secret: "x", issuer_url: "https://idp.example.jp", client_id: "c" })
    PutConfig("app", { role_check_cache_sec: 0, mail: MAIL })
    resetAuthConfigCache()
    result["11 type is not password"] = {
        "password_auth in the list": (await listGolden()).password_auth,
        "create": await create({ email: `${EMAIL_PREFIX}oidc2@example.jp`, role: "user", send: false }),
        "not created even with a temporary password": await create({ email: `${EMAIL_PREFIX}oidc3@example.jp`, role: "user", initial: "password", send: false }),
    }
    // An invitation that could not be created (returned by input validation) does not appear.
    result["13 operation records (invites and changes to usable roles)"] = audits.take().filter(a => a.tag === "[USERS_AUDIT]")
} finally {
    await admin.query(cleanupSql()).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`REVOKE ${MEMBER_ROLE}, ${TILE_OWNER_ROLE} FROM kazamap_app`).catch(() => undefined)
    await admin.query(`DROP SCHEMA IF EXISTS ${TILE_SCHEMA}`).catch(() => undefined)
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
    SetMailTransport(null)
}

compareGolden(GOLDEN_PATH, result)
