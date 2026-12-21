// Golden test for the first admin (manager/first_admin.ts, GET /auth/first_admin and POST /auth/first_admin/ticket|claim in service/auth.ts,
// the hold in the callback, the Bearer JWT lock in gateway/auth.ts, and kazamap first-admin in src/cli.ts).
//
// - When not waiting, behavior is as before (a new user is created as user)
// - While waiting: a new user's callback creates no user and holds them and goes to /first-admin; a Bearer JWT is 403; an existing user with no intent is unchanged
// - A ticket is issued only with the right setup right; reissuing makes the previous one unusable; a different ticket creates nothing
// - claim: makes admin either the callback's hold (with first_admin=1 intent) or the Bearer user; with two at once, only one succeeds
// - Rate limit: ticket and claim are counted under the same key
// - CLI: status, cancel (the lock is released), reissue (the previous setup right becomes unusable; it can be issued even when an admin exists and then the lock applies; promotes an existing user to admin)
// - If auth.yaml is password, it does not wait even if a row remains; reissue is an error
// - Strict mode: carry the roles allowed in the mark and a default role, and give them to the admin who claims
//   (a new user gets the mark's roles; an existing user gets them added). When omitted it is all of roles; a recreated mark copies the previous one. How POST /setup and POST /setup/user read their input
//
//   cd api && npx tsx test/golden/first_admin.ts
//
// The fake IdP is local https (same construction as oidc_login.ts). Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; keys get the golden_first_admin: prefix and are removed at the end).
// first_admin_claims is emptied at the start and end (so other goldens' OIDC sign-ins are not blocked)

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { execFileSync, spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import https from "node:https"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, captureAuditLogs, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const GOLDEN_PATH = path.join(HERE, "first_admin.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const CLIENT_ID = "golden-first-admin-client"
const SUB_PREFIX = "gold-fa-"

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
process.env.API_BASE_URL = "http://localhost:3000/api"
const certDir = mkdtempSync(path.join(os.tmpdir(), "kz-golden-first-admin-"))
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-keyout", path.join(certDir, "key.pem"), "-out", path.join(certDir, "cert.pem")], { stdio: "ignore" })
const tls = { key: readFileSync(path.join(certDir, "key.pem")), cert: readFileSync(path.join(certDir, "cert.pem")) }

const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true })
const jwk = { ...(await exportJWK(publicKey)), kid: "good-rs", alg: "RS256", use: "sig" }

/** The fake IdP (discovery, JWKS, token). The token endpoint returns an ID token with the claims placed just before */
const idp = { issuer: "", claims: {} as Record<string, unknown> }
const server = https.createServer(tls, async (req, res) => {
    const json = (body: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
    if (req.url === "/.well-known/openid-configuration") {
        return json({
            issuer: idp.issuer, jwks_uri: `${idp.issuer}/jwks`,
            authorization_endpoint: `${idp.issuer}/authorize`, token_endpoint: `${idp.issuer}/token`,
            response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
        })
    }
    if (req.url === "/jwks") { return json({ keys: [jwk] }) }
    if (req.url === "/token") { return json({ access_token: "golden-access-token", token_type: "Bearer", expires_in: 300, id_token: await idToken(idp.claims) }) }
    return json({}, 404)
})
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
idp.issuer = `https://127.0.0.1:${(server.address() as AddressInfo).port}`

const idToken = (claims: Record<string, unknown>) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "good-rs" })
    .setIssuer(idp.issuer).setAudience(CLIENT_ID).setIssuedAt().setExpirationTime("5m").sign(privateKey)
const claimsOf = (name: string) => ({ sub: SUB_PREFIX + name, email: `${name}@example.jp`, name })

const authYaml = { type: "oidc", issuer_url: idp.issuer, client_id: CLIENT_ID, client_secret: "x" }
setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump(authYaml))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_first_admin:"

const { Services } = await import("@src/service/index")
const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { Get: GetConfig, Put: PutConfig } = await import("kazamap-shared/helpers/config")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { COOKIE_NAME, getSession } = await import("@src/manager/session")
const { FirstAdminPending, FirstAdminPgRolesOf, IssueCreateUserSetup, IssueFirstAdminSetup, WidestFirstAdminRole } = await import("@src/manager/first_admin")
const { BeginSetupRun, EndSetupRun } = await import("@src/gateway/setup")
const { CheckAuthConfig, SetupFirstAdminPgRoles } = await import("@src/manager/setup/auth")

const audits = captureAuditLogs()
const guest = { userInfo: { user: { isApi: false, role: "guest" } } }
const service = (name: string) => (Services.auth[name] as [Function, unknown])[0]

/** login (whether to attach first_admin=1 intent) -> callback. The redirect target and the new session's contents (uid only as present or absent) */
const signIn = async (name: string, intent = false) => {
    const login = await service("get_login")({ path: ["login"], queryString: intent ? { first_admin: "1" } : {} }, guest)
    const sid = login.cookies?.[0]?.value as string
    const state = new URL(login.redirectTo).searchParams.get("state")!
    idp.claims = claimsOf(name)
    const res = await service("get_callback")(
        { path: ["callback"], queryString: {}, url: `/auth/callback?code=golden-code&state=${encodeURIComponent(state)}` },
        { ...guest, cookies: { [COOKIE_NAME]: sid } })
    if (!res.cookies?.length) { return { redirect: res.redirectTo, status: res.statusCode, cookie: false, guest_session_left: !!(await getSession(sid)) } }
    const newSid = res.cookies[0].value as string
    const session = await getSession(newSid)
    return {
        out: { redirect: res.redirectTo, new_sid: newSid !== sid, role: session?.user?.role, uid: !!session?.user?.uid, pending: session?.pendingFirstAdmin ? { ...session.pendingFirstAdmin, iss: "<idp>" } : undefined },
        sid: newSid,
    }
}

const firstAdmin = async () => (await service("get_first_admin")({ path: [] }, guest)).body?.rows?.[0] ?? (await service("get_first_admin")({ path: [] }, guest)).body

const ticket = async (setup: unknown) => {
    const res = await service("post_first_admin")({ path: ["ticket"], data: { setup } }, guest)
    const value = res.body?.rows?.[0]?.ticket ?? res.body?.ticket
    return { out: value ? { status: res.statusCode ?? 200, ticket: typeof value === "string" && value.length === 43 } : { status: res.statusCode, reason: res.body?.reason }, value: value as string | undefined }
}

/** Claims with the session's hold (sid) or the Bearer user. The new session's contents */
const claim = async (value: unknown, by: { sid?: string, bearer?: { iss: string, sub: string, email?: string, name?: string } }) => {
    const res = await service("post_first_admin")({ path: ["claim"], data: { ticket: value } },
        { ...guest, cookies: by.sid ? { [COOKIE_NAME]: by.sid } : {}, bearerIdentity: by.bearer })
    const user = res.body?.rows?.[0] ?? (res.body?.result === false ? undefined : res.body)
    if (!user || (res.statusCode ?? 200) !== 200) { return { status: res.statusCode, reason: res.body?.reason, control_session_left: by.sid ? !!(await getSession(by.sid)) : undefined } }
    const newSid = res.cookies?.[0]?.value as string | undefined
    return {
        status: 200, role: user.role, uid: !!user.uid,
        new_session: newSid ? { role: (await getSession(newSid))?.user?.role, control_session_left: !!(await getSession(by.sid!)) } : null,
    }
}

/** AuthGateway -> router (Bearer JWT). The status, and the response's role and reason */
const viaGateway = (method: string, reqPath: string, jwt: string, body: unknown = {}) => new Promise<unknown>(resolve => {
    let status = 200
    let sent: unknown
    const done = (b: any) => {
        const u = b?.rows?.[0]
        resolve({ status, ...(u?.role ? { role: u.role } : {}), ...(u && "pending" in u ? { pending: u.pending } : {}), ...(b?.reason ? { reason: b.reason } : {}) })
    }
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: (b: unknown) => { done(b); return res },
        send: (b: unknown) => { sent = b; return res },
        set: () => res, cookie: () => res, redirect: () => res,
        end: () => { done(sent); return res },
        writableEnded: false,
    }
    const req: any = { method, path: reqPath, url: reqPath, cookies: {}, query: {}, headers: { authorization: `Bearer ${jwt}` }, body }
    void AuthGateway(req, res, () => AppRouter(req, res))
})
const bearerOf = async (name: string) => idToken(claimsOf(name))

/** Runs the CLI in a child process (stdin is not a terminal). The reissue value is extracted and replaced with <setup> */
const runCli = (args: string[], env: Record<string, string> = {}) => new Promise<{ exit: number | null, output: string[], setup?: string }>(resolve => {
    const child = spawn("npx", ["tsx", "src/cli.ts", ...args], {
        cwd: API_DIR, env: { ...process.env, CONFIG_DIR: configDir, FORCE_COLOR: "0", NO_COLOR: "1", ...env }, stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { out += d })
    child.on("close", exit => {
        const setup = out.match(/#setup=([A-Za-z0-9_-]+)/)?.[1]
        const output = out.split("\n").map(l => l.replace(/\x1b\[[0-9;]*m/g, "")
            .replace(/#setup=[A-Za-z0-9_-]+/, "#setup=<setup>")
            .replace(/\d{4}-\d{2}-\d{2}[ T][\d:.+\-Z]+/g, "<time>")
            .replace(/^(\[CLI_AUDIT\]|\[AUTH_AUDIT\]).*/, "$1 …")
            .trimEnd()).filter(Boolean)
            // Environment noise (Node TLS warnings, dotenvx notices; the tip changes on every run) is not CLI output, so it is removed
            .filter(l => !/^\(node:\d+\) Warning: |^\(Use `node --trace-warnings|injected env \(/.test(l))
        resolve({ exit, output, setup: setup ? decodeURIComponent(setup) : undefined })
    })
})

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const users = async () => (await admin.query(
    `SELECT subject, role FROM ${SYSTEM_SCHEMA}.users_live WHERE subject LIKE $1 ORDER BY subject`, [`${SUB_PREFIX}%`])).rows
const claims = async () => Number((await admin.query(`SELECT COUNT(1) FROM ${SYSTEM_SCHEMA}.first_admin_claims`)).rows[0].count)
const cleanup = async () => {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.first_admin_claims`)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE subject LIKE $1`, [`${SUB_PREFIX}%`])
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.users_live`)
}
/** An audit row (iss as <idp>) */
const takeAudits = () => audits.take().filter(a => a.tag === "[AUTH_AUDIT]").map(a => ({ ...a, ...(a.iss ? { iss: "<idp>" } : {}) }))
const result: Record<string, unknown> = {}

try {
    await cleanup()
    await Redis.Clear()

    result["01 not waiting (as before)"] = {
        "GET /auth/first_admin": await firstAdmin(),
        "new person's callback (created as user)": (await signIn("plain")).out ?? null,
        "new person's Bearer JWT (created as user)": await viaGateway("GET", "/auth/me", await bearerOf("plain-bearer")),
        "ticket (not waiting)": (await ticket("anything")).out,
        "users": await users(),
    }

    const setup1 = await IssueFirstAdminSetup("setup")
    result["02 while waiting (after the setup right is issued)"] = {
        "GET /auth/first_admin": await firstAdmin(),
        "callback of a new person with no intent (not created; held and sent to /first-admin)": (await signIn("blocked")).out,
        "existing person's callback (unchanged)": (await signIn("plain")).out,
        "new person's Bearer JWT: /auth/me is 403": await viaGateway("GET", "/auth/me", await bearerOf("blocked-bearer")),
        "new person's Bearer JWT: GET /auth/first_admin is let through": await viaGateway("GET", "/auth/first_admin", await bearerOf("blocked-bearer")),
        "existing person's Bearer JWT (unchanged)": await viaGateway("GET", "/auth/me", await bearerOf("plain-bearer")),
        "users (blocked is not created)": await users(),
        "audit": takeAudits(),
    }

    const wrong = await ticket("not-the-setup-right")
    const t1 = await ticket(setup1)
    const t2 = await ticket(setup1)
    const intent = await signIn("first", true)
    result["03 ticket and claim (the callback's hold)"] = {
        "wrong setup right": wrong.out,
        "matching (first)": t1.out,
        "matching (reissued)": t2.out,
        "callback with intent (held and sent to /first-admin)": intent.out,
        "not created at the hold stage": await users(),
        "a different ticket creates nothing": await claim("wrong-ticket", { sid: intent.sid }),
        "the ticket from before the reissue is unusable": await claim(t1.value, { sid: intent.sid }),
        "no hold and no Bearer": await claim(t2.value, {}),
        "becomes admin with the reissued ticket": await claim(t2.value, { sid: intent.sid }),
        "not waiting after use": { ...(await firstAdmin()), claims: await claims() },
        "second use of the same ticket (by a different person)": await claim(t2.value, { bearer: { iss: idp.issuer, sub: `${SUB_PREFIX}second` } }),
        "after use, a new person is created as user": (await signIn("after")).out,
        "users": await users(),
        "audit": takeAudits(),
    }

    const setup2 = await IssueFirstAdminSetup("setup")
    const t3 = await ticket(setup2)
    const raceA = await signIn("race-a", true)
    const raceB = await signIn("race-b", true)
    const raced = await Promise.all([claim(t3.value, { sid: raceA.sid }), claim(t3.value, { sid: raceB.sid })])
    result["04 two simultaneous claims (only one becomes admin)"] = {
        "result (count of successes, count of not waiting)": {
            ok: raced.filter(r => r.status === 200).length,
            not_pending: raced.filter(r => r.reason === "not_pending").length,
        },
        "number of race admins": (await users()).filter(u => u.subject.includes("race") && u.role === "admin").length,
        "number of race users (the loser is not created)": (await users()).filter(u => u.subject.includes("race")).length,
        "claims": await claims(),
    }
    takeAudits()

    const statusIdle = await runCli(["first-admin", "status"])
    const setup3 = await IssueFirstAdminSetup("setup")
    const statusWaiting = await runCli(["first-admin", "status"])
    const cancelNoYes = await runCli(["first-admin", "cancel"])
    const cancel = await runCli(["first-admin", "cancel", "--yes"])
    result["05 CLI status and cancel"] = {
        "status (not waiting)": statusIdle,
        "status (waiting)": statusWaiting,
        "cancel (no --yes, not a terminal)": cancelNoYes,
        "cancel --yes": cancel,
        "not waiting after cancel": { ...(await firstAdmin()), claims: await claims() },
        "the setup right is unusable after cancel": (await ticket(setup3)).out,
        "after cancel, a new person is created as user": (await signIn("after-cancel")).out,
        "cancel (not waiting)": await runCli(["first-admin", "cancel", "--yes"]),
    }

    const reissue1 = await runCli(["first-admin", "reissue", "--yes"])
    const reissue2 = await runCli(["first-admin", "reissue", "--yes"])
    const t4 = await ticket(reissue2.setup)
    const promote = await signIn("plain", true)
    result["06 CLI reissue (can be issued even when an admin exists and then the lock applies; promotes an existing person to admin)"] = {
        "reissue (an admin exists)": { exit: reissue1.exit, output: reissue1.output },
        "reissue (replaces)": { exit: reissue2.exit, output: reissue2.output },
        "the replaced setup right is unusable": (await ticket(reissue1.setup)).out,
        "status": await runCli(["first-admin", "status"]),
        "the lock applies (a new person with no intent is only held)": (await signIn("blocked-reissue")).out,
        "ticket with the new setup right": t4.out,
        "an existing person is held too if they have intent": promote.out,
        "promotes an existing person (user) to admin": await claim(t4.value, { sid: promote.sid }),
        "users": await users(),
        "audit": takeAudits(),
    }

    const reissue3 = await runCli(["first-admin", "reissue", "--yes"])
    const t5 = await ticket(reissue3.setup)
    result["07 claim with a Bearer JWT (the firebase path)"] = {
        "new person's Bearer: /auth/me is 403": await viaGateway("GET", "/auth/me", await bearerOf("bearer-admin")),
        "different ticket": await viaGateway("POST", "/auth/first_admin/claim", await bearerOf("bearer-admin"), { ticket: "wrong" }),
        "admin with the matching ticket": await viaGateway("POST", "/auth/first_admin/claim", await bearerOf("bearer-admin"), { ticket: t5.value }),
        "/auth/me afterwards": await viaGateway("GET", "/auth/me", await bearerOf("bearer-admin")),
        "users": await users(),
        "audit": takeAudits(),
    }

    const setup4 = await IssueFirstAdminSetup("setup")
    const t6 = await ticket(setup4)
    const someone = { iss: idp.issuer, sub: `${SUB_PREFIX}guess` }
    const guesses = []
    for (let i = 0; i < 10; i++) { guesses.push((await claim(`guess-${i}`, { bearer: someone })).reason) }
    result["08 rate limit (ticket and claim are counted under the same key)"] = {
        "10 misses after a ticket passed": guesses,
        "the 11th is over the limit even with a matching ticket": await claim(t6.value, { bearer: someone }),
        "ticket is over the limit too": (await ticket(setup4)).out,
        "no guess in users": (await users()).filter(u => u.subject.includes("guess")).length,
    }
    await Redis.Clear()
    takeAudits()

    PutConfig("auth", { type: "password", min_length: 12 })
    result["09 auth.yaml is password (does not wait even if a row remains)"] = {
        "GET /auth/first_admin": await firstAdmin(),
        "ticket": (await ticket("anything")).out,
        "CLI status": await runCli(["first-admin", "status"]),
        "CLI reissue is an error": await runCli(["first-admin", "reissue", "--yes"]),
    }
    PutConfig("auth", authYaml)
    takeAudits()

    // When auth type is switched by saving system settings (PUT /setup)
    const putSetup = async (auth: Record<string, unknown>) => {
        const chunks: string[] = []
        const res = { setHeader() {}, flushHeaders() {}, write(s: string) { chunks.push(s) }, status() { return res }, end() {} }
        await (Services.setup.put_index as [Function, unknown])[0]({ data: { auth }, response: res }, { userInfo: { user: { isApi: false, role: "admin", uid: "GOLD-ENAD-MIN0-0001" } } })
        const done = chunks.filter(c => c.startsWith("event: done")).map(c => _.parseJSON(c.replace(/^event: done\ndata: /, "")) as { first_admin_setup?: string })
        const last = chunks.filter(c => c.startsWith("data: ")).at(-1)
        return { status: last ? _.parseJSON(last.slice(6)) : null, done: done.length, setup: done[0]?.first_admin_setup }
    }
    PutConfig("auth", { type: "password", min_length: 12 })
    const toOidc = await putSetup(authYaml)
    const t7 = await ticket(toOidc.setup)
    const sameType = await putSetup(authYaml)
    result["10 when auth type is switched in system settings (PUT /setup)"] = {
        "password -> oidc: done returns the setup right": { status: toOidc.status, done: toOidc.done, setup: toOidc.setup ? "<setup>" : null },
        "waiting after the switch": { ...(await firstAdmin()), claims: await claims() },
        "ticket with the returned setup right": t7.out,
        "saved again as oidc: not returned, the mark remains": { status: sameType.status, done: sameType.done, claims: await claims() },
        "audit": takeAudits(),
    }

    // Strict mode. The roles need not exist in the DB (the mark and users only hold names; whether they are usable is up to role_required)
    const VIEWER = "golden_fa_viewer"
    const EDITOR = "golden_fa_editor"
    const dbConfig = GetConfig("db") as Record<string, any>
    const claimRow = async () => (await admin.query(`SELECT pg_roles, pg_role FROM ${SYSTEM_SCHEMA}.first_admin_claims`)).rows
    const rolesOf = async (name: string) => (await admin.query(
        `SELECT role, pg_roles, pg_role FROM ${SYSTEM_SCHEMA}.users_live WHERE subject = $1`, [SUB_PREFIX + name])).rows[0] ?? null
    dbConfig.sql_mode = "strict"
    dbConfig.roles = { [VIEWER]: { user: `${VIEWER}_login`, password: "x" }, [EDITOR]: { user: `${EDITOR}_login`, password: "x" } }
    try {
        await Redis.Clear()
        const names = [VIEWER, EDITOR]
        result["11 how the first admin's roles are read (FirstAdminPgRolesOf)"] = {
            "simple, omitted": FirstAdminPgRolesOf(undefined, null),
            "simple, specified (has no effect, so not allowed)": FirstAdminPgRolesOf({ pg_roles: [VIEWER] }, null),
            "strict, omitted (all roles, default is the first)": FirstAdminPgRolesOf(undefined, names),
            "strict, omitted (default is preferred)": FirstAdminPgRolesOf(undefined, names, { preferred: EDITOR }),
            "strict, preferred is not in roles": FirstAdminPgRolesOf(undefined, names, { preferred: "nope" }),
            "strict, specified": FirstAdminPgRolesOf({ pg_roles: [EDITOR, VIEWER, EDITOR], pg_role: EDITOR }, names),
            "strict, default only": FirstAdminPgRolesOf({ pg_role: VIEWER }, names),
            "strict, empty set": FirstAdminPgRolesOf({ pg_roles: [] }, names),
            "strict, not in roles": FirstAdminPgRolesOf({ pg_roles: [VIEWER, "other"] }, names),
            "strict, default is not in the set": FirstAdminPgRolesOf({ pg_roles: [VIEWER], pg_role: EDITOR }, names),
            "strict, wrong shape (string)": FirstAdminPgRolesOf("viewer", names),
            "strict, wrong shape (set is a string)": FirstAdminPgRolesOf({ pg_roles: VIEWER }, names),
        }

        const createRoles = [{ pg_role: "viewer", access: "read" }, { pg_role: "editor", access: "write" }]
        const builtinDb = { sql_mode: "strict", create_roles: createRoles, roles: { viewer: { user: "viewer_login", password: "p" }, editor: { user: "editor_login", password: "p" } } }
        const firebase = { type: "firebase", project_id: "golden" }
        result["12 auth.first_admin of POST /setup (SetupFirstAdminPgRoles, CheckAuthConfig)"] = {
            "built-in DB, omitted (default is the first writable role)": SetupFirstAdminPgRoles(firebase, builtinDb),
            "built-in DB, specified": SetupFirstAdminPgRoles({ ...firebase, first_admin: { pg_roles: ["viewer"], pg_role: "viewer" } }, builtinDb),
            "simple, omitted": SetupFirstAdminPgRoles(firebase, { host: "x" }),
            "check: firebase, strict, valid": await CheckAuthConfig({ ...firebase, first_admin: { pg_roles: ["editor"] } }, { db: builtinDb }),
            "check: firebase, strict, not in roles": await CheckAuthConfig({ ...firebase, first_admin: { pg_roles: ["admin"] } }, { db: builtinDb }),
            "check: firebase, strict, default is not in the set": await CheckAuthConfig({ ...firebase, first_admin: { pg_roles: ["viewer"], pg_role: "editor" } }, { db: builtinDb }),
            "check: firebase, simple, specified": await CheckAuthConfig({ ...firebase, first_admin: { pg_roles: ["viewer"] } }, { db: { host: "x" } }),
            "check: password is not looked at (it is done in POST /setup/user)": await CheckAuthConfig({ type: "password", first_admin: "x" }, { db: builtinDb }),
        }

        // An omitted mark (strict, so all roles; the default is the first) -> make the new user admin
        const setupA = await IssueFirstAdminSetup("setup")
        const rowA = await claimRow()
        const tA = await ticket(setupA)
        const newcomer = await signIn("strict-new", true)
        const claimedNew = await claim(tA.value, { sid: newcomer.sid })
        // A specified mark -> recreating (CLI) copies the previous mark -> add roles to an existing admin (promoted in 06, no roles)
        await IssueFirstAdminSetup("setup", undefined, { roles: [EDITOR], defaultRole: EDITOR })
        const reissued = await runCli(["first-admin", "reissue", "--yes"])
        const rowB = await claimRow()
        const tB = await ticket(reissued.setup)
        const promoteStrict = await signIn("plain", true)
        const before = await rolesOf("plain")
        const claimedPlain = await claim(tB.value, { sid: promoteStrict.sid })
        // An existing admin (with roles) gets a mark with another role -> added; the default does not change
        await IssueFirstAdminSetup("setup", undefined, { roles: [VIEWER], defaultRole: VIEWER })
        const tC = await ticket((await runCli(["first-admin", "reissue", "--yes"])).setup)
        const again = await signIn("plain", true)
        const claimedAgain = await claim(tC.value, { sid: again.sid })
        // Recreating when there is no previous mark (removed by claim): in strict mode all of roles, default first (the CLI child reads the golden's db.yaml = simple, so this runs in-process).
        // Then promote the existing user (created in 03, no roles) to admin -> the mark's roles are attached
        await IssueFirstAdminSetup("cli")
        const rowD = await claimRow()
        const tD = await ticket(await IssueFirstAdminSetup("cli"))
        const userBefore = await rolesOf("after")
        const promoteUser = await signIn("after", true)
        const claimedUser = await claim(tD.value, { sid: promoteUser.sid })
        result["13 strict-mode mark and claim"] = {
            "roles of the omitted mark": rowA,
            "new person's claim": claimedNew,
            "new person's roles (all of the mark's, default is the first)": await rolesOf("strict-new"),
            "recreating (CLI) copies the previous mark's roles": rowB,
            "existing admin, no roles (before claim)": before,
            "existing admin, no roles: claim": claimedPlain,
            "existing admin's roles (the mark's roles are added, default is the mark's)": await rolesOf("plain"),
            "existing admin with roles: claim (a mark with another role)": claimedAgain,
            "existing admin with roles: roles (added, default unchanged)": await rolesOf("plain"),
            "recreating when there is no previous mark (all of roles)": rowD,
            "existing user (before claim)": userBefore,
            "existing user's claim": claimedUser,
            "existing user's roles (promoted to admin and given the mark's roles)": await rolesOf("after"),
            "audit": takeAudits(),
        }

        // How POST /setup/user (password) reads its input. A user exists, so it does not get as far as creating one (a reading error is returned before counting)
        PutConfig("auth", { type: "password", min_length: 12 })
        const postUser = async (extra: Record<string, unknown>) => {
            const res = await (Services.setup.post_user as [Function, unknown])[0]({ data: { email: "golden-fa@example.jp", password: "Golden-pass-1234", ...extra } }, guest)
            return { status: res.statusCode ?? 200, reason: res.body?.reason }
        }
        result["14 roles of POST /setup/user"] = {
            "not in roles": await postUser({ pg_roles: ["other"] }),
            "default is not in the set": await postUser({ pg_roles: [VIEWER], pg_role: EDITOR }),
            "wrong shape": await postUser({ pg_roles: "x" }),
            "valid (goes on to creating; setup_mismatch because there is no registration mark)": await postUser({ pg_roles: [VIEWER, EDITOR], pg_role: EDITOR }),
            "GET /setup/pg_roles (a user exists)": await (async () => {
                const res = await (Services.setup.get_pg_roles as [Function, unknown])[0]({ path: [] }, guest)
                return { status: res.statusCode ?? 200, reason: res.body?.reason }
            })(),
        }

        // The mark for registering the first user with password: POST /setup/user requires the value that POST /setup returns in done.
        // The mark is first_admin_claims (it holds no roles). The mark is checked first (a caller without it is not even told whether users exist). Even with a matching mark, if a user exists it is already_initialized and
        // nothing changes (the mark remains). While setup is running it is setup_in_progress (POST /setup/user, GET /setup/pg_roles)
        {
            takeAudits()
            await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.first_admin_claims`)
            const noClaim = await postUser({ setup: "x" })
            const setup = await IssueCreateUserSetup()
            const row = await claimRow()
            const pending = await FirstAdminPending()
            const wrong = await postUser({ setup: setup.slice(0, -1) + (setup.endsWith("A") ? "B" : "A") })
            const none = await postUser({})
            const right = await postUser({ setup })
            const rowAfter = await claimRow()
            BeginSetupRun()
            let running: Record<string, unknown>
            try {
                running = {
                    "POST /setup/user": await postUser({ setup }),
                    "GET /setup/pg_roles": await (async () => {
                        const res = await (Services.setup.get_pg_roles as [Function, unknown])[0]({ path: [] }, guest)
                        return { status: res.statusCode ?? 200, reason: res.body?.reason }
                    })(),
                    "second BeginSetupRun": BeginSetupRun(),
                }
            } finally {
                EndSetupRun()
            }
            result["16 registration mark for the first user with password"] = {
                "no mark": noClaim,
                "mark row (holds no roles)": row,
                "with password, OIDC sign-in is not blocked (FirstAdminPending)": pending,
                "wrong value": wrong,
                "not sent": none,
                "correct value (already_initialized because a user exists)": right,
                "the mark remains after already_initialized": rowAfter.length,
                "while setup is running": running,
                "audit": takeAudits(),
            }
            await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.first_admin_claims`)
        }
        PutConfig("auth", authYaml)

        // The default role is the widest one on every path (the first role that can CREATE in the import schema).
        // Before, only POST /setup/user used the widest one, while POST /setup (an existing DB) and recreating the mark (settings, CLI) used the first of roles.
        // Real roles and schemas are needed, so only this part is created in the DB (the first role only reads; the second can CREATE)
        const W_VIEWER = "golden_fa_w_viewer"
        const W_EDITOR = "golden_fa_w_editor"
        const W_SCHEMA = "golden_fa_widest"
        const appBefore = GetConfig("app") as Record<string, any> | undefined
        const dropWidest = async () => {
            await admin.query(`DROP SCHEMA IF EXISTS ${W_SCHEMA} CASCADE`)
            for (const r of [W_VIEWER, W_EDITOR]) { await admin.query(`DROP ROLE IF EXISTS ${r}`) }
        }
        await dropWidest()
        for (const r of [W_VIEWER, W_EDITOR]) { await admin.query(`CREATE ROLE ${r} NOLOGIN`) }
        await admin.query(`CREATE SCHEMA ${W_SCHEMA}`)
        await admin.query(`GRANT USAGE, CREATE ON SCHEMA ${W_SCHEMA} TO ${W_EDITOR}`)
        await admin.query(`GRANT USAGE ON SCHEMA ${W_SCHEMA} TO ${W_VIEWER}`)
        const rolesBefore = dbConfig.roles
        dbConfig.roles = { [W_VIEWER]: { user: `${W_VIEWER}_login`, password: "x" }, [W_EDITOR]: { user: `${W_EDITOR}_login`, password: "x" } }
        PutConfig("app", { ...(appBefore || {}), import: { ...(appBefore?.import || {}), default_schema: W_SCHEMA } })
        try {
            const wNames = [W_VIEWER, W_EDITOR]
            await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.first_admin_claims`)
            await IssueFirstAdminSetup("cli")
            const reissuedRow = await claimRow()
            const existingDb = { sql_mode: "strict", roles: dbConfig.roles }
            const widest = await WidestFirstAdminRole(wNames)
            await admin.query(`REVOKE CREATE ON SCHEMA ${W_SCHEMA} FROM ${W_EDITOR}`)
            await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.first_admin_claims`)
            await IssueFirstAdminSetup("cli")
            const noWritableRow = await claimRow()
            result["15 the default role is the widest one"] = {
                "widest (WidestFirstAdminRole)": widest ?? null,
                "recreating when there is no previous mark (settings, CLI): default is a role that can CREATE": reissuedRow,
                "POST /setup, existing DB, omitted: default is a role that can CREATE": SetupFirstAdminPgRoles(firebase, existingDb, { widest }),
                "POST /setup, built-in DB: a writable one in create_roles comes first": SetupFirstAdminPgRoles(firebase, builtinDb, { widest: "viewer" }),
                "POST /setup, specified stays as specified": SetupFirstAdminPgRoles({ ...firebase, first_admin: { pg_roles: [W_VIEWER], pg_role: W_VIEWER } }, existingDb, { widest }),
                "no role can CREATE: the first one": noWritableRow,
            }
        } finally {
            await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.first_admin_claims`)
            PutConfig("app", appBefore ?? {})
            dbConfig.roles = rolesBefore
            await dropWidest()
        }

        dbConfig.sql_mode = "simple"
        delete dbConfig.roles
        result["14 roles of POST /setup/user"] = {
            ...(result["14 roles of POST /setup/user"] as object),
            "simple, specified (has no effect, so not allowed)": await (async () => {
                PutConfig("auth", { type: "password", min_length: 12 })
                try { return await postUser({ pg_roles: [VIEWER] }) } finally { PutConfig("auth", authYaml) }
            })(),
        }
    } finally {
        dbConfig.sql_mode = "simple"
        delete dbConfig.roles
    }
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Close()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(certDir, { recursive: true, force: true })
}

compareGolden(GOLDEN_PATH, result)
