// Golden test for the endpoint that reads the current settings and for writes that keep secrets unchanged.
//
// - MaskSecrets: turns the secrets in the table (shared/setup/secrets.ts) into { $secret: path }. Empty, missing, or only ${KZ_ENV_...} are not hidden
// - GET /setup/current: shape of values (redis has user and database; mail is a separate section). No secret value string appears anywhere in the response. ${ENV} is not expanded
// - RestoreSecrets: a marker returns to the current value; a rewritten value stays; a marker whose destination (bound) changed, a marker whose protection (keptOn: redis tls, mail secure) was turned off, a marker at a place not in the table, a marker pointing at another row's secret,
//   and a marker without an original value are errors. Even if webhooks are reordered or removed, each keeps its own secret
// - PUT /setup: saving with markers keeps the secrets; rewriting changes them; a marker whose destination changed is SECRET_REENTER_REQUIRED and nothing is written
// - Records (config_changes): only sections and keys, no values or secrets. Nothing is recorded when nothing changed
// - The connection test endpoints (valid_mail, check) are also checked with markers restored
// - A null app section in PUT /setup is removed (a section removed from YAML on the settings screen, or when mail is no longer used)
// - Encrypting config secrets: in a setup without encryption GET /system/config_secrets lists no plain text and does not touch keys; "encrypt" is 409.
//   After writing encrypt_secrets: true in db.yaml, PUT /setup leaves no plain text in app.yaml (nor in .bak); GET /setup/current keeps markers (no ciphertext returned either);
//   unchanged secrets keep the previous ciphertext; "encrypt" rewrites the plain text of db, redis and auth and deletes .bak files that still hold plain text
// - ai: GET returns the ai of app.yaml as a separate section (api_key is a marker; ${KZ_ENV_...} is not hidden). An ai marker is not restored when provider or base_url
//   changed (SECRET_REENTER_REQUIRED, nothing written). PUT ai writes to the ai of app.yaml; wrong shapes are not written; user_key is kept even for "do not use"
// That non-admins and admin API keys get 403 is checked in section 10 of api_keys.ts (it goes through the router)
//
//   cd api && npx tsx test/golden/setup_current.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; config_changes is used: npm run golden:bootstrap). Does not reach Redis or SMTP

import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, RunService, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_current.golden.json")

const ADMIN_UID = "GOLD-SCUR-ADMN-0001"

// Secret values (strings that must not appear anywhere in responses or records)
const SECRETS = {
    db: "golden-db-password-xyz",
    roleDb: "golden-role-password-xyz",
    sslKey: "-----BEGIN PRIVATE KEY-----golden",
    redis: "golden-redis-password-xyz",
    oidc: "golden-oidc-secret-xyz",
    ai: "golden-ai-key-xyz",
    mail: "golden-mail-pass-xyz",
    slack: "https://hooks.slack.com/services/GOLDEN/SLACK",
    bot: "xoxb-golden-bot-token",
    json: "https://hooks.example.jp/golden-json",
    header: "Bearer golden-header-token",
}
process.env.KZ_ENV_GOLDEN_CUR_OIDC = "expanded-must-not-appear"

const APP = {
    cors: false,
    tile_server_endpoint: "/tiles",
    ai: { provider: "anthropic", api_key: SECRETS.ai, model: "m" },
    notify: {
        email: { to: ["admin@example.jp"] },
        webhooks: [
            { type: "slack", url: SECRETS.slack },
            { type: "slack_bot", token: SECRETS.bot, channel: "C1" },
            { type: "json", url: SECRETS.json, headers: { Authorization: SECRETS.header } },
        ],
    },
    mail: { host: "smtp.example.jp", port: 587, user: "kazamap", pass: SECRETS.mail, from: "kazamap <noreply@example.jp>" },
}

// Where the config secret keys live (used by section 12; not touched while the setup has no encryption)
const keyDir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-keys-"))
process.env.KZ_CONFIG_KEY_FILE = path.join(keyDir, "keys", "config.key")
for (const k of ["BUILTIN_REDIS_INTERNAL_URL", "KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN"]) { delete process.env[k] }

// ssl is not written (the golden DB does not accept SSL; ssl.key is checked in section 01)
setupConfig(APP, { roles: { analyst: { user: "analyst_login", password: SECRETS.roleDb } } })
const configDir = process.env.CONFIG_DIR!
const writeYaml = (key: string, data: unknown) => writeFileSync(path.join(configDir, `${key}.yaml`), yaml.dump(data))
const readYaml = (key: string) => yaml.load(readFileSync(path.join(configDir, `${key}.yaml`), "utf-8")) as any
// The real db.yaml password (used for the golden connection) is also treated as a secret
const dbPassword = readYaml("db").password as string
writeYaml("redis", { host: "redis.internal", port: 6379, username: "default", password: SECRETS.redis, db: 3, tls: true })
writeYaml("auth", { type: "oidc", issuer_url: "https://idp.example.jp", client_id: "${KZ_ENV_GOLDEN_CUR_OIDC}", client_secret: SECRETS.oidc })

const { MaskSecrets, RestoreSecrets } = await import("kazamap-shared/setup/secrets")
const { default: SetupService } = await import("@src/service/setup")
const { default: SystemService } = await import("@src/service/system")
const { SetMailTransport } = await import("@src/manager/mail")
const { ChangedKeys } = await import("@src/manager/setup/audit")
const { Close } = await import("kazamap-shared/helpers/db")

const mailLog: unknown[] = []
SetMailTransport({
    send: async () => { throw new Error("must not send") },
    verifySmtp: async mail => { mailLog.push({ host: mail.host, pass: mail.pass === SECRETS.mail ? "<kept>" : mail.pass ? "<other>" : null }) },
    getSesAccount: async () => ({ sendingEnabled: true, productionAccessEnabled: true }),
})

const service = SetupService()
const adminEvent = { userInfo: { user: { isApi: false, role: "admin", uid: ADMIN_UID } } }

/** Whether any secret value appears in the response JSON (returns its name if so). */
const leaked = (value: unknown) => {
    const text = JSON.stringify(value)
    return [...Object.entries(SECRETS), ["dbPassword", dbPassword], ["expandedEnv", process.env.KZ_ENV_GOLDEN_CUR_OIDC!]]
        .filter(([, s]) => text.includes(s)).map(([k]) => k)
}

/** The current revision (revision of GET /setup/current). */
const revision = async () => (await RunService(service.get_current, {}, adminEvent)).body.rows[0].revision as string

/** Runs PUT /setup and returns the last SSE state and the result. */
const put = async (body: Record<string, unknown>) => {
    const r = await RunService(service.put_index, { data: body }, adminEvent)
    const events = r.text!.split("\n\n").filter(Boolean).map(e => JSON.parse(e.replace(/^data: /, "")))
    return { status: r.statusCode, last: events.at(-1) }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
await admin.query(resetSql(["golden_reader"]))
await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.config_changes WHERE created_user_uid = $1`, [ADMIN_UID])
const changes = async () => (await admin.query(
    `SELECT kind, section, keys, created_user_uid, db_case, db_before, db_after FROM ${SYSTEM_SCHEMA}.config_changes WHERE created_user_uid = $1 ORDER BY id`, [ADMIN_UID],
)).rows

const run = async () => {
    const out: Record<string, unknown> = {}

    out["01 MaskSecrets"] = {
        "app": MaskSecrets("app", APP),
        "empty, missing, and environment variable names only are not masked": MaskSecrets("mail", { host: "h", pass: "" }),
        "environment variable name only": MaskSecrets("auth", { type: "oidc", client_secret: "${KZ_ENV_OIDC_SECRET}" }),
        "names mixed with text are masked": MaskSecrets("auth", { type: "oidc", client_secret: "x${KZ_ENV_OIDC_SECRET}" }),
        "names not starting with KZ_ENV_ are masked": MaskSecrets("redis", { host: "h", password: "${REDIS_PASSWORD}" }),
        "db ssl.key, passphrase, pfx (ca and cert are not masked)": MaskSecrets("db", { host: "h", ssl: { rejectUnauthorized: false, key: SECRETS.sslKey, passphrase: "pp", pfx: "pfx", cert: "-----BEGIN CERTIFICATE-----public" } }),
        "ssl in roles too": MaskSecrets("db", { host: "h", roles: { a: { password: "p", ssl: { key: "k", ca: "public-ca" } } } }),
        "password and ssl of render (the rendering user) too": MaskSecrets("db", { host: "h", render: { user: "kazamap_render", password: "p", ssl: { key: "k", ca: "public-ca" } } }),
        "does not modify the original value": (() => { const v = { pass: "p" }; MaskSecrets("mail", v); return v })(),
    }

    const current = await RunService(service.get_current, {}, adminEvent)
    out["02 GET /setup/current"] = {
        // revision is built from the file mtime etc., so only the shape is checked
        "response": { ...current, body: { ...current.body, rows: current.body.rows.map((r: any) => ({ ...r, revision: /^[0-9a-f]{16}$/.test(r.revision) ? "<16-digit hex>" : r.revision })) } },
        "no secret value is exposed": leaked(current),
        "${ENV} is not expanded": current.body?.rows?.[0]?.values?.auth?.client_id,
        "admin only, API keys not allowed": service.get_current[1],
    }

    // ---------------------------------------------------------------- the bundled Redis (the settings screen compares the saved values with it)
    const builtinOf = async (url?: string) => {
        if (url === undefined) { delete process.env.BUILTIN_REDIS_INTERNAL_URL } else { process.env.BUILTIN_REDIS_INTERNAL_URL = url }
        const r = await RunService(service.get_current, {}, adminEvent)
        delete process.env.BUILTIN_REDIS_INTERNAL_URL
        return { builtin_redis: r.body.rows[0].builtin_redis ?? null, leaked: leaked(r) }
    }
    out["02b GET /setup/current builtin_redis"] = {
        "no env var": await builtinOf(),
        "unreadable env var": await builtinOf("not a url"),
        "unreadable env var (a % that is not percent-encoded)": await builtinOf("redis://:50%off@redis-app:6379/0"),
        "without a password": await builtinOf("redis://redis-app:6379/0"),
        "the password is not returned, only that there is one": await builtinOf(`rediss://app:${SECRETS.redis}@redis-app:6380/2`),
    }

    // ---------------------------------------------------------------- RestoreSecrets
    const appNow = APP
    const masked = MaskSecrets("app", appNow) as any
    const hooks = masked.notify.webhooks
    const restore = (section: Parameters<typeof RestoreSecrets>[0], value: unknown, cur: unknown) => {
        const r = RestoreSecrets(section, value, cur)
        return { errors: r.errors, value: r.errors.length ? undefined : r.value }
    }
    const keptOf = (v: any) => v && JSON.parse(JSON.stringify(v, (_k, x) => Object.values(SECRETS).includes(x) ? `<${Object.entries(SECRETS).find(([, s]) => s === x)![0]}>` : x))
    out["03 RestoreSecrets"] = {
        "unchanged placeholder keeps the current value": keptOf(restore("app", masked, appNow).value),
        "a rewritten value is kept as is": keptOf(restore("mail", { ...masked.mail, pass: "new-pass" }, appNow.mail).value),
        "a placeholder with a changed destination (host) is an error": restore("mail", { ...masked.mail, host: "evil.example" }, appNow.mail).errors,
        "a placeholder with a changed port is also an error": restore("mail", { ...masked.mail, port: 2525 }, appNow.mail).errors,
        "a placeholder with a changed ai base_url is an error": restore("app", { ...masked, ai: { ...masked.ai, base_url: "https://evil.example" } }, appNow).errors,
        "ai section: unchanged placeholder keeps the current value": keptOf(restore("ai", MaskSecrets("ai", appNow.ai), appNow.ai).value),
        "ai section: a placeholder with a changed provider is not restored": restore("ai", { ...MaskSecrets("ai", appNow.ai), provider: "openai" }, appNow.ai).errors,
        "ai section: a placeholder with an added base_url is not restored": restore("ai", { ...MaskSecrets("ai", appNow.ai), base_url: "https://evil.example" }, appNow.ai).errors,
        "ai section: environment variable names only are not masked": MaskSecrets("ai", { provider: "anthropic", api_key: "${KZ_ENV_ANTHROPIC_API_KEY}" }),
        "a client_secret placeholder with a changed issuer_url is an error": restore("auth", { type: "oidc", issuer_url: "https://evil.example", client_secret: { $secret: "client_secret" } }, { type: "oidc", issuer_url: "https://idp", client_secret: SECRETS.oidc }).errors,
        "a placeholder in a place not in the table is an error (client_secret in issuer_url)": restore("auth", { type: "oidc", issuer_url: { $secret: "client_secret" }, client_secret: { $secret: "client_secret" } }, { type: "oidc", issuer_url: "https://idp", client_secret: SECRETS.oidc }).errors,
        "a placeholder pointing at another row's secret is an error (token in headers)": restore("app", { notify: { webhooks: [{ type: "json", url: { $secret: "notify.webhooks.2.url" }, headers: { $secret: "notify.webhooks.1.token" } }] } }, appNow).errors,
        "a placeholder without an original value is an error": restore("redis", { host: "h", password: { $secret: "password" } }, { host: "h" }).errors,
        "redis: a placeholder is an error when tls is turned off": [{}, { tls: false }].map(tls => restore("redis", { host: "h", port: 6379, password: { $secret: "password" }, ...tls }, { host: "h", port: 6379, password: SECRETS.redis, tls: true }).errors),
        // The settings screen warns with the same function while it only has the masked values (setup_wizard/sections/redis.tsx)
        "redis: the masked values give the same answer as the real ones (unchanged, tls off, host, port, DB number)": [{}, { tls: undefined }, { host: "other" }, { port: 6380 }, { database: 3 }].map(patch => {
            const real = { host: "h", port: 6379, database: 0, password: SECRETS.redis, tls: true }
            const value = { ...MaskSecrets("redis", real), ...patch }
            return { onScreen: restore("redis", value, MaskSecrets("redis", real)).errors, inApi: restore("redis", value, real).errors }
        }),
        "redis: a placeholder passes when tls stays on, is turned on or stays off": [[true, true], [undefined, true], [false, true], [false, undefined]].map(([from, to]) => restore("redis", { host: "h", port: 6379, password: { $secret: "password" }, tls: to }, { host: "h", port: 6379, password: SECRETS.redis, tls: from }).errors),
        "mail: a placeholder is an error when secure is turned off": [{}, { secure: false }].map(secure => restore("mail", { host: "h", port: 465, pass: { $secret: "pass" }, ...secure }, { host: "h", port: 465, pass: SECRETS.mail, secure: true }).errors),
        "mail: a placeholder passes when secure stays on, is turned on or stays off": [[true, true], [undefined, true], [false, true], [false, undefined]].map(([from, to]) => restore("mail", { host: "h", port: 465, pass: { $secret: "pass" }, secure: to }, { host: "h", port: 465, pass: SECRETS.mail, secure: from }).errors),
        "mail written in app: a placeholder is an error when secure is turned off": restore("app", { mail: { host: "h", pass: { $secret: "mail.pass" } } }, { mail: { host: "h", pass: SECRETS.mail, secure: true } }).errors,
        "a top-level placeholder is an error": restore("auth", { $secret: "client_secret" }, { client_secret: SECRETS.oidc }).errors,
        "secrets follow their webhooks when reordered": keptOf(restore("app", { notify: { webhooks: [hooks[2], hooks[0], hooks[1]] } }, appNow).value),
        "removing a webhook does not give its neighbor's secret": keptOf(restore("app", { notify: { webhooks: [hooks[1], hooks[2]] } }, appNow).value),
        "a headers placeholder is an error when the json url is changed": restore("app", { notify: { webhooks: [{ ...hooks[2], url: "https://evil.example" }] } }, appNow).errors,
        "a headers placeholder passes when a non-placeholder url is written with the same value": restore("app", { notify: { webhooks: [{ ...hooks[2], url: SECRETS.json }] } }, appNow).errors,
        "db roles and ssl.key": keptOf(restore("db", MaskSecrets("db", { host: "h", port: 5432, ssl: { key: SECRETS.sslKey }, roles: { a: { password: SECRETS.roleDb } } }), { host: "h", port: 5432, ssl: { key: SECRETS.sslKey }, roles: { a: { password: SECRETS.roleDb } } }).value),
        "ssl.key is an error when the db host is changed": restore("db", { host: "evil.example", port: 5432, ssl: { key: { $secret: "ssl.key" } } }, { host: "h", port: 5432, ssl: { key: SECRETS.sslKey } }).errors,
        "a roles password is an error when the main host is changed (when the role omits host)": restore("db", { host: "evil.example", roles: { a: { password: { $secret: "roles.a.password" } } } }, { host: "h", roles: { a: { password: SECRETS.roleDb } } }).errors,
        "a roles password is an error when the role's host is changed": restore("db", { host: "h", roles: { a: { host: "evil.example", password: { $secret: "roles.a.password" } } } }, { host: "h", roles: { a: { password: SECRETS.roleDb } } }).errors,
        "a render password is an error when the render host is changed": restore("db", { host: "h", render: { host: "evil.example", password: { $secret: "render.password" } } }, { host: "h", render: { password: SECRETS.roleDb } }).errors,
        "a render password passes when the host is the same": restore("db", { host: "h", render: { password: { $secret: "render.password" } } }, { host: "h", render: { password: SECRETS.roleDb } }).errors,
        "renaming a role passes when the host is the same": restore("db", { host: "h", roles: { b: { password: { $secret: "roles.a.password" } } } }, { host: "h", roles: { a: { password: SECRETS.roleDb } } }).errors,
        "a __proto__ key does not pollute Object.prototype": (() => {
            const r = RestoreSecrets("db", JSON.parse(`{"host":"h","roles":{"__proto__":{"password":{"$secret":"roles.a.password"}}}}`), { host: "h", roles: { a: { password: SECRETS.roleDb } } })
            return { errors: r.errors, polluted: ({} as any).password !== undefined, ownKey: Object.keys((r.value as any).roles) }
        })(),
    }

    // ---------------------------------------------------------------- connection test endpoints
    const values = current.body.rows[0].values
    const firstRevision = current.body.rows[0].revision
    out["04 the connection test endpoints also restore placeholders"] = {
        "valid_mail (unchanged placeholder)": { result: (await RunService(service.post_valid_mail, { data: values.mail }, adminEvent)).body, verified: mailLog.splice(0) },
        "valid_mail (placeholder with a changed host)": { result: (await RunService(service.post_valid_mail, { data: { ...values.mail, host: "evil.example" } }, adminEvent)).body, verified: mailLog.splice(0) },
        "valid_redis (placeholder with tls turned off; nothing is sent)": (await RunService(service.post_valid_redis, { data: { ...values.redis, tls: undefined } }, adminEvent)).body,
        "check (a section with a changed-destination placeholder returns a code)": (await RunService(service.post_check, { data: { ...values, mail: { ...values.mail, host: "evil.example" } } }, adminEvent)).body,
        // Before setup (redis.yaml absent = written halfway), an endpoint open to guests must not let them use the db.yaml password
        "placeholders are not restored before setup": await (async () => {
            const redisPath = path.join(configDir, "redis.yaml")
            renameSync(redisPath, `${redisPath}.hold`)
            try {
                const guest = { userInfo: { user: { isApi: false, role: "guest" } } }
                return {
                    "valid_db": (await RunService(service.post_valid_db, { data: { ...values.db, user: "someone_else" } }, guest)).body,
                    "check": (await RunService(service.post_check, { data: { db: values.db } }, guest)).body,
                }
            } finally {
                renameSync(`${redisPath}.hold`, redisPath)
            }
        })(),
    }

    // ---------------------------------------------------------------- PUT /setup
    const before = await changes()
    const unchanged = await put({ app: values.app, mail: values.mail, ai: values.ai, revision: firstRevision })
    out["05 PUT /setup: secrets remain when saved with unchanged placeholders"] = {
        "result": unchanged,
        "secrets in app.yaml": keptOf(_pick(readYaml("app"), ["ai", "notify", "mail"])),
        "change records (none, as nothing changed)": (await changes()).length - before.length,
    }
    out["05b PUT /setup: placeholders with a missing or wrong revision"] = {
        "missing": await put({ app: values.app, mail: values.mail }),
        "wrong": await put({ app: values.app, revision: "0000000000000000" }),
        "revision is not needed without placeholders": await put({ app: { cors: false, tile_server_endpoint: "/tiles", ai: { provider: "anthropic", api_key: SECRETS.ai, model: "m" }, notify: APP.notify }, mail: APP.mail }),
    }

    const changed = await put({
        app: { ...values.app, notify: { ...values.app.notify, webhooks: [values.app.notify.webhooks[2], { type: "slack", url: "https://hooks.slack.com/services/NEW" }] } },
        mail: { ...values.mail, pass: "new-mail-pass" },
        ai: { ...values.ai, model: "m2" },
        revision: await revision(),
    })
    out["06 PUT /setup: rewriting changes the value"] = {
        "result": changed,
        "app.yaml": keptOf(_pick(readYaml("app"), ["ai", "notify", "mail"])),
    }

    // A marker read earlier (webhook index differs from now) has a different revision, so it is CONFIG_CHANGED (so that marker 0 is not attached to the current 0 = the json URL)
    const appBeforeStale = readFileSync(path.join(configDir, "app.yaml"), "utf-8")
    out["06b PUT /setup: placeholders after another save since reading give CONFIG_CHANGED"] = {
        "result": await put({ app: values.app, revision: firstRevision }),
        "app.yaml is unchanged": readFileSync(path.join(configDir, "app.yaml"), "utf-8") === appBeforeStale,
    }

    const fresh = (await RunService(service.get_current, {}, adminEvent)).body.rows[0]

    const appBefore = readFileSync(path.join(configDir, "app.yaml"), "utf-8")
    const authBefore = readFileSync(path.join(configDir, "auth.yaml"), "utf-8")
    const refused = await put({
        app: fresh.values.app,
        mail: { ...fresh.values.mail, host: "evil.example" },
        auth: { ...fresh.values.auth, issuer_url: "https://evil.example" },
        revision: fresh.revision,
    })
    out["07 PUT /setup: a placeholder with a changed destination writes nothing"] = {
        "result": refused,
        "app.yaml is unchanged": readFileSync(path.join(configDir, "app.yaml"), "utf-8") === appBefore,
        "auth.yaml is unchanged": readFileSync(path.join(configDir, "auth.yaml"), "utf-8") === authBefore,
        "verification was not reached": mailLog.splice(0),
    }

    out["08 PUT /setup: db is DB_CHANGE_NOT_SUPPORTED as before"] = await put({ db: values.db })

    // ai: the settings screen also sends app when it changes ai (same as mail)
    const aiNow = (await RunService(service.get_current, {}, adminEvent)).body.rows[0]
    const appBeforeAi = readFileSync(path.join(configDir, "app.yaml"), "utf-8")
    out["08b PUT /setup: ai"] = {
        "a placeholder with a changed provider writes nothing": await put({ app: aiNow.values.app, ai: { ...aiNow.values.ai, provider: "openai" }, revision: aiNow.revision }),
        "a malformed value (effort) writes nothing": await put({ app: aiNow.values.app, ai: { ...aiNow.values.ai, effort: "hihg" }, revision: aiNow.revision }),
        "app.yaml is unchanged": readFileSync(path.join(configDir, "app.yaml"), "utf-8") === appBeforeAi,
        "also checks the shape of ai written directly in app's YAML": await put({ app: { ...aiNow.values.app, ai: { provider: "antropic" } }, revision: aiNow.revision }),
        "app.yaml is still unchanged": readFileSync(path.join(configDir, "app.yaml"), "utf-8") === appBeforeAi,
        "adds only user_key (placeholder unchanged)": await put({ app: aiNow.values.app, ai: { ...aiNow.values.ai, user_key: { access: "admin" } }, revision: aiNow.revision }),
        "ai in app.yaml": keptOf(readYaml("app").ai),
    }
    const aiOff = (await RunService(service.get_current, {}, adminEvent)).body.rows[0]
    out["08c PUT /setup: turning ai off (user_key is kept)"] = {
        "result": await put({ app: aiOff.values.app, ai: { user_key: aiOff.values.ai.user_key }, revision: aiOff.revision }),
        "ai in app.yaml": readYaml("app").ai,
        "ai from GET": (await RunService(service.get_current, {}, adminEvent)).body.rows[0].values.ai,
    }

    const rows = await changes()
    out["09 change records"] = {
        "rows": rows,
        "no values or secrets included": leaked(rows).concat(JSON.stringify(rows).includes("new-mail-pass") ? ["new-mail-pass"] : []).concat(JSON.stringify(rows).includes("NEW") ? ["new slack url"] : []),
    }

    out["10 ChangedKeys"] = {
        "absent -> present": ChangedKeys(false, { a: 1, b: { c: 2 } }),
        "removed": ChangedKeys({ a: 1 }, false),
        "swapping a leaf and an object": ChangedKeys({ cors: false }, { cors: { origin: ["x"] } }),
        "arrays are taken whole": ChangedKeys({ l: [1, 2] }, { l: [1, 3] }),
        "same": ChangedKeys({ a: { b: 1 } }, { a: { b: 1 } }),
    }

    // The settings screen sends the whole app, and sends sections removed from YAML or mail no longer used as null
    const latest = (await RunService(service.get_current, {}, adminEvent)).body.rows[0]
    const beforeNull = await changes()
    out["11 PUT /setup: a null section is removed"] = {
        "result": await put({ app: { ...latest.values.app, ai: null, mail: null }, revision: latest.revision }),
        "keys of app.yaml": Object.keys(readYaml("app")).sort(),
        "records": (await changes()).slice(beforeNull.length).map(r => _pick(r, ["section", "keys"])),
    }

    // ---------------------------------------------------------------- encrypting config secrets
    const system = SystemService()
    const rawText = (f: string) => (existsSync(path.join(configDir, f)) ? readFileSync(path.join(configDir, f), "utf-8") : "")
    const SECRET_FILES = ["db.yaml", "redis.yaml", "auth.yaml", "app.yaml"]
    /** Secrets that remain as plain text in the config files (including .bak). */
    const plainInFiles = () => SECRET_FILES.flatMap(f => [f, `${f}.bak`])
        .flatMap(f => [...Object.entries(SECRETS), ["dbPassword", dbPassword]].filter(([, s]) => rawText(f).includes(s)).map(([k]) => `${f}:${k}`))
    const keyIdShape = (v: unknown) => JSON.parse(JSON.stringify(v ?? null).replace(/"[0-9a-f]{8}"/g, '"<key id>"').replaceAll(keyDir, "<keys>"))
    const encOf = (text: string) => [...text.matchAll(/enc:v1:[0-9a-f]{8}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+/g)].map(m => m[0])

    const off = await RunService(system.get_config_secrets, {}, adminEvent)
    out["12 config secrets: configuration without encryption"] = {
        "GET /system/config_secrets": off.body,
        "POST /system/config_secrets/encrypt is 409": await RunService(system.post_config_secrets, { path: ["encrypt"] }, adminEvent),
        "the key directory was created": existsSync(path.join(keyDir, "keys")),
        "admin only, API keys not allowed": [system.get_config_secrets[1], system.post_config_secrets[1]],
    }

    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({ ...readYaml("db"), encrypt_secrets: true }))
    const on = await RunService(system.get_config_secrets, {}, adminEvent)
    const beforeEnc = (await RunService(service.get_current, {}, adminEvent)).body.rows[0]
    const saved = await put({ app: beforeEnc.values.app, mail: APP.mail, ai: APP.ai, revision: beforeEnc.revision })
    const appText = rawText("app.yaml")
    const currentEnc = await RunService(service.get_current, {}, adminEvent)
    const again = await put({ app: currentEnc.body.rows[0].values.app, mail: currentEnc.body.rows[0].values.mail, ai: currentEnc.body.rows[0].values.ai, revision: currentEnc.body.rows[0].revision })
    out["12b config secrets: PUT /setup with encryption"] = {
        "GET /system/config_secrets (lists plaintext written by hand)": keyIdShape(on.body),
        "PUT /setup": saved,
        "plaintext in app.yaml and .bak": plainInFiles().filter(f => f.startsWith("app.yaml")),
        "number of ciphertexts in app.yaml": encOf(appText).length,
        "GET /setup/current exposes no secret value": leaked(currentEnc),
        "GET /setup/current exposes no ciphertext": JSON.stringify(currentEnc).includes("enc:v1:"),
        "mail and ai of GET /setup/current": { mail: currentEnc.body.rows[0].values.mail, ai: currentEnc.body.rows[0].values.ai },
        "saves again with unchanged placeholders": again,
        "unchanged secrets keep the previous ciphertext": JSON.stringify(encOf(rawText("app.yaml")).sort()) === JSON.stringify(encOf(appText).sort()),
    }

    const encrypted = await RunService(system.post_config_secrets, { path: ["encrypt"] }, adminEvent)
    out["12c config secrets: encrypt"] = {
        "POST /system/config_secrets/encrypt": keyIdShape(encrypted.body),
        "files still containing plaintext": plainInFiles(),
        "the response exposes no secret value": leaked(encrypted),
        "second time": keyIdShape((await RunService(system.post_config_secrets, { path: ["encrypt"] }, adminEvent)).body?.rows?.[0]?.files),
        "other paths are 404": (await RunService(system.post_config_secrets, { path: ["nope"] }, adminEvent)).statusCode,
    }

    compareGolden(GOLDEN_PATH, out)
}

function _pick(v: any, keys: string[]) {
    return Object.fromEntries(keys.map(k => [k, v?.[k]]))
}

try {
    await run()
} finally {
    SetMailTransport(null)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.config_changes WHERE created_user_uid = $1`, [ADMIN_UID])
    await admin.end()
    await Close()
    delete process.env.KZ_ENV_GOLDEN_CUR_OIDC
    delete process.env.KZ_CONFIG_KEY_FILE
    rmSync(keyDir, { recursive: true, force: true })
}
