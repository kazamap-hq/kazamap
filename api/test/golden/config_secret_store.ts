// Golden test for how the settings-secret encryption is built into config.ts (Get, Peek, Put, ReadYamlFile, ConfigSecretsStatus and EncryptConfigFile in shared/helpers/config.ts).
// Security critical.
//
// - In an encrypting setup (encrypt_secrets: true or sql_mode: strict in db.yaml), Put writes the plaintext at the paths in the table (db, redis, auth, app; webhook headers per value)
//   as ciphertext. ${KZ_ENV_...}, empty values and non-secret fields stay as they are. Get, Peek and the cache hold the plaintext form
// - A secret that did not change keeps its previous ciphertext. A changed one gets new ciphertext. Turning it off leaves existing ciphertext as is; only new values are plaintext
// - If the previous file was plaintext, the .bak is written encrypted (no plaintext is left in .bak)
// - In a non-encrypting setup with no ciphertext, the key file and directory are not touched
// - Ciphertext copied to another field, or a different key: Get and Peek return it as "absent", and loading in Get prints the location and key id to [CONFIG] (never the value).
//   Hand-written plaintext prints its location to [CONFIG] only in an encrypting setup
// - With KZ_CONFIG_KEY_AUTOGEN=off and no key: Put writes nothing (never writes plaintext)
// - servers.yaml (tile-server): ReadYamlFile(..., "servers") and Get("servers") decrypt the tenants' db ciphertext
// - ConfigSecretsStatus: plaintext, old keys, unreadable locations (an non-encrypting setup does not list plaintext). EncryptConfigFile: rewrites plaintext and old-key ciphertext with the current key,
//   keeps unreadable ciphertext. It does not create .bak, and deletes a .bak that still holds plaintext. If it cannot write: not_writable
// - If encryptSecrets is passed to the first-setup writes (WriteConfig, UpdateRedisConfig, UpdateAuthConfig, UpdateAppConfig), they encrypt even before db.yaml exists
// - "Turn on encryption" (EnableConfigSecretEncryption, and the api's EnableConfigSecrets): if no key can be created, nothing is written.
//   It writes the switch to db.yaml and encrypts the plaintext in files (unreadable ciphertext stays; a plaintext .bak is deleted). Already on gives already. It also tells tile-server
// - Key swap (RekeyConfigSecrets, the api's RotateConfigKey, cleanup in EncryptConfigSecrets): rewrite with the new key (.bak too),
//   and delete old key files that are no longer used. If it stops midway because it cannot write, the old key stays and can still read, and "encrypt" continues. With a key from an environment variable, a non-encrypting setup, or no key, it does nothing.
//   If another process swapped the key file, the next encryption uses the new key
// - Neither keys nor plaintext appear in logs
//
//   cd api && npx tsx test/golden/config_secret_store.ts
//
// No DB or Redis (part of golden:common)

import { chmodSync, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import _ from "ansuko"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "config_secret_store.golden.json")

const tmp = mkdtempSync(path.join(tmpdir(), "kz-config-secret-store-"))
const configDir = path.join(tmp, "config")
const keyDir = path.join(tmp, "keys")
process.env.CONFIG_DIR = configDir
process.env.KZ_CONFIG_KEY_FILE = path.join(keyDir, "config.key")
for (const k of ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN"]) { delete process.env[k] }
const { mkdirSync } = await import("node:fs")
mkdirSync(configDir, { recursive: true })

// ------------------------------------------------------------------ Capture logs (finally check that no key or plaintext appeared)

const logs: string[] = []
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const orig = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
        logs.push(args.map(a => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(" "))
        orig(...args)
    }
}
const logMark = () => logs.length
// The key is created inside this test (different every time), so the key id is replaced with a marker
const logsSince = (mark: number) => logs.slice(mark).filter(l => l.includes("[CONFIG]")).map(l => l.replaceAll(tmp, "<tmp>").replace(/\b(key|id) [0-9a-f]{8}\b/g, "$1 <id>"))

const { Get, Peek, Put, ReadYamlFile, ConfigSecretsStatus, EncryptConfigFile, ConfigSecretEncryption, ConfigKeyStartupProblem, SetPlainSecretHint, EnableConfigSecretEncryption } = await import("kazamap-shared/helpers/config")
const { ConfigKeyIdOf, ConfigKeyringInfo, ConfigSecretKeyIdOf, EncryptConfigSecret, ResetConfigKeyring } = await import("kazamap-shared/helpers/config_secret")

// Secret values (in YAML; must not appear in plaintext in logs)
const S = {
    db: "golden-store-db-password",
    roleDb: "golden-store-role-password",
    redis: "golden-store-redis-password",
    oidc: "golden-store-oidc-secret",
    ai: "golden-store-ai-key",
    ai2: "golden-store-ai-key-changed",
    mail: "golden-store-mail-pass",
    slack: "https://hooks.slack.com/services/GOLDEN/STORE",
    bot: "xoxb-golden-store-bot",
    header: "Bearer golden-store-header",
    tenant: "golden-store-tenant-password",
}

const failures: string[] = []
const expect = (cond: boolean, label: string) => { if (!cond) { failures.push(label) } }

const filePath = (name: string) => path.join(configDir, name)
const rawText = (name: string) => (existsSync(filePath(name)) ? readFileSync(filePath(name), "utf-8") : null)
const raw = (key: string) => yaml.load(rawText(`${key}.yaml`) ?? "") as any
const writeRaw = (key: string, data: unknown) => writeFileSync(filePath(`${key}.yaml`), yaml.dump(data))
/** Names of plaintext secrets contained in the text */
const plainIn = (text: string | null) => (text === null ? [] : Object.entries(S).filter(([, v]) => text.includes(v)).map(([k]) => k))
/** The shape of a value (for ciphertext, only the key id) */
const shapeOf = (v: unknown): unknown =>
    typeof v === "string" && v.startsWith("enc:v1:") ? `enc:v1:${ConfigSecretKeyIdOf(v) === ConfigKeyringInfo().currentKeyId ? "<current key>" : "<other key>"}:…`
    : Array.isArray(v) ? v.map(shapeOf)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, c]) => [k, shapeOf(c)]))
    : v
const keyFiles = () => (existsSync(keyDir) ? "exists" : "absent")

const APP = {
    cors: false,
    tile_server_endpoint: "/tiles",
    ai: { provider: "anthropic", api_key: S.ai, model: "m" },
    notify: {
        webhooks: [
            { type: "slack", url: S.slack },
            { type: "slack_bot", token: S.bot, channel: "C1" },
            { type: "json", url: "${KZ_ENV_GOLDEN_STORE_HOOK}", headers: { Authorization: S.header, "X-Plain-Label": "${KZ_ENV_GOLDEN_STORE_LABEL}" } },
        ],
    },
    mail: { host: "smtp.example.jp", port: 587, user: "kazamap", pass: S.mail, from: "noreply@example.jp" },
}
const DB = {
    host: "db.internal", port: 5432, user: "kazamap_app", password: S.db, database: "gis", system_schema: "kazamap", system_prefix: "",
    roles: { analyst: { user: "analyst_login", password: S.roleDb } },
}

const out: Record<string, unknown> = {}

// ------------------------------------------------------------------ 01 Non-encrypting setup (off in simple mode)

{
    writeRaw("db", DB)
    const mark = logMark()
    const wrote = Put("app", APP)
    out["01 configuration without encryption"] = {
        encryption: ConfigSecretEncryption(),
        wrote,
        app_plain_secrets: plainIn(rawText("app.yaml")),
        get_db_password_kept: (Get<any>("db") as any).password === S.db,
        key_dir: keyFiles(),
        // No plaintext warning (off in simple mode)
        logs: logsSince(mark),
        status: ConfigSecretsStatus(["db", "redis", "auth", "app"]),
    }
    expect(keyFiles() === "absent", "01: a key directory was created without encryption")
}

// ------------------------------------------------------------------ 02 Put in an encrypting setup (encrypt_secrets: true)

{
    writeRaw("db", { ...DB, encrypt_secrets: true })
    const mark = logMark()
    // app.yaml is plaintext now. The load warning (printed because this is an encrypting setup)
    Get("app", true)
    const warned = logsSince(mark)
    const wrote = Put("app", APP)
    const text = rawText("app.yaml")
    const bak = rawText("app.yaml.bak")
    const got = Get<any>("app") as any
    const peeked = Peek<any>("app") as any
    out["02 Put with encryption"] = {
        encryption: ConfigSecretEncryption(),
        warned_on_read: warned,
        wrote,
        file: shapeOf(raw("app")),
        plain_in_file: plainIn(text),
        // The previous file (plaintext) is kept encrypted in .bak
        plain_in_bak: plainIn(bak),
        bak_shape: shapeOf(yaml.load(bak ?? "")),
        get_is_plain: JSON.stringify(got) === JSON.stringify(APP),
        peek_is_plain: JSON.stringify(peeked) === JSON.stringify(APP),
        key_created: keyFiles(),
        key_id_matches: ConfigSecretKeyIdOf(raw("app").ai.api_key) === ConfigKeyringInfo().currentKeyId,
    }
}

// ------------------------------------------------------------------ 03 Unchanged secrets keep the previous ciphertext; changed ones get new ciphertext

{
    const before = raw("app")
    Put("app", { ...APP, ai: { ...APP.ai, api_key: S.ai2 } })
    const after = raw("app")
    out["03 unchanged secrets keep the previous ciphertext"] = {
        ai_changed: before.ai.api_key !== after.ai.api_key,
        mail_kept: before.mail.pass === after.mail.pass,
        slack_kept: before.notify.webhooks[0].url === after.notify.webhooks[0].url,
        header_kept: before.notify.webhooks[2].headers.Authorization === after.notify.webhooks[2].headers.Authorization,
        get_ai: (Get<any>("app") as any).ai.api_key === S.ai2,
        plain_in_bak: plainIn(rawText("app.yaml.bak")),
    }
    // Save the webhooks reordered (reordering from the screen: encrypt again from plaintext; the AAD index changes)
    const hooks = (Get<any>("app") as any).notify.webhooks
    Put("app", { ...APP, ai: { ...APP.ai, api_key: S.ai2 }, notify: { webhooks: [hooks[1], hooks[0], hooks[2]] } })
    const reordered = Get<any>("app", true) as any
    ;(out["03 unchanged secrets keep the previous ciphertext"] as any).reordered_readable = reordered.notify.webhooks[0].token === S.bot && reordered.notify.webhooks[1].url === S.slack
}

// ------------------------------------------------------------------ 04 db.yaml, redis.yaml, auth.yaml (when writing db.yaml, decided by the content being written)

{
    Put("db", { ...DB, encrypt_secrets: true })
    Put("redis", { host: "redis.internal", port: 6379, password: S.redis })
    Put("auth", { type: "oidc", issuer_url: "https://idp.example.jp", client_id: "kazamap", client_secret: S.oidc })
    out["04 db, redis and auth"] = {
        db: shapeOf(raw("db")),
        redis: shapeOf(raw("redis")),
        auth: shapeOf(raw("auth")),
        plain: ["db.yaml", "redis.yaml", "auth.yaml"].flatMap(f => plainIn(rawText(f)).map(k => `${f}:${k}`)),
        get_db: (Get<any>("db", true) as any).password === S.db && (Get<any>("db") as any).roles.analyst.password === S.roleDb,
    }
    // A setup with sql_mode: strict encrypts too (even without encrypt_secrets)
    const strictDb = { ...DB, sql_mode: "strict" }
    ;(out["04 db, redis and auth"] as any).strict_is_encryption = ConfigSecretEncryption("db", strictDb)
}

// ------------------------------------------------------------------ 05 Turn it off: existing ciphertext stays; only newly saved values are plaintext

{
    Put("db", DB)
    const before = raw("app")
    Put("app", { ...(Get<any>("app") as any), mail: { ...APP.mail, pass: S.mail + "-new" } })
    const after = raw("app")
    out["05 turn it back off"] = {
        encryption: ConfigSecretEncryption(),
        ai_still_encrypted: after.ai.api_key === before.ai.api_key,
        mail_now_plain: after.mail.pass === S.mail + "-new",
        db_password_kept_encrypted: typeof raw("db").password === "string" && raw("db").password.startsWith("enc:v1:"),
    }
    Put("db", { ...DB, encrypt_secrets: true })
    Put("app", { ...(Get<any>("app") as any), mail: APP.mail })
}

// ------------------------------------------------------------------ 06 Copied ciphertext, a different key, hand-written plaintext

{
    const app = raw("app")
    // Copy the token ciphertext to url (the destination), and ai.api_key to mail.pass
    app.notify.webhooks[1].url = app.notify.webhooks[0].token ?? app.notify.webhooks[1].token
    app.mail.pass = app.ai.api_key
    writeRaw("app", app)
    const mark = logMark()
    const got = Get<any>("app", true) as any
    out["06 copied ciphertext"] = {
        mail_pass: got.mail.pass ?? null,
        hook_url: got.notify.webhooks[1].url ?? null,
        ai_still_readable: got.ai.api_key === S.ai2,
        peek_mail_pass: (Peek<any>("app") as any).mail.pass ?? null,
        logs: logsSince(mark),
    }
    Put("app", APP)

    // Read with a different key (environment variable): all are "absent"
    process.env.KZ_CONFIG_KEY = Buffer.alloc(32, 0x5a).toString("base64")
    ResetConfigKeyring()
    const mark2 = logMark()
    const other = Get<any>("app", true) as any
    out["06 different key"] = {
        ai: other.ai.api_key ?? null,
        mail: other.mail.pass ?? null,
        non_secret_kept: other.mail.host === "smtp.example.jp",
        logs: logsSince(mark2).map(l => l.replace(/key [0-9a-f]{8}/g, "key <id>")),
        status: ConfigSecretsStatus(["app"]).findings.map(f => ({ ...f, keyId: f.keyId ? "<id>" : undefined })),
    }
    delete process.env.KZ_CONFIG_KEY
    ResetConfigKeyring()
    Get("app", true)

    // Hand-written plaintext (encrypting setup): readable, with a warning
    const hand = raw("redis")
    hand.password = S.redis
    writeRaw("redis", hand)
    const mark3 = logMark()
    out["06 plaintext written by hand"] = {
        readable: (Get<any>("redis", true) as any).password === S.redis,
        logs: logsSince(mark3),
    }
}

// ------------------------------------------------------------------ 07 Status and "encrypt"

{
    // Make old-key ciphertext: move the current key to old and make a new key the current one
    const oldId = ConfigKeyringInfo().currentKeyId!
    const keyFile = process.env.KZ_CONFIG_KEY_FILE!
    writeFileSync(`${keyFile}.${oldId}`, readFileSync(keyFile), { mode: 0o600 })
    writeFileSync(keyFile, Buffer.alloc(32, 0x7c).toString("base64") + "\n", { mode: 0o600 })
    ResetConfigKeyring()
    // Put unreadable ciphertext (from another environment's key) in auth.yaml. Also put a plaintext .bak
    const foreign = (() => {
        process.env.KZ_CONFIG_KEY = Buffer.alloc(32, 0x11).toString("base64")
        ResetConfigKeyring()
        const v = EncryptConfigSecret("foreign-secret", "auth:client_secret")
        delete process.env.KZ_CONFIG_KEY
        ResetConfigKeyring()
        return v
    })()
    writeRaw("auth", { ...raw("auth"), client_secret: foreign })
    writeFileSync(filePath("redis.yaml.bak"), yaml.dump({ host: "redis.internal", password: S.redis }))
    const status = ConfigSecretsStatus(["db", "redis", "auth", "app"])
    const results = ["db", "redis", "auth", "app"].map(key => EncryptConfigFile(key))
    const after = ConfigSecretsStatus(["db", "redis", "auth", "app"])
    const currentId = ConfigKeyringInfo().currentKeyId
    out["07 status and the encrypt setting"] = {
        before: status.findings.map(f => ({ key: f.key, path: f.path, state: f.state, reason: f.reason, keyId: f.keyId === oldId ? "<old>" : f.keyId ? "<other>" : undefined })),
        results,
        after: after.findings.map(f => ({ key: f.key, path: f.path, state: f.state, reason: f.reason })),
        all_current_key: ["db", "redis", "app"].every(k => !JSON.stringify(raw(k)).match(new RegExp(`enc:v1:(?!${currentId})`))),
        foreign_kept: raw("auth").client_secret === foreign,
        redis_bak_removed: !existsSync(filePath("redis.yaml.bak")),
        plain_anywhere: ["db", "redis", "auth", "app"].flatMap(k => [`${k}.yaml`, `${k}.yaml.bak`]).flatMap(f => plainIn(rawText(f)).map(s => `${f}:${s}`)),
        get_after: (Get<any>("redis", true) as any).password === S.redis && (Get<any>("app", true) as any).ai.api_key === S.ai,
        second_run: ["db", "redis", "auth", "app"].map(key => EncryptConfigFile(key).status),
    }
    // Cannot write (a read-only directory)
    writeRaw("app", { ...raw("app"), mail: { ...APP.mail } })
    chmodSync(configDir, 0o555)
    const ro = EncryptConfigFile("app")
    chmodSync(configDir, 0o755)
    ;(out["07 status and the encrypt setting"] as any).not_writable = ro
    EncryptConfigFile("app")
}

// ------------------------------------------------------------------ 08 No key and it cannot be created (KZ_CONFIG_KEY_AUTOGEN=off)

{
    const before = rawText("redis.yaml")
    process.env.KZ_CONFIG_KEY_FILE = path.join(tmp, "nokey", "config.key")
    process.env.KZ_CONFIG_KEY_AUTOGEN = "off"
    ResetConfigKeyring()
    const mark = logMark()
    const wrote = Put("redis", { host: "redis.internal", port: 6379, password: S.redis + "-x" })
    out["08 key cannot be created"] = {
        wrote,
        file_unchanged: rawText("redis.yaml") === before,
        logs: logsSince(mark),
    }
    process.env.KZ_CONFIG_KEY_FILE = path.join(keyDir, "config.key")
    delete process.env.KZ_CONFIG_KEY_AUTOGEN
    ResetConfigKeyring()
}

// ------------------------------------------------------------------ 09 servers.yaml (tile-server; decrypt on read only)

{
    const servers = {
        "city-a": { db: { host: "db-a", user: "u", password: EncryptConfigSecret(S.tenant, "servers:city-a.db.password"), database: "gis", system_schema: "kz" } },
        // Ciphertext copied from another tenant cannot be read
        "city-b": { db: { host: "db-b", user: "u", password: EncryptConfigSecret(S.tenant, "servers:city-a.db.password"), database: "gis", system_schema: "kz" } },
    }
    writeRaw("servers", servers)
    const outside = path.join(tmp, "servers-outside.yaml")
    writeFileSync(outside, yaml.dump(servers))
    const fromFile = ReadYamlFile<any>(outside, "servers") as any
    const got = Get<any>("servers") as any
    out["09 servers.yaml"] = {
        read_file_a: fromFile["city-a"].db.password === S.tenant,
        read_file_b: fromFile["city-b"].db.password ?? null,
        read_file_without_key_param_is_raw: String((ReadYamlFile<any>(outside) as any)["city-a"].db.password).startsWith("enc:v1:"),
        get_a: got["city-a"].db.password === S.tenant,
        get_b: got["city-b"].db.password ?? null,
    }
}

// ------------------------------------------------------------------ 10 First-setup writes (encrypt with the passed encryptSecrets even before db.yaml)

{
    const setupDir = path.join(tmp, "setup")
    mkdirSync(setupDir, { recursive: true })
    process.env.CONFIG_DIR = setupDir
    const { UpdateRedisConfig } = await import("@src/manager/setup/redis")
    const { UpdateAuthConfig } = await import("@src/manager/setup/auth")
    const { UpdateAppConfig } = await import("@src/manager/setup/app")
    const noop = () => {}
    const results = {
        redis: await UpdateRedisConfig(noop, { host: "redis.internal", port: 6379, password: S.redis }, { encryptSecrets: true }),
        auth: await UpdateAuthConfig(noop, { type: "oidc", issuer_url: "https://idp.example.jp", client_id: "kazamap", client_secret: S.oidc }, { encryptSecrets: true }),
        app: await UpdateAppConfig(noop, { cors: false, ai: { provider: "anthropic", api_key: S.ai } }, { encryptSecrets: true }),
    }
    const read = (f: string) => existsSync(path.join(setupDir, f)) ? readFileSync(path.join(setupDir, f), "utf-8") : null
    out["10 first setup (before db.yaml)"] = {
        results,
        db_yaml: existsSync(path.join(setupDir, "db.yaml")),
        plain: ["redis.yaml", "auth.yaml", "app.yaml"].flatMap(f => plainIn(read(f)).map(k => `${f}:${k}`)),
        redis: shapeOf(yaml.load(read("redis.yaml") ?? "")),
        auth: shapeOf(yaml.load(read("auth.yaml") ?? "")),
    }
    process.env.CONFIG_DIR = configDir
}

// ------------------------------------------------------------------ 11 The text on how to fix a plaintext warning (inserted by the process)

{
    const hintDir = path.join(tmp, "hint")
    mkdirSync(hintDir, { recursive: true })
    process.env.CONFIG_DIR = hintDir
    writeFileSync(path.join(hintDir, "db.yaml"), yaml.dump({ host: "db.internal", user: "u", database: "gis", system_schema: "kz", encrypt_secrets: true }))
    writeFileSync(path.join(hintDir, "redis.yaml"), yaml.dump({ host: "redis.internal", port: 6379, password: S.redis }))
    writeFileSync(path.join(hintDir, "servers.yaml"), yaml.dump({ "city-a": { db: { host: "db-a", user: "u", password: S.tenant, database: "gis", system_schema: "kz" } } }))
    const markDefault = logMark()
    Get("redis", true)
    const defaultLogs = logsSince(markDefault)
    SetPlainSecretHint(key => key === "servers" ? "<servers hint>" : `<${key} hint>`)
    const mark = logMark()
    Get("redis", true)
    Get("servers", true)
    out["11 hint in the plaintext warning"] = { default: defaultLogs, set: logsSince(mark) }
    process.env.CONFIG_DIR = configDir
}

// ------------------------------------------------------------------ 12 Key check at startup

{
    const noKey = path.join(tmp, "nokey12", "config.key")
    const check = (env: { file?: string, autogen?: string, key?: string }, encryption: boolean) => {
        process.env.KZ_CONFIG_KEY_FILE = env.file ?? path.join(keyDir, "config.key")
        if (env.autogen) { process.env.KZ_CONFIG_KEY_AUTOGEN = env.autogen } else { delete process.env.KZ_CONFIG_KEY_AUTOGEN }
        if (env.key) { process.env.KZ_CONFIG_KEY = env.key } else { delete process.env.KZ_CONFIG_KEY }
        ResetConfigKeyring()
        const problem = ConfigKeyStartupProblem(encryption)
        return problem === null ? null : problem.replaceAll(tmp, "<tmp>")
    }
    out["12 key check at startup"] = {
        off_no_key_autogen_off: check({ file: noKey, autogen: "off" }, false),
        on_no_key_autogen_off: check({ file: noKey, autogen: "off" }, true),
        on_no_key_autogen_on: check({ file: noKey }, true),
        on_no_key_autogen_on_key_created: existsSync(noKey),
        on_key_file_autogen_off: check({ autogen: "off" }, true),
        on_bad_env_key: check({ key: "not-a-key" }, true),
        off_bad_env_key: check({ key: "not-a-key" }, false),
    }
    process.env.KZ_CONFIG_KEY_FILE = path.join(keyDir, "config.key")
    delete process.env.KZ_CONFIG_KEY_AUTOGEN
    delete process.env.KZ_CONFIG_KEY
    ResetConfigKeyring()
}

// ------------------------------------------------------------------ 13 "Turn on encryption"

{
    const enableDir = path.join(tmp, "enable")
    const enableKey = path.join(tmp, "enable-keys", "config.key")
    mkdirSync(enableDir, { recursive: true })
    process.env.CONFIG_DIR = enableDir
    const read = (f: string) => existsSync(path.join(enableDir, f)) ? readFileSync(path.join(enableDir, f), "utf-8") : null
    // writeRaw and raw in 01 to 12 use configDir, so this section uses the ones for enableDir
    const writeE = (key: string, data: unknown) => writeFileSync(path.join(enableDir, `${key}.yaml`), yaml.dump(data))
    const rawE = (key: string) => yaml.load(read(`${key}.yaml`) ?? "") as any
    const plainAll = () => ["db.yaml", "redis.yaml", "app.yaml", "db.yaml.bak", "redis.yaml.bak", "app.yaml.bak"].flatMap(f => plainIn(read(f)).map(k => `${f}:${k}`))
    const result: Record<string, unknown> = {}

    // No db.yaml (before setup)
    result.no_db_yaml = EnableConfigSecretEncryption(["db", "redis", "app"])

    // Unreadable ciphertext (another key, another field's AAD). It stays even after the switch is written (with Peek it becomes "absent" and would be lost)
    const foreign = EncryptConfigSecret(S.roleDb, "db:password")
    // Cannot create a key (KZ_CONFIG_KEY_AUTOGEN=off): write nothing
    process.env.KZ_CONFIG_KEY_FILE = enableKey
    process.env.KZ_CONFIG_KEY_AUTOGEN = "off"
    ResetConfigKeyring()
    writeE("db", { ...DB, roles: { analyst: { user: "analyst_login", password: foreign } } })
    writeE("redis", { host: "redis.internal", port: 6379, password: S.redis })
    writeE("app", APP)
    writeFileSync(path.join(enableDir, "app.yaml.bak"), yaml.dump(APP))
    ResetConfigKeyring()
    const dbBefore = read("db.yaml")
    try {
        EnableConfigSecretEncryption(["db", "redis", "app"])
        result.autogen_off = "no error"
    } catch (e) {
        result.autogen_off = { reason: (e as any).reason, db_unchanged: read("db.yaml") === dbBefore, key_dir: existsSync(path.dirname(enableKey)) }
    }

    // Turn it on (create a key)
    delete process.env.KZ_CONFIG_KEY_AUTOGEN
    ResetConfigKeyring()
    Get("db", true)
    const enabled = EnableConfigSecretEncryption(["db", "redis", "app"])
    result.enabled = enabled
    result.after = {
        encryption: ConfigSecretEncryption(),
        switch: rawE("db").encrypt_secrets,
        plain: plainAll(),
        db: shapeOf(rawE("db")),
        unreadable_kept: rawE("db").roles.analyst.password === foreign,
        get_db_password: (Get<any>("db") as any).password === S.db,
        get_ai_key: (Get<any>("app", true) as any).ai.api_key === S.ai,
        key_created: existsSync(enableKey),
    }
    // Already on: rewrite only what needs it (the switch stays)
    result.again = EnableConfigSecretEncryption(["db", "redis", "app"])

    // The api's EnableConfigSecrets: unknown tile-server (unavailable); a fake tile-server (written, 409)
    const { EnableConfigSecrets } = await import("@src/manager/config_secrets")
    delete process.env.TILE_SERVER_INTERNAL_URL
    delete process.env.TILE_SERVER_API_KEY
    const pick = (o: any) => o.ok ? { ok: true, switch: o.result.switch, tile_server: o.result.tile_server, encryption: o.result.encryption } : o
    result.api_unavailable = pick(await EnableConfigSecrets("golden-admin"))
    const { createServer } = await import("node:http")
    const seen: string[] = []
    let reply: { status: number, body: unknown } = { status: 200, body: { result: true, rows: [{ status: "written", files: [{ file: "db.yaml", status: "rewritten" }, { file: "redis.yaml", status: "unchanged" }] }] } }
    const server = createServer((req, res) => {
        seen.push(`${req.method} ${req.url} ${req.headers.authorization === "Bearer golden-tile-key" ? "key ok" : "key ng"}`)
        req.resume()
        req.on("end", () => {
            res.writeHead(reply.status, { "Content-Type": "application/json" })
            res.end(JSON.stringify(reply.body))
        })
    })
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(server.address() as any).port}`
    process.env.TILE_SERVER_API_KEY = "golden-tile-key"
    result.api_tile_written = pick(await EnableConfigSecrets("golden-admin"))
    reply = { status: 409, body: { result: false, position: "SETUP", reason: "config_key_missing" } }
    result.api_tile_409 = pick(await EnableConfigSecrets("golden-admin"))
    server.close()
    process.env.TILE_SERVER_INTERNAL_URL = "http://127.0.0.1:9"
    result.api_tile_unreachable = pick(await EnableConfigSecrets("golden-admin"))
    result.tile_requests = seen
    delete process.env.TILE_SERVER_INTERNAL_URL
    delete process.env.TILE_SERVER_API_KEY

    // api: when no key can be created, the reason is 409 and nothing is written
    const offDir = path.join(tmp, "enable-off")
    mkdirSync(offDir, { recursive: true })
    process.env.CONFIG_DIR = offDir
    writeFileSync(path.join(offDir, "db.yaml"), yaml.dump(DB))
    process.env.KZ_CONFIG_KEY_FILE = path.join(tmp, "enable-nokey", "config.key")
    process.env.KZ_CONFIG_KEY_AUTOGEN = "off"
    ResetConfigKeyring()
    Get("db", true)
    result.api_key_missing = pick(await EnableConfigSecrets("golden-admin"))
    result.api_key_missing_unchanged = !("encrypt_secrets" in (yaml.load(readFileSync(path.join(offDir, "db.yaml"), "utf-8")) as any))

    out["13 turn encryption on"] = result
    process.env.CONFIG_DIR = configDir
    process.env.KZ_CONFIG_KEY_FILE = path.join(keyDir, "config.key")
    delete process.env.KZ_CONFIG_KEY_AUTOGEN
    ResetConfigKeyring()
}

// ------------------------------------------------------------------ 14 Key swap

const rotatedKeys: string[] = []
{
    const dir = path.join(tmp, "rekey")
    const keyFile = path.join(tmp, "rekey-keys", "config.key")
    mkdirSync(dir, { recursive: true })
    process.env.CONFIG_DIR = dir
    process.env.KZ_CONFIG_KEY_FILE = keyFile
    ResetConfigKeyring()
    const read = (f: string) => existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), "utf-8") : null
    const writeR = (key: string, data: unknown) => writeFileSync(path.join(dir, `${key}.yaml`), yaml.dump(data))
    const files = ["db.yaml", "redis.yaml", "app.yaml", "db.yaml.bak", "redis.yaml.bak", "app.yaml.bak"]
    // Mark key ids as A, B, ... (different every time)
    const ids: string[] = []
    const mark = (id: string | null | undefined) => {
        if (!id) { return id }
        if (!ids.includes(id)) { ids.push(id) }
        return String.fromCharCode(65 + ids.indexOf(id))
    }
    /** Key ids of the ciphertext in the file and in .bak (markers) */
    const usedIds = () => Object.fromEntries(files.filter(f => read(f) !== null).map(f => [f, [...new Set([...(read(f)!.matchAll(/enc:v1:([0-9a-f]{8}):/g))].map(m => mark(m[1])))].sort()]))
    const keyFiles = () => readdirSync(path.dirname(keyFile)).map(n => n.replace(/[0-9a-f]{8}$/, id => mark(id)!)).sort()
    const readable = () => {
        ResetConfigKeyring()
        return (Get<any>("db", true) as any).password === S.db && (Get<any>("redis", true) as any).password === S.redis && (Get<any>("app", true) as any).ai.api_key === S.ai
    }
    const { RotateConfigKey, EncryptConfigSecrets } = await import("@src/manager/config_secrets")
    const pick = (o: any) => o.ok
        ? _.omitBy({ ok: true, old_key_id: mark(o.result.old_key_id), new_key_id: mark(o.result.new_key_id), files: o.result.files, removed_key_ids: o.result.removed_key_ids?.map(mark), kept_key_ids: o.result.kept_key_ids?.map(mark) }, _.isUndefined)
        : o
    const result: Record<string, unknown> = {}

    // In an encrypting setup, write with key A. .bak (the previous db.yaml) is also key A ciphertext
    writeR("db", { ...DB, encrypt_secrets: true })
    writeR("redis", { host: "redis.internal", port: 6379, password: S.redis })
    writeR("app", APP)
    for (const k of ["db", "redis", "app"]) { EncryptConfigFile(k) }
    writeFileSync(path.join(dir, "db.yaml.bak"), read("db.yaml")!)
    result.before = { used: usedIds(), key_files: keyFiles() }

    // Swap: rewrite with B (.bak too), and delete A
    const r1 = RotateConfigKey("golden-admin")
    result.rekey = pick(r1)
    result.after_rekey = { used: usedIds(), key_files: keyFiles(), readable: readable(), plain: files.flatMap(f => plainIn(read(f)).map(k => `${f}:${k}`)) }

    // A previous swap crashed after the link (the current key also exists under the old key's name): continue as is
    linkSync(keyFile, `${keyFile}.${ConfigKeyringInfo().currentKeyId}`)
    result.leftover_link = { key_files_before: keyFiles(), rekey: pick(RotateConfigKey("golden-admin")), key_files_after: keyFiles(), readable: readable() }

    // Stops midway through rewriting (CONFIG_DIR is not writable): the new key becomes D, but C's ciphertext remains, so C stays and can still be read
    chmodSync(dir, 0o555)
    const r2 = RotateConfigKey("golden-admin")
    chmodSync(dir, 0o755)
    result.stopped = { rekey: pick(r2), used: usedIds(), key_files: keyFiles(), readable: readable() }
    // Retry with "encrypt": rewrite with D and delete C
    result.resume = { encrypt: pick(EncryptConfigSecrets("golden-admin")), used: usedIds(), key_files: keyFiles(), readable: readable() }

    // If .bak cannot be read (YAML error), it is unknown whether the old key is still used, so the old key is not deleted
    writeFileSync(path.join(dir, "redis.yaml.bak"), "password: [")
    const r3 = RotateConfigKey("golden-admin")
    result.unreadable_bak = { rekey: pick(r3), key_files: keyFiles() }
    rmSync(path.join(dir, "redis.yaml.bak"))
    result.unreadable_bak_cleaned = pick(EncryptConfigSecrets("golden-admin"))

    // Another process swapped the key file (this process's keyring is still the old one): the next encryption uses the new key
    Get("app", true)
    const prevId = ConfigKeyringInfo().currentKeyId!
    const other = Buffer.alloc(32, 0x5b)
    rotatedKeys.push(other.toString("base64"))
    linkSync(keyFile, `${keyFile}.${prevId}`)
    writeFileSync(`${keyFile}.next`, other.toString("base64") + "\n", { mode: 0o600 })
    renameSync(`${keyFile}.next`, keyFile)
    Put("app", { ...APP, ai: { ...APP.ai, api_key: S.ai2 } })
    result.other_process = {
        written_with: mark(ConfigSecretKeyIdOf((yaml.load(read("app.yaml")!) as any).ai.api_key)),
        other_key: mark(ConfigKeyIdOf(other)),
        previous_key: mark(prevId),
    }
    Put("app", APP)

    // When it does nothing: the key is passed by environment variable, a non-encrypting setup, or no key yet
    process.env.KZ_CONFIG_KEY = Buffer.alloc(32, 0x5c).toString("base64")
    rotatedKeys.push(process.env.KZ_CONFIG_KEY)
    ResetConfigKeyring()
    result.env_key = { rekey: RotateConfigKey("golden-admin"), encrypt_has_key_ids: Object.keys(pick(EncryptConfigSecrets("golden-admin"))).filter(k => k.endsWith("key_ids")) }
    delete process.env.KZ_CONFIG_KEY
    const offDir = path.join(tmp, "rekey-off")
    mkdirSync(offDir, { recursive: true })
    process.env.CONFIG_DIR = offDir
    writeFileSync(path.join(offDir, "db.yaml"), yaml.dump(DB))
    ResetConfigKeyring()
    Get("db", true)
    result.encryption_off = RotateConfigKey("golden-admin")
    writeFileSync(path.join(offDir, "db.yaml"), yaml.dump({ ...DB, encrypt_secrets: true }))
    process.env.KZ_CONFIG_KEY_FILE = path.join(tmp, "rekey-nokey", "config.key")
    ResetConfigKeyring()
    Get("db", true)
    result.no_key_yet = RotateConfigKey("golden-admin")

    out["14 key rotation"] = result
    process.env.CONFIG_DIR = configDir
    process.env.KZ_CONFIG_KEY_FILE = path.join(keyDir, "config.key")
    ResetConfigKeyring()
}

// ------------------------------------------------------------------ 15 Fixes found on review

{
    const dir = path.join(tmp, "review")
    const keyFile = path.join(tmp, "review-keys", "config.key")
    const lock = `${keyFile}.lock`
    mkdirSync(dir, { recursive: true })
    process.env.CONFIG_DIR = dir
    process.env.KZ_CONFIG_KEY_FILE = keyFile
    ResetConfigKeyring()
    const read = (f: string) => existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), "utf-8") : null
    const modeOf = (f: string) => existsSync(f) ? (statSync(f).mode & 0o777).toString(8) : null
    const { RotateConfigKey } = await import("@src/manager/config_secrets")
    const result: Record<string, unknown> = {}

    writeFileSync(path.join(dir, "db.yaml"), yaml.dump({ ...DB, encrypt_secrets: true }))
    Get("db", true)
    // Files that hold secrets are 0600 (the file and .bak; a .bak that was 0644 before too). Files without secrets stay as they are
    Put("app", APP)
    writeFileSync(path.join(dir, "app.yaml.bak"), "x: 1\n", { mode: 0o644 })
    Put("app", { ...APP, ai: { ...APP.ai, api_key: S.ai2 } })
    Put("routing", { x: 1 })
    result.modes = { app: modeOf(path.join(dir, "app.yaml")), app_bak: modeOf(path.join(dir, "app.yaml.bak")), routing: modeOf(path.join(dir, "routing.yaml")) }

    // Even if one old key file is broken, the other keys can read (a warning only)
    writeFileSync(`${keyFile}.deadbeef`, "not a key\n", { mode: 0o600 })
    ResetConfigKeyring()
    let mark = logMark()
    result.broken_old_key = { readable: (Get<any>("app", true) as any).ai.api_key === S.ai2, logs: logsSince(mark) }
    rmSync(`${keyFile}.deadbeef`)

    // A stale lock from a crashed process is removed and taken again
    writeFileSync(lock, "1\n")
    utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    mark = logMark()
    const stale = RotateConfigKey("golden-admin")
    result.stale_lock = { ok: stale.ok, lock_left: existsSync(lock), logs: logsSince(mark).filter(l => l.includes("lock")) }

    // While another process holds the lock, neither a swap nor an encrypting save happens (waits 10 seconds, then key_busy; the file stays as before)
    writeFileSync(lock, "1\n")
    const before = read("app.yaml")
    mark = logMark()
    result.held_lock = {
        rekey: RotateConfigKey("golden-admin"),
        put: Put("app", APP),
        app_unchanged: read("app.yaml") === before,
        logs: logsSince(mark),
    }
    rmSync(lock)
    result.after_release = { put: Put("app", APP), lock_left: existsSync(lock) }

    out["15 fixes found on review"] = result
    process.env.CONFIG_DIR = configDir
    process.env.KZ_CONFIG_KEY_FILE = path.join(keyDir, "config.key")
    ResetConfigKeyring()
}

// ------------------------------------------------------------------ Neither keys nor plaintext appear in logs

const keyB64 = existsSync(path.join(keyDir, "config.key")) ? readFileSync(path.join(keyDir, "config.key"), "utf-8").trim() : "<none>"
const leaks = [...Object.values(S), keyB64, Buffer.alloc(32, 0x7c).toString("base64"), Buffer.alloc(32, 0x5a).toString("base64"), ...rotatedKeys]
    .filter(s => logs.some(l => l.includes(s)))
expect(leaks.length === 0, `a key or plaintext appeared in the log: ${leaks.length}`)

rmSync(tmp, { recursive: true, force: true })

if (failures.length) {
    console.error("[GOLDEN] config_secret_store", failures.join("\n"))
    process.exit(1)
}

compareGolden(GOLDEN_PATH, { ...out, leaks })
