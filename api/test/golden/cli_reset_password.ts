// Golden test for the server-admin CLI's password reset (kazamap local-admin reset-password and
// kazamap user reset-password in src/cli.ts, manager/local_admin_reset.ts).
//
// - local-admin reset-password: --yes is required when not a TTY; an unknown name is an error; the new password works and the old one does not;
//   two-factor authentication is removed (sign in without a code; totp and recovery codes in the version are NULL); the version was written by the CLI (created_user_uid NULL); sessions are deleted
// - user reset-password: an argument is required; an unknown address is an error; case-insensitive; a reset link (reset); for an invited user an invitation link (invite);
//   a warning for a disabled user; the previous link stops working; an error unless auth.yaml is password
//
//   cd api && npx tsx test/golden/cli_reset_password.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL, default redis://localhost:6380/15; keys get the golden_cli_reset: prefix and are removed at the end).
// local-admin is created with the golden's own name (--username); other local-admin users are not touched

import "ansuko/plugins/prototype"
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const GOLDEN_PATH = path.join(HERE, "cli_reset_password.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const ADMIN_UID = "GOLD-CLI-LOCALADMIN"
const PW_UID = "GOLD-CLI-USER-00001"
const INVITED_UID = "GOLD-CLI-USER-00002"
const DISABLED_UID = "GOLD-CLI-USER-00003"
const UIDS = [ADMIN_UID, PW_UID, INVITED_UID, DISABLED_UID]
const USERNAME = "gold-cli-admin"
const PASSWORD = "admin-cli-password"
const USER_PASSWORD = "User-cli-password-1"

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
const writeAuth = (auth: Record<string, unknown>) => writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump(auth))
writeAuth({ type: "password", min_length: 12 })
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_cli_reset:"
process.env.API_BASE_URL = "https://map.example.jp/api"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { hashPassword } = await import("@src/manager/password")
const { createSession, getSession } = await import("@src/manager/session")
const { InspectPasswordToken } = await import("@src/manager/password_token")
const { ResetSigninAttempts } = await import("@src/manager/signin_limit")

/** Runs the CLI in a child process (stdin is not a terminal). Extracts the printed password and tokens and replaces them with <password> and <token> */
const runCli = (args: string[]) => new Promise<{ exit: number | null, output: string[], password?: string, token?: string }>(resolve => {
    const child = spawn("npx", ["tsx", "src/cli.ts", ...args], {
        cwd: API_DIR, env: { ...process.env, CONFIG_DIR: configDir, FORCE_COLOR: "0", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { out += d })
    child.on("close", exit => {
        const lines = out.split("\n").map(l => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd())
        // The password is on the line after "new password for ..."
        const at = lines.findIndex(l => l.includes("new password for"))
        const password = at >= 0 ? lines[at + 1] : undefined
        const token = out.match(/#token=([A-Za-z0-9_-]+)/)?.[1]
        const output = lines.map((l, i) => i === at + 1 && at >= 0 ? (/^[A-Za-z0-9_-]{20}$/.test(l) ? "<password:20 base64url>" : `<unexpected:${l}>`) : l)
            .map(l => l.replace(/#token=[A-Za-z0-9_-]+/, "#token=<token>")
                .replace(/\d{4}-\d{2}-\d{2}[ T][\d:.+\-Z]+/g, "<time>")
                .replace(/^\[CLI_AUDIT\] (.*)$/, (_m, json: string) => `[CLI_AUDIT] ${json.replace(/"uid":"[^"]+"/, m => m.includes("GOLD-") ? m : '"uid":"<other>"')}`))
            .filter(Boolean)
            // Environment noise (Node warnings, dotenvx notices) is not CLI output, so it is removed
            .filter(l => !/^\(node:\d+\) Warning: |^\(Use `node --trace-warnings|injected env \(/.test(l))
        resolve({ exit, output, password, token })
    })
})

const signin = async (password: string, code?: string) => {
    const def = Services.auth.post_admin_signin as [Function, unknown]
    const res = await def[0]({ path: [], queryString: {}, data: { username: USERNAME, password, ...(code ? { code } : {}) } }, { userInfo: { user: undefined } })
    const body = res.body as any
    if (res.statusCode && res.statusCode !== 200) { return { status: res.statusCode } }
    return body?.result === false ? { result: false, reason: body.reason } : { result: true, cookie: !!res.cookies?.[0]?.value }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const versions = async () => (await admin.query(
    `SELECT created_user_uid IS NULL AS by_cli, created_user_uid = uid AS by_self, totp_secret IS NOT NULL AS totp,
            pg_catalog.cardinality(recovery_codes) AS codes, last_password_change_at IS NOT NULL AS changed_at
     FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1 ORDER BY created_at, id`, [ADMIN_UID],
)).rows
const cleanup = async () => {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.local_admins WHERE uid = $1`, [ADMIN_UID])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
}
/** The state of a link token (whose and for what) */
const tokenState = async (token: string | undefined) => {
    const state = await InspectPasswordToken(token) as Record<string, unknown>
    return state.status === "valid" ? { status: state.status, purpose: state.purpose } : { status: state.status }
}
const result: Record<string, unknown> = {}

try {
    await cleanup()
    const pwHash = await hashPassword(USER_PASSWORD)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, disabled_at) VALUES
            ($1, 'local-admin', $5, NULL, NULL, 'admin', 'admin', NULL),
            ($2, 'password', 'cli-user@example.jp', 'Cli-User@example.jp', $6, 'pw', 'user', NULL),
            ($3, 'password', 'cli-invited@example.jp', 'cli-invited@example.jp', NULL, 'invited', 'user', NULL),
            ($4, 'password', 'cli-disabled@example.jp', 'cli-disabled@example.jp', $6, 'disabled', 'user', clock_timestamp())`,
        [ADMIN_UID, PW_UID, INVITED_UID, DISABLED_UID, USERNAME, pwHash],
    )
    // A version with two-factor authentication enabled (the secret and recovery code values are not verified, so only the shape)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.local_admins (uid, created_user_uid, password_hash, totp_secret, recovery_codes) VALUES ($1, $1, $2, $3, $4)`,
        [ADMIN_UID, await hashPassword(PASSWORD), "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", Array.from({ length: 10 }, (_v, i) => i.toString(16).repeat(64))],
    )
    await Redis.Clear()

    result["00 before"] = {
        "sign-in (no code; two-factor authentication is required)": await signin(PASSWORD),
        "version": await versions(),
    }
    await ResetSigninAttempts("local-admin", USERNAME)

    const sid = await createSession({ user: { isApi: false, role: "admin", uid: ADMIN_UID, provider: "local-admin", subject: USERNAME } as any })
    const reset = await runCli(["local-admin", "reset-password", "--username", USERNAME, "--yes"])
    result["01 local-admin reset-password"] = {
        "without --yes (not a TTY)": await runCli(["local-admin", "reset-password", "--username", USERNAME]),
        "nonexistent name": await runCli(["local-admin", "reset-password", "--username", "gold-cli-nobody", "--yes"]),
        "argument error (positional argument)": await runCli(["local-admin", "reset-password", "extra"]),
        "regenerated": { exit: reset.exit, output: reset.output },
        "version (written by the CLI; totp and recovery codes removed)": await versions(),
        "the previous session is gone": !(await getSession(sid)),
        "the previous password no longer works": await signin(PASSWORD),
    }
    await ResetSigninAttempts("local-admin", USERNAME)
    result["01 local-admin reset-password"] = {
        ...result["01 local-admin reset-password"] as object,
        "can sign in with the new password without a code": await signin(reset.password ?? "missing"),
    }
    const again = await runCli(["local-admin", "reset-password", "--username", USERNAME, "--yes"])
    await ResetSigninAttempts("local-admin", USERNAME)
    result["02 again (no two-factor authentication)"] = {
        output: again.output,
        "the password created before no longer works": await signin(reset.password ?? "missing"),
        "can sign in with the new one": await signin(again.password ?? "missing"),
    }

    const link1 = await runCli(["user", "reset-password", "CLI-USER@example.jp", "--yes"])
    const link2 = await runCli(["user", "reset-password", "cli-user@example.jp", "--yes"])
    const invited = await runCli(["user", "reset-password", "cli-invited@example.jp", "--yes"])
    const disabled = await runCli(["user", "reset-password", "cli-disabled@example.jp", "--yes"])
    result["03 user reset-password"] = {
        "no arguments": await runCli(["user", "reset-password", "--yes"]),
        "without --yes (not a TTY)": await runCli(["user", "reset-password", "cli-user@example.jp"]),
        "nonexistent address": await runCli(["user", "reset-password", "nobody@example.jp", "--yes"]),
        "a local-admin name is not a password user": await runCli(["user", "reset-password", USERNAME, "--yes"]),
        "reset link (found even with an upper-case address)": { exit: link1.exit, output: link1.output },
        "after reissuing, the previous link cannot be used": { first: await tokenState(link1.token), second: await tokenState(link2.token) },
        "an invitation link while invited": { exit: invited.exit, output: invited.output, token: await tokenState(invited.token) },
        "a warning for a disabled user": { exit: disabled.exit, output: disabled.output },
        "the current password is unchanged": (await admin.query(`SELECT password_hash = $2 AS same FROM ${SYSTEM_SCHEMA}.users_live WHERE uid = $1`, [PW_UID, pwHash])).rows[0],
    }

    writeAuth({ type: "oidc", issuer_url: "https://idp.example.jp", client_id: "x", client_secret: "x" })
    result["04 auth.yaml is not password"] = await runCli(["user", "reset-password", "cli-user@example.jp", "--yes"])
    writeAuth({ type: "password", min_length: 12 })

    compareGolden(GOLDEN_PATH, result)
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
}
