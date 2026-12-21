// Golden test for the settings-secret encryption parts (shared/helpers/config_secret.ts). Security critical.
//
// - It encrypts and decrypts; the output differs every time (nonce); it cannot be decrypted with a different AAD (file and path) or after tampering
// - A different key is detected by the key id (key_mismatch); ciphertext from an old key can be read through the keyring (environment variable, file)
// - Values that are only `${KZ_ENV_...}` and empty strings are not encrypted
// - Key file: decrypting never creates it; encrypting creates it with 0600; concurrent creation ends with a single key; KZ_CONFIG_KEY_AUTOGEN=off does not create it
// - Neither the key nor the plaintext appears in logs or exceptions
//
//   cd api && npx tsx test/golden/config_secret.ts
//
// No DB or Redis (part of golden:common)

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import {
    ConfigKeyIdOf, ConfigKeyringInfo, ConfigSecretError, ConfigSecretKeyIdOf, DecryptConfigSecret, EncryptConfigSecret, IsConfigSecretEncrypted, ResetConfigKeyring,
} from "kazamap-shared/helpers/config_secret"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "config_secret.golden.json")

// A fixed key (so the key id can be printed in the golden)
const KEY_A = Buffer.alloc(32, 0xa1)
const KEY_B = Buffer.alloc(32, 0xb2)
const KEY_C = Buffer.alloc(32, 0xc3)
const B64 = { a: KEY_A.toString("base64"), b: KEY_B.toString("base64"), c: KEY_C.toString("base64") }
const ID = { a: ConfigKeyIdOf(KEY_A), b: ConfigKeyIdOf(KEY_B), c: ConfigKeyIdOf(KEY_C) }
const PLAIN = "sk-golden-plain-secret-0001"
const PLAIN_JA = "日本語のパスワード🔑"

// ------------------------------------------------------------------ Capture logs (finally check that no key or plaintext appeared)

const logs: string[] = []
for (const level of ["log", "info", "warn", "error"] as const) {
    const orig = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
        logs.push(args.map(String).join(" "))
        orig(...args)
    }
}
const errors: string[] = []

const ENV_KEYS = ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_FILE", "KZ_CONFIG_KEY_AUTOGEN"]
const withEnv = <T>(env: Record<string, string | undefined>, f: () => T): T => {
    for (const k of ENV_KEYS) { delete process.env[k] }
    for (const [k, v] of Object.entries(env)) { if (v !== undefined) { process.env[k] = v } }
    ResetConfigKeyring()
    return f()
}

/** The reason for a failure (ok instead of a value on success) */
const attempt = (f: () => string): { ok: true, value: string } | { ok: false, reason: string, message: string, detail: unknown } => {
    try {
        return { ok: true, value: f() }
    } catch (e) {
        if (!(e instanceof ConfigSecretError)) { throw e }
        errors.push(e.message, JSON.stringify(e.detail))
        return { ok: false, reason: e.reason, message: e.message, detail: e.detail }
    }
}
const outcome = (f: () => string) => {
    const r = attempt(f)
    return r.ok ? { ok: true } : { ok: false, reason: r.reason, message: r.message, detail: r.detail }
}

const failures: string[] = []
const expect = (cond: boolean, label: string) => { if (!cond) { failures.push(label) } }

const tmp = mkdtempSync(path.join(tmpdir(), "kz-config-secret-"))

// ------------------------------------------------------------------ 1. Encrypt and decrypt with an environment-variable key

const envCase = withEnv({ KZ_CONFIG_KEY: B64.a }, () => {
    const enc1 = EncryptConfigSecret(PLAIN, "app:ai.api_key")
    const enc2 = EncryptConfigSecret(PLAIN, "app:ai.api_key")
    const encJa = EncryptConfigSecret(PLAIN_JA, "db:password")
    expect(DecryptConfigSecret(enc1, "app:ai.api_key") === PLAIN, "1: cannot be restored")
    expect(DecryptConfigSecret(encJa, "db:password") === PLAIN_JA, "1: Japanese cannot be restored")
    expect(enc1 !== enc2, "1: does not change with the nonce")
    expect(!enc1.includes(PLAIN), "1: the plaintext is in the ciphertext")
    return {
        shape: enc1.replace(/:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/, ":<nonce>:<body>"),
        key_id_of_value: ConfigSecretKeyIdOf(enc1),
        key_id_expected: ID.a,
        is_encrypted: IsConfigSecretEncrypted(enc1),
        same_plain_differs: enc1 !== enc2,
        roundtrip: DecryptConfigSecret(enc1, "app:ai.api_key") === PLAIN,
        roundtrip_ja: DecryptConfigSecret(encJa, "db:password") === PLAIN_JA,
        keyring: ConfigKeyringInfo(),
        // A different AAD (ciphertext copied to another field or another index)
        other_path: outcome(() => DecryptConfigSecret(enc1, "app:notify.webhooks.0.token")),
        other_file: outcome(() => DecryptConfigSecret(enc1, "auth:ai.api_key")),
        // Tampering
        tampered: outcome(() => DecryptConfigSecret(enc1.slice(0, -2) + (enc1.endsWith("AA") ? "BB" : "AA"), "app:ai.api_key")),
        bad_format: outcome(() => DecryptConfigSecret("enc:v1:zzzz:abc", "app:ai.api_key")),
        short_nonce: outcome(() => DecryptConfigSecret(`enc:v1:${ID.a}:AAAA:${"A".repeat(40)}`, "app:ai.api_key")),
        // Things that are not encrypted
        skip_env_ref: EncryptConfigSecret("${KZ_ENV_AI_KEY}", "app:ai.api_key"),
        skip_empty: EncryptConfigSecret("", "app:ai.api_key"),
        skip_already: EncryptConfigSecret(enc1, "app:ai.api_key") === enc1,
        // Names that are not KZ_ENV_ and mixed values are encrypted as secrets
        encrypt_non_kz_env: IsConfigSecretEncrypted(EncryptConfigSecret("${AWS_SECRET_ACCESS_KEY}", "app:ai.api_key")),
        encrypt_mixed: IsConfigSecretEncrypted(EncryptConfigSecret("Bearer ${KZ_ENV_TOKEN}", "app:notify.webhooks.0.headers.Authorization")),
        enc1,
    }
})

// ------------------------------------------------------------------ 2. A different key; an old key (environment variable)

const encA = envCase.enc1
const envRing = {
    other_key: withEnv({ KZ_CONFIG_KEY: B64.b }, () => outcome(() => DecryptConfigSecret(encA, "app:ai.api_key"))),
    previous_key: withEnv({ KZ_CONFIG_KEY: B64.b, KZ_CONFIG_KEY_PREVIOUS: `${B64.c}, ${B64.a}` }, () => {
        const reEnc = EncryptConfigSecret(PLAIN, "app:ai.api_key")
        return {
            old_value_readable: DecryptConfigSecret(encA, "app:ai.api_key") === PLAIN,
            new_value_key_id: ConfigSecretKeyIdOf(reEnc),
            keyring: ConfigKeyringInfo(),
        }
    }),
    invalid_key: withEnv({ KZ_CONFIG_KEY: "too-short" }, () => outcome(() => EncryptConfigSecret(PLAIN, "app:ai.api_key"))),
    invalid_previous: withEnv({ KZ_CONFIG_KEY: B64.b, KZ_CONFIG_KEY_PREVIOUS: B64.a.slice(0, 20) }, () => outcome(() => DecryptConfigSecret(encA, "app:ai.api_key"))),
    // Buffer.from skips non-base64 characters, so write it back and look
    invalid_chars: withEnv({ KZ_CONFIG_KEY: B64.a.slice(0, 10) + "!!" + B64.a.slice(10) }, () => outcome(() => EncryptConfigSecret(PLAIN, "app:ai.api_key"))),
}

// ------------------------------------------------------------------ 3. Key file

const fileDir = path.join(tmp, "keys")
const keyFile = path.join(fileDir, "config.key")
const filesIn = () => existsSync(fileDir) ? readdirSync(fileDir).sort() : []

const fileCase = withEnv({ KZ_CONFIG_KEY_FILE: keyFile }, () => {
    // Decrypting with no key does not create one (a key is only read when reading; never created by decrypting)
    const decryptWithoutKey = outcome(() => DecryptConfigSecret(encA, "app:ai.api_key"))
    const filesAfterDecrypt = filesIn()
    const enc = EncryptConfigSecret(PLAIN, "app:ai.api_key")
    const mode = (statSync(keyFile).mode & 0o777).toString(8)
    const createdId = ConfigKeyringInfo().currentKeyId!
    expect(ConfigSecretKeyIdOf(enc) === createdId, "3: the id of the created key differs from the key id in the ciphertext")
    // Re-reading gives the same key (read from the file)
    ResetConfigKeyring()
    const reread = DecryptConfigSecret(enc, "app:ai.api_key") === PLAIN && ConfigKeyringInfo().currentKeyId === createdId
    return {
        decrypt_without_key: decryptWithoutKey,
        files_after_decrypt: filesAfterDecrypt,
        files_after_encrypt: filesIn(),
        mode,
        reread,
        created_log: logs.some(l => l.includes(`created config key (id ${createdId})`)),
    }
})

// Old key file: move the current key to old, and make another key the current one (same layout as the key swap procedure)
const rotateDir = path.join(tmp, "rotate")
const rotateFile = path.join(rotateDir, "config.key")
const rotateCase = (() => {
    const encWithA = withEnv({ KZ_CONFIG_KEY: B64.a }, () => EncryptConfigSecret(PLAIN, "redis:password"))
    withEnv({ KZ_CONFIG_KEY_FILE: rotateFile }, () => EncryptConfigSecret("x", "app:mail.pass")) // Only creates the directory
    writeFileSync(rotateFile, B64.b + "\n", { mode: 0o600 })
    writeFileSync(`${rotateFile}.${ID.a}`, B64.a + "\n", { mode: 0o600 })
    // An old key whose id in the name differs from its contents is not used
    writeFileSync(`${rotateFile}.${ID.c.replace(/^./, c => c === "0" ? "1" : "0")}`, B64.c + "\n", { mode: 0o600 })
    // An old key readable by the group is used, with a warning
    writeFileSync(`${rotateFile}.${ID.c}`, B64.c + "\n", { mode: 0o644 })
    return withEnv({ KZ_CONFIG_KEY_FILE: rotateFile }, () => ({
        keyring: { ...ConfigKeyringInfo(), file: "<tmp>/rotate/config.key", keyIds: ConfigKeyringInfo().keyIds.sort() },
        old_value_readable: DecryptConfigSecret(encWithA, "redis:password") === PLAIN,
        new_value_key_id: ConfigSecretKeyIdOf(EncryptConfigSecret(PLAIN, "redis:password")),
        mismatch_warned: logs.some(l => l.includes("Ignored.")),
        permission_warned: logs.some(l => l.includes(`config.key.${ID.c}`) && l.includes("chmod 600")),
    }))
})()

// Another process created the key after this one read: on meeting an unknown key id, re-read once
const lateDir = path.join(tmp, "late")
const lateFile = path.join(lateDir, "config.key")
const lateCase = withEnv({ KZ_CONFIG_KEY_FILE: lateFile }, () => {
    const empty = ConfigKeyringInfo().keyIds
    mkdirSync(lateDir, { recursive: true })
    writeFileSync(lateFile, B64.a + "\n", { mode: 0o600 })
    return {
        cached_empty: empty,
        readable_after_reload: DecryptConfigSecret(encA, "app:ai.api_key") === PLAIN,
    }
})

// KZ_CONFIG_KEY_AUTOGEN=off: do not create
const offDir = path.join(tmp, "off")
const offCase = withEnv({ KZ_CONFIG_KEY_FILE: path.join(offDir, "config.key"), KZ_CONFIG_KEY_AUTOGEN: "off" }, () => ({
    encrypt: outcome(() => EncryptConfigSecret(PLAIN, "app:ai.api_key")),
    dir_created: existsSync(offDir),
}))

// Concurrent creation: start child processes side by side and encrypt at once with no key file. All of them get the same key id
const raceDir = path.join(tmp, "race")
const raceFile = path.join(raceDir, "config.key")
const CHILDREN = 6
const runChild = (startAt: number) => new Promise<string>((resolve, reject) => {
    const env = { ...process.env, KZ_CONFIG_KEY_FILE: raceFile, CHILD_START_AT: String(startAt) }
    for (const k of ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN"]) { delete env[k] }
    const child = spawn("npx", ["tsx", path.join(HERE, "fixtures/config_secret_child.ts")], { env, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { err += d })
    child.on("close", code => code === 0 ? resolve(out) : reject(new Error(`child exited ${code}: ${err}`)))
})
const startAt = Date.now() + 4000
const raceOut = await Promise.all(Array.from({ length: CHILDREN }, () => runChild(startAt)))
logs.push(...raceOut)
const raceIds = raceOut.map(o => o.trim().split("\n").at(-1)!)
const raceFileId = withEnv({ KZ_CONFIG_KEY_FILE: raceFile }, () => ConfigKeyringInfo().currentKeyId)
const raceCase = {
    children: CHILDREN,
    all_same_key: new Set(raceIds).size === 1 && raceIds[0] === raceFileId,
    created_logs: raceOut.filter(o => o.includes("created config key")).length,
    files: readdirSync(raceDir).sort(),
}

// ------------------------------------------------------------------ 4. Neither the key nor the plaintext appears in logs or exceptions

const secretsToHide = [B64.a, B64.b, B64.c, KEY_A.toString("hex"), PLAIN, PLAIN_JA, "child-secret"]
const leaks = secretsToHide.filter(s => [...logs, ...errors].some(l => l.includes(s)))
expect(leaks.length === 0, `4: a key or plaintext appeared in logs or exceptions: ${leaks.length}`)

rmSync(tmp, { recursive: true, force: true })
for (const k of ENV_KEYS) { delete process.env[k] }

if (failures.length) {
    console.error("[GOLDEN] config_secret", failures.join("\n"))
    process.exit(1)
}

const { enc1: _enc1, ...envCaseOut } = envCase
compareGolden(GOLDEN_PATH, {
    key_ids: ID,
    env: envCaseOut,
    env_keyring: envRing,
    file: fileCase,
    file_rotate: rotateCase,
    file_late: lateCase,
    autogen_off: { ...offCase, encrypt: { ...offCase.encrypt, message: offCase.encrypt.message?.replace(tmp, "<tmp>") } },
    race: raceCase,
    leaks,
})
