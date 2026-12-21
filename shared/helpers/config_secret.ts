// SECURITY (secrets): building blocks for encrypting secrets in the config files (YAML in CONFIG_DIR).
//
// - Format: `enc:v1:<key id>:<nonce>:<ciphertext + tag>` (AES-256-GCM; nonce and ciphertext in base64url). The key id is the
//   first 8 hex digits of the key's SHA-256.
// - The AAD is "file and path" (e.g. `app:ai.api_key`, down to the concrete index or key). Ciphertext copied to another field
//   does not decrypt.
// - Keyring: one current key (used to encrypt) and old keys (decrypt only). If the environment variables KZ_CONFIG_KEY and
//   KZ_CONFIG_KEY_PREVIOUS (comma-separated) are set, only they are used. Otherwise the key file (KZ_CONFIG_KEY_FILE,
//   default /var/lib/kazamap-keys/config.key) and `<file name>.<key id>` (old keys) in the same directory are read.
// - Keys are read only when needed (on meeting ciphertext, or when encrypting). A setup without encryption (simple mode, off)
//   never touches the key file.
// - A missing key is created only when encrypting (never when decrypting). With KZ_CONFIG_KEY_AUTOGEN=off it is not created
//   and an error is raised instead (for ECS and the like).
// - Key values and plain text never appear in logs or exceptions. Only key ids, file locations and AADs do.
//
// config.ts (Get, Peek, Put) uses this through the "per-file secrets" section below.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs"
import path from "node:path"
import { IsEnvRefOnly } from "../setup/env"
import { ExpandSecretPath, SECRET_RULES } from "../setup/secrets"

export const CONFIG_SECRET_PREFIX = "enc:v1:"
const ENCRYPTED_RE = /^enc:v1:([0-9a-f]{8}):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/
const ALGORITHM = "aes-256-gcm"
const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
export const DEFAULT_CONFIG_KEY_FILE = "/var/lib/kazamap-keys/config.key"

export type ConfigSecretErrorReason =
    /** No key at all (when decrypting; when encrypting, it could not be created because of KZ_CONFIG_KEY_AUTOGEN=off) */
    | "key_missing"
    /** The ciphertext's key id is not in the keyring (key lost, or ciphertext from another environment) */
    | "key_mismatch"
    /** KZ_CONFIG_KEY or the key file is not 32 bytes in base64 */
    | "key_invalid"
    /** Starts with `enc:v1:` but is malformed */
    | "bad_format"
    /** The key matches but decryption fails (wrong AAD: copied from another field, or tampered with) */
    | "decrypt_failed"
    /** The key file cannot be read (permissions and the like; DecryptConfigSecrets treats it as a decryption failure) */
    | "key_unreadable"
    /** The key comes from an environment variable (KZ_CONFIG_KEY), so there is no key file to rotate (rotate with KZ_CONFIG_KEY_PREVIOUS) */
    | "key_from_env"
    /** Another process held the key lock past the wait time (in the middle of a rotation or a save) */
    | "key_busy"

/** Decryption or encryption failure. message and properties never contain key values, plain text or ciphertext */
export class ConfigSecretError extends Error {
    constructor(
        readonly reason: ConfigSecretErrorReason,
        message: string,
        readonly detail: { aad?: string, keyId?: string, currentKeyId?: string } = {},
    ) {
        super(`${reason}: ${message}`)
        this.name = "ConfigSecretError"
    }
}

interface ConfigKey { id: string, key: Buffer }

interface ConfigKeyring {
    source: "env" | "file"
    /** Key file (when source is file) */
    file?: string
    current?: ConfigKey
    /** Key id -> key (the current key included) */
    byId: Map<string, Buffer>
    /** Stamp of the current key file at read time (source file; null if missing). Used to notice rotations by other processes */
    stamp?: string | null
}

/** The keyring read (read once when first needed; ResetConfigKeyring rereads it after a rotation or in tests) */
let keyring: ConfigKeyring | undefined

export const ConfigKeyIdOf = (key: Buffer): string => createHash("sha256").update(key).digest("hex").slice(0, 8)

/** Decodes a base64 key to 32 bytes. Otherwise key_invalid (where is the env name or file location; the value is never shown) */
const parseKey = (text: string, where: string): ConfigKey => {
    const trimmed = text.trim()
    const key = Buffer.from(trimmed, "base64")
    // Buffer.from silently skips non-base64 characters, so also check that encoding it again gives the same string
    if (key.length !== KEY_BYTES || key.toString("base64").replace(/=+$/, "") !== trimmed.replace(/=+$/, "")) {
        throw new ConfigSecretError("key_invalid", `${where} is not a ${KEY_BYTES}-byte base64 key (e.g. openssl rand -base64 ${KEY_BYTES})`)
    }
    return { id: ConfigKeyIdOf(key), key }
}

const keyFileOf = () => process.env.KZ_CONFIG_KEY_FILE || DEFAULT_CONFIG_KEY_FILE

/** Stamp of the key file (ino, mtime, size; rotation uses rename, so ino changes). null if missing */
const keyFileStampOf = (file: string): string | null => {
    try {
        const st = statSync(file)
        return `${st.ino}:${st.mtimeMs}:${st.size}`
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") { return null }
        throw e
    }
}

/** Regular expression that takes the key id from an old key file name (`<file name>.<key id>`) */
const oldKeyFileRe = (file: string) => new RegExp(`^${path.basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.([0-9a-f]{8})$`)

/** Reads a key file. undefined if missing. Only warns if group or other can read it */
const readKeyFile = (file: string): ConfigKey | undefined => {
    let text: string
    try {
        text = readFileSync(file, "utf-8")
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") { return undefined }
        throw e
    }
    const parsed = parseKey(text, file)
    if (statSync(file).mode & 0o077) {
        console.warn("[CONFIG]", `config key file ${file} (id ${parsed.id}) is readable by group/other. chmod 600 it.`)
    }
    return parsed
}

const loadFromEnv = (): ConfigKeyring => {
    const current = parseKey(process.env.KZ_CONFIG_KEY!, "KZ_CONFIG_KEY")
    const previous = (process.env.KZ_CONFIG_KEY_PREVIOUS ?? "").split(",").filter(s => s.trim()).map((s, i) => parseKey(s, `KZ_CONFIG_KEY_PREVIOUS[${i}]`))
    return { source: "env", current, byId: new Map([...previous, current].map(k => [k.id, k.key])) }
}

const loadFromFile = (): ConfigKeyring => {
    const file = keyFileOf()
    // The stamp is taken before reading (if the file is replaced afterwards, the next look sees a different stamp and rereads)
    const stamp = keyFileStampOf(file)
    const current = readKeyFile(file)
    const byId = new Map<string, Buffer>()
    // Old keys: `<file name>.<key id>` in the same directory. If the id in the name differs from the contents' id, the file is not
    // used (with a warning, so a mix-up is noticed)
    const re = oldKeyFileRe(file)
    let names: string[] = []
    try {
        names = readdirSync(path.dirname(file))
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") { throw e }
    }
    for (const name of names) {
        const id = name.match(re)?.[1]
        if (!id) { continue }
        let old: ConfigKey | undefined
        try {
            old = readKeyFile(path.join(path.dirname(file), name))
        } catch (e) {
            // One broken old key file must not make the whole keyring unreadable (ciphertext of the current and other old keys stays readable)
            if (!(e instanceof ConfigSecretError)) { throw e }
            console.warn("[CONFIG]", `config key file ${name} is not a valid key. Ignored.`)
            continue
        }
        if (!old) { continue }
        if (old.id !== id) {
            console.warn("[CONFIG]", `config key file ${name} contains key id ${old.id}, not ${id}. Ignored.`)
            continue
        }
        byId.set(old.id, old.key)
    }
    if (current) { byId.set(current.id, current.key) }
    return { source: "file", file, current, byId, stamp }
}

const loadKeyring = (): ConfigKeyring => {
    keyring ??= process.env.KZ_CONFIG_KEY ? loadFromEnv() : loadFromFile()
    return keyring
}

/** Creates a new key and writes it, with fsync, to a temp file (0600) next to the key file. The caller puts it in place (link, rename) */
const writeNewKeyTmp = (file: string): { created: ConfigKey, tmp: string } => {
    const key = randomBytes(KEY_BYTES)
    const created = { id: ConfigKeyIdOf(key), key }
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`
    const fd = openSync(tmp, "wx", 0o600)
    try {
        writeSync(fd, key.toString("base64") + "\n")
        fsyncSync(fd)
    } finally {
        closeSync(fd)
    }
    return { created, tmp }
}

/**
 * Creates the key file. migrate.js and app.js in the same container may create it at the same time, so it is written to a temp
 * file and put in place with link (EEXIST if it exists). Creating it directly with O_EXCL would let the other process read
 * an empty file before writing finishes. The loser reads the winner's key.
 */
const createKeyFile = (file: string): ConfigKey => {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const { created, tmp } = writeNewKeyTmp(file)
    try {
        linkSync(tmp, file)
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") { throw e }
        const won = readKeyFile(file)
        if (!won) { throw e }
        return won
    } finally {
        unlinkSync(tmp)
    }
    console.info("[CONFIG]", `created config key (id ${created.id}) at ${file}. Back up this file separately from CONFIG_DIR; secrets in the config cannot be read without it.`)
    if (ConfigKeyFileOnContainerLayer(file)) { console.warn("[CONFIG]", ConfigKeyContainerLayerWarning(file)) }
    return created
}

/** Warning text when the key is not on a volume (shown when the key is created and at startup) */
export const ConfigKeyContainerLayerWarning = (file: string) => `the config key ${file} is not on a volume (it is in the container's own filesystem). Recreating the container loses it, and the encrypted secrets cannot be read. Mount a volume on ${path.dirname(file)} (compose: key_store / tile_key_store) and copy the key there before recreating the container.`

/**
 * Whether the key file lives in the container's writable layer. Inside a container (/.dockerenv, /run/.containerenv), if the key
 * directory (or its nearest existing parent) is on the same filesystem as /, no volume is mounted (e.g. an old container not
 * recreated after compose was updated). Outside a container (running on the host) that is normal, so it is not checked.
 */
export const ConfigKeyFileOnContainerLayer = (file: string = keyFileOf()): boolean => {
    if (!["/.dockerenv", "/run/.containerenv"].some(p => existsSync(p))) { return false }
    try {
        let dir = path.dirname(file)
        while (!existsSync(dir) && path.dirname(dir) !== dir) { dir = path.dirname(dir) }
        return statSync(dir).dev === statSync("/").dev
    } catch {
        return false
    }
}

const LOCK_STALE_MS = 30_000
const LOCK_WAIT_MS = 10_000
const LOCK_RETRY_MS = 50
/** Depth of the key lock held by this process (saves and cleanup inside a rotation do not take it again) */
let lockDepth = 0

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Runs fn holding the key directory lock (`<key file>.lock`, created with O_EXCL).
 * Serializes key rotation, old-key cleanup and encrypting Puts across processes sharing the same key volume. This prevents a
 * concurrent rotation from overwriting and losing a new key, and old-key ciphertext read before a rotation from being written
 * after the cleanup.
 * - Re-entrant within one process (it runs synchronously, so it never interleaves with other calls)
 * - Not taken when keys come from environment variables (no key files are rotated or cleaned up)
 * - If the lock cannot be created (read-only key directory, permissions), warns and runs without it
 *   (then rotation and cleanup are impossible too, so there is no conflict)
 * - A lock older than LOCK_STALE_MS is a leftover of a crashed process and is removed and retaken.
 *   If it cannot be taken within LOCK_WAIT_MS, key_busy.
 */
export const WithConfigKeyLock = <T>(fn: () => T): T => {
    if (lockDepth > 0 || process.env.KZ_CONFIG_KEY) { return run(fn) }
    const file = keyFileOf()
    const lock = `${file}.lock`
    const deadline = Date.now() + LOCK_WAIT_MS
    let fd: number | undefined
    for (;;) {
        try {
            mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
            fd = openSync(lock, "wx", 0o600)
            break
        } catch (e) {
            const code = (e as NodeJS.ErrnoException).code
            if (code !== "EEXIST") {
                console.warn("[CONFIG]", `cannot create the config key lock ${lock} (${code}); continuing without it`)
                return run(fn)
            }
        }
        try {
            if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
                console.warn("[CONFIG]", `removing a stale config key lock ${lock}`)
                unlinkSync(lock)
                continue
            }
        } catch (e) {
            // The other process released it while we were looking
            if ((e as NodeJS.ErrnoException).code === "ENOENT") { continue }
            throw e
        }
        if (Date.now() > deadline) {
            throw new ConfigSecretError("key_busy", `the config key lock ${lock} is held by another process (rotating the key or saving the config). Retry later; remove it if no kazamap process is running.`)
        }
        sleepSync(LOCK_RETRY_MS)
    }
    try {
        writeSync(fd, `${process.pid}\n`)
        closeSync(fd)
        return run(fn)
    } finally {
        try { unlinkSync(lock) } catch { /* Even if already gone, the next one can take it */ }
    }
}

const run = <T>(fn: () => T): T => {
    lockDepth++
    try {
        return fn()
    } finally {
        lockDepth--
    }
}

/** The current key used for encryption. Created if missing (key_missing with KZ_CONFIG_KEY_AUTOGEN=off) */
const currentKeyForEncrypt = (): ConfigKey => {
    // With a key file, every encryption checks the file stamp and rereads if another process (tile-server's CLI, a second API
    // on the same volume) rotated the key. Writing on with an old key would produce values unreadable once that key is cleaned up.
    if (keyring?.source === "file" && keyFileStampOf(keyring.file!) !== keyring.stamp) { ResetConfigKeyring() }
    const ring = loadKeyring()
    if (ring.current) { return ring.current }
    // With source env, current always exists. Getting here means the key file is missing
    const file = ring.file!
    if (process.env.KZ_CONFIG_KEY_AUTOGEN === "off") {
        throw new ConfigSecretError("key_missing", `no config key. Set KZ_CONFIG_KEY (${KEY_BYTES}-byte base64, e.g. openssl rand -base64 ${KEY_BYTES}) or put the key in ${file}. KZ_CONFIG_KEY_AUTOGEN=off disables creating it.`)
    }
    const created = createKeyFile(file)
    ring.current = created
    ring.stamp = keyFileStampOf(file)
    ring.byId.set(created.id, created.key)
    return created
}

/** Whether the value is ciphertext (starts with `enc:v1:`; the format is not checked) */
export const IsConfigSecretEncrypted = (value: unknown): value is string =>
    typeof value === "string" && value.startsWith(CONFIG_SECRET_PREFIX)

/** Key id of a ciphertext (undefined if malformed) */
export const ConfigSecretKeyIdOf = (value: string): string | undefined => value.match(ENCRYPTED_RE)?.[1]

/**
 * Encrypts a secret with the current key. aad is "file and path" (e.g. `app:ai.api_key`).
 * An empty string, a value that is only `${KZ_ENV_...}` (the name is not a secret) and a value that is already ciphertext are returned as is.
 */
export const EncryptConfigSecret = (plain: string, aad: string): string => {
    if (plain === "" || IsEnvRefOnly(plain) || IsConfigSecretEncrypted(plain)) { return plain }
    const { id, key } = currentKeyForEncrypt()
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES })
    cipher.setAAD(Buffer.from(aad, "utf-8"))
    const body = Buffer.concat([cipher.update(plain, "utf-8"), cipher.final(), cipher.getAuthTag()])
    return `${CONFIG_SECRET_PREFIX}${id}:${nonce.toString("base64url")}:${body.toString("base64url")}`
}

/** Decrypts ciphertext with the keyring. Never creates a key. Failures are ConfigSecretError (callers treat the value as missing) */
export const DecryptConfigSecret = (value: string, aad: string): string => {
    const m = value.match(ENCRYPTED_RE)
    if (!m) { throw new ConfigSecretError("bad_format", `the encrypted value at ${aad} is malformed`, { aad }) }
    const [, keyId, nonceText, bodyText] = m
    let ring = loadKeyring()
    // With a key file, an unknown key id triggers one reread (another process may have created or rotated the key since)
    if (!ring.byId.has(keyId) && ring.source === "file") {
        ResetConfigKeyring()
        ring = loadKeyring()
    }
    const currentKeyId = ring.current?.id
    const key = ring.byId.get(keyId)
    if (!key) {
        throw ring.byId.size
            ? new ConfigSecretError("key_mismatch", `the value at ${aad} was encrypted with key ${keyId}, which is not in the keyring (current key ${currentKeyId ?? "none"})`, { aad, keyId, currentKeyId })
            : new ConfigSecretError("key_missing", `the value at ${aad} was encrypted with key ${keyId}, but no config key is available`, { aad, keyId })
    }
    const nonce = Buffer.from(nonceText, "base64url")
    const body = Buffer.from(bodyText, "base64url")
    if (nonce.length !== NONCE_BYTES || body.length < TAG_BYTES) {
        throw new ConfigSecretError("bad_format", `the encrypted value at ${aad} is malformed`, { aad, keyId })
    }
    try {
        const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES })
        decipher.setAAD(Buffer.from(aad, "utf-8"))
        decipher.setAuthTag(body.subarray(body.length - TAG_BYTES))
        return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString("utf-8")
    } catch {
        throw new ConfigSecretError("decrypt_failed", `the value at ${aad} cannot be decrypted with key ${keyId} (copied from another field, or modified)`, { aad, keyId, currentKeyId })
    }
}

/** State of the keyring for logs and status display (no key values). Read-only; never creates a key */
export const ConfigKeyringInfo = (): { source: "env" | "file", file?: string, currentKeyId?: string, keyIds: string[], onContainerLayer: boolean } => {
    const ring = loadKeyring()
    return { source: ring.source, file: ring.file, currentKeyId: ring.current?.id, keyIds: [...ring.byId.keys()], onContainerLayer: ring.source === "file" && ConfigKeyFileOnContainerLayer(ring.file) }
}

/** Rereads the keyring the next time it is needed (after a key rotation, in tests) */
export const ResetConfigKeyring = () => { keyring = undefined }

/** Makes a directory's rename and link durable (after a crash, the state is either before or after the swap) */
export const FsyncDir = (dir: string) => {
    let fd: number | undefined
    try {
        fd = openSync(dir, "r")
        fsyncSync(fd)
    } catch {
        // Some filesystems cannot fsync a directory (the contents were already made durable by the file's fsync)
    } finally {
        if (fd !== undefined) { closeSync(fd) }
    }
}

/**
 * Rotates the key file (steps 1 and 2 of a rotation): creates a new key, moves the current key to an old key
 * (`<file name>.<key id>`), and makes the new key current. Rewriting the secrets (step 3) and cleaning up old keys (step 4)
 * are the caller's job (RekeyConfigSecrets in config.ts).
 * - The current key is first linked under its old-key name, then the new key replaces it by rename, so a crash at any point
 *   leaves it in the keyring as either the current or an old key. If the old-key name already exists (an earlier rotation
 *   crashed half way), its contents are checked to be the same key.
 * - key_from_env when keys come from environment variables (rotate with KZ_CONFIG_KEY and KZ_CONFIG_KEY_PREVIOUS);
 *   key_missing when there is no key yet.
 * Key values are never returned, only key ids.
 */
export const RotateConfigKeyFile = (): { oldKeyId: string, newKeyId: string } => WithConfigKeyLock(() => {
    ResetConfigKeyring()
    const ring = loadKeyring()
    if (ring.source === "env") {
        throw new ConfigSecretError("key_from_env", "the config key is given by KZ_CONFIG_KEY. Rotate it by setting the new key to KZ_CONFIG_KEY and the old one to KZ_CONFIG_KEY_PREVIOUS, then encrypt the config again.")
    }
    const file = ring.file!
    const old = ring.current
    if (!old) { throw new ConfigSecretError("key_missing", `no config key at ${file} yet (it is created when a secret is first encrypted)`) }
    const oldFile = `${file}.${old.id}`
    try {
        linkSync(file, oldFile)
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") { throw e }
        if (readKeyFile(oldFile)?.id !== old.id) {
            throw new ConfigSecretError("key_invalid", `${oldFile} already exists and does not hold key ${old.id}. Move it away and retry.`)
        }
    }
    const { created, tmp } = writeNewKeyTmp(file)
    try {
        renameSync(tmp, file)
    } catch (e) {
        try { unlinkSync(tmp) } catch { /* A leftover never enters the keyring (its name does not match) */ }
        throw e
    }
    FsyncDir(path.dirname(file))
    ResetConfigKeyring()
    console.info("[CONFIG]", `rotated the config key: the current key is now ${created.id} (the previous key ${old.id} is kept as ${path.basename(oldFile)} until no secret uses it). Back up the key directory again.`)
    return { oldKeyId: old.id, newKeyId: created.id }
})

/**
 * Deletes old key files whose id is not in usedKeyIds (key ids used by ciphertext in the config files and their .bak).
 * Does nothing (null) when keys come from environment variables. removed: ids of deleted keys. kept: ids kept because still in use.
 */
export const RemoveUnusedOldConfigKeys = (usedKeyIds: readonly string[]): { removed: string[], kept: string[] } | null => WithConfigKeyLock(() => {
    ResetConfigKeyring()
    const ring = loadKeyring()
    if (ring.source === "env") { return null }
    const file = ring.file!
    const dir = path.dirname(file)
    const re = oldKeyFileRe(file)
    const removed: string[] = []
    const kept: string[] = []
    let names: string[] = []
    try {
        names = readdirSync(dir)
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") { throw e }
    }
    for (const name of names) {
        const id = name.match(re)?.[1]
        // An old-key name with the current key's id (a rotation crashed half way; same contents) can go too, since the current key exists
        if (!id) { continue }
        if (usedKeyIds.includes(id) && id !== ring.current?.id) {
            kept.push(id)
            continue
        }
        try {
            unlinkSync(path.join(dir, name))
            removed.push(id)
        } catch (e) {
            // Cannot delete (read-only mount, permissions). Harmless: it only joins the keyring as an unused old key
            console.warn("[CONFIG]", `cannot remove the old config key file ${name}`, (e as NodeJS.ErrnoException)?.code)
            kept.push(id)
        }
    }
    if (removed.length) {
        FsyncDir(dir)
        ResetConfigKeyring()
        console.info("[CONFIG]", `removed old config key(s) no secret uses any more: ${removed.join(", ")}`)
    }
    return { removed, kept }
})

// ---- Per-file secrets (used by config.ts) ----

/**
 * Secret paths per config file (<key>.yaml in CONFIG_DIR), built from the sections of SECRET_RULES in shared/setup/secrets.ts
 * (mail and ai are screen sections; in the files they live under mail and ai in app.yaml, i.e. the app entry).
 * tile-server's db.yaml has the same shape as db; servers.yaml has a db per tenant (decrypted on read only).
 * notify.webhooks.*.headers is an object, so each value (headers.<name>) is encrypted separately.
 */
const secretPathsOf = (rules: readonly { path: string }[], prefix = ""): string[] =>
    rules.map(r => prefix + (r.path.endsWith(".headers") ? `${r.path}.*` : r.path))

export const CONFIG_SECRET_PATHS: Readonly<Record<string, readonly string[]>> = {
    db: secretPathsOf(SECRET_RULES.db),
    redis: secretPathsOf(SECRET_RULES.redis),
    auth: secretPathsOf(SECRET_RULES.auth),
    app: secretPathsOf(SECRET_RULES.app),
    servers: secretPathsOf(SECRET_RULES.db, "*.db."),
}

/** Whether a config file may hold secrets */
export const HasConfigSecrets = (key: string): boolean => Object.hasOwn(CONFIG_SECRET_PATHS, key)

/** AAD: the file and the concrete path (e.g. `app:notify.webhooks.0.token`) */
export const ConfigSecretAad = (key: string, concretePath: string) => `${key}:${concretePath}`

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null

/** Value at a path (an empty path is the value itself, i.e. the parent of top-level keys) */
const valueAtPath = (v: unknown, p: string): unknown =>
    p === "" ? v : p.split(".").reduce<unknown>((cur, seg) => (isObj(cur) && Object.hasOwn(cur, seg) ? (cur as Obj)[seg] : undefined), v)

const setAtPath = (v: unknown, p: string, value: unknown) => {
    const segs = p.split(".")
    const parent = valueAtPath(v, segs.slice(0, -1).join("."))
    if (isObj(parent)) { (parent as Obj)[segs[segs.length - 1]] = value }
}
const deleteAtPath = (v: unknown, p: string) => {
    const segs = p.split(".")
    const parent = valueAtPath(v, segs.slice(0, -1).join("."))
    if (Array.isArray(parent)) { parent[Number(segs[segs.length - 1])] = undefined }
    else if (isObj(parent)) { delete (parent as Obj)[segs[segs.length - 1]] }
}

/** Concrete secret paths in a value (paths without a value are left out) */
const secretPathsIn = (key: string, data: unknown): string[] =>
    (CONFIG_SECRET_PATHS[key] ?? []).flatMap(pattern => ExpandSecretPath(data, pattern)).filter(p => valueAtPath(data, p) !== undefined)

/**
 * Whether a value counts as a plain secret. Empty values, values that are only `${KZ_ENV_...}` (the name is not a secret) and
 * ciphertext are not. Numbers (password: 1234 in YAML) are plain secrets too (they come back as strings after encryption).
 */
const isPlainSecret = (v: unknown): v is string | number =>
    (typeof v === "string" && v !== "" && !IsEnvRefOnly(v) && !IsConfigSecretEncrypted(v)) || (typeof v === "number" && Number.isFinite(v))

/** State of a secret in a config file (never contains the value) */
export interface ConfigSecretFinding {
    /** Config file key (db, app and so on) */
    key: string
    /** Concrete path */
    path: string
    /** plain: still plain text. old_key: ciphertext of an old key (readable). unreadable: unreadable ciphertext (treated as missing) */
    state: "plain" | "old_key" | "unreadable"
    /** Key id of the ciphertext (old_key, unreadable) */
    keyId?: string
    /** Why it is unreadable (unreadable) */
    reason?: ConfigSecretErrorReason
    /** Text for the log (unreadable; holds no values) */
    message?: string
}

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v))

/**
 * Returns a copy of the config contents (parsed YAML) with ciphertext decrypted, and what was found (plain, old key, unreadable).
 * Unreadable ciphertext becomes missing (undefined inside an array). Keys are read only when there is ciphertext (never created).
 */
export const DecryptConfigSecrets = <T>(key: string, data: T): { value: T, findings: ConfigSecretFinding[] } => {
    const findings: ConfigSecretFinding[] = []
    const paths = secretPathsIn(key, data)
    if (!paths.length) { return { value: data, findings } }
    const value = clone(data)
    for (const p of paths) {
        const v = valueAtPath(value, p)
        if (isPlainSecret(v)) {
            findings.push({ key, path: p, state: "plain" })
            continue
        }
        if (!IsConfigSecretEncrypted(v)) { continue }
        const keyId = ConfigSecretKeyIdOf(v)
        try {
            setAtPath(value, p, DecryptConfigSecret(v, ConfigSecretAad(key, p)))
            if (keyId !== loadKeyring().current?.id) { findings.push({ key, path: p, state: "old_key", keyId }) }
        } catch (e) {
            // fs errors such as key file permissions also become "unreadable", so readers of the config do not crash.
            // An fs message holds only the location and the code
            const err = e instanceof ConfigSecretError ? e : new ConfigSecretError("key_unreadable", `the config key cannot be read (${(e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message})`, { aad: ConfigSecretAad(key, p), keyId })
            deleteAtPath(value, p)
            findings.push({ key, path: p, state: "unreadable", keyId, reason: err.reason, message: err.message })
        }
    }
    return { value, findings }
}

/** Whether a ciphertext represents the plain text plain (one that cannot be decrypted does not) */
const sameSecret = (cipher: string, plain: string, aad: string) => {
    try {
        return DecryptConfigSecret(cipher, aad) === plain
    } catch (e) {
        if (e instanceof ConfigSecretError) { return false }
        throw e
    }
}

export interface ApplyConfigSecretsOptions {
    /** Whether to encrypt plain secrets (false in simple mode with encryption off) */
    encrypt: boolean
    /** Keep previous ciphertext only if it uses the current key; old-key ciphertext is rewritten ("encrypt now", key rotation) */
    reencryptOldKeys?: boolean
}

/**
 * Returns a copy of the contents to write, with secrets in their written form (ciphertext or plain).
 * previous is the file's current contents (ciphertext as is).
 * - An unchanged secret (equal to the decrypted previous ciphertext) keeps the previous ciphertext, so the file does not change
 *   on every save because of the nonce, and existing ciphertext stays even when encryption is turned off.
 * - Other plain values are encrypted with encrypt, otherwise left plain.
 * - Values that are already ciphertext (passed as ciphertext by the caller) stay as they are.
 * Keys are read only when encrypting or comparing with previous ciphertext (when encrypting, a missing key is created;
 * ConfigSecretError with KZ_CONFIG_KEY_AUTOGEN=off).
 */
export const ApplyConfigSecrets = <T>(key: string, data: T, previous: unknown, options: ApplyConfigSecretsOptions): T => {
    const paths = secretPathsIn(key, data)
    if (!paths.length) { return data }
    const value = clone(data)
    for (const p of paths) {
        const v = valueAtPath(value, p)
        if (!isPlainSecret(v)) { continue }
        const plain = String(v)
        const aad = ConfigSecretAad(key, p)
        const prev = valueAtPath(previous, p)
        if (IsConfigSecretEncrypted(prev) && sameSecret(prev, plain, aad)
            && !(options.reencryptOldKeys && ConfigSecretKeyIdOf(prev) !== loadKeyring().current?.id)) {
            setAtPath(value, p, prev)
            continue
        }
        if (options.encrypt) { setAtPath(value, p, EncryptConfigSecret(plain, aad)) }
    }
    return value
}

/**
 * Contents rewritten by "encrypt now": a copy with plain secrets and old-key ciphertext encrypted with the current key.
 * Unreadable ciphertext stays as is (Get and Peek make it missing, so rewriting from decrypted values would lose it).
 * changed tells whether there was anything to rewrite.
 */
export const ReencryptConfigSecrets = <T>(key: string, raw: T): { value: T, changed: boolean } => {
    const paths = secretPathsIn(key, raw)
    if (!paths.length) { return { value: raw, changed: false } }
    const value = clone(raw)
    let changed = false
    for (const p of paths) {
        const v = valueAtPath(value, p)
        const aad = ConfigSecretAad(key, p)
        if (isPlainSecret(v)) {
            setAtPath(value, p, EncryptConfigSecret(String(v), aad))
            changed = true
            continue
        }
        if (!IsConfigSecretEncrypted(v)) { continue }
        const currentId = currentKeyForEncrypt().id
        if (ConfigSecretKeyIdOf(v) === currentId) { continue }
        let plain: string
        try {
            plain = DecryptConfigSecret(v, aad)
        } catch (e) {
            if (e instanceof ConfigSecretError) { continue }
            throw e
        }
        setAtPath(value, p, EncryptConfigSecret(plain, aad))
        changed = true
    }
    return { value, changed }
}

/** Key ids used by ciphertext in the contents (to decide whether old keys can go; unreadable ciphertext's key ids too) */
export const ConfigSecretKeyIdsIn = (key: string, data: unknown): string[] =>
    secretPathsIn(key, data).flatMap(p => {
        const v = valueAtPath(data, p)
        const id = IsConfigSecretEncrypted(v) ? ConfigSecretKeyIdOf(v) : undefined
        return id ? [id] : []
    })

/** Whether the contents have readable ciphertext of a key other than the current one (for rewriting a .bak) */
export const HasOldKeyConfigSecrets = (key: string, data: unknown): boolean => {
    const paths = secretPathsIn(key, data)
    if (!paths.some(p => IsConfigSecretEncrypted(valueAtPath(data, p)))) { return false }
    const ring = loadKeyring()
    return paths.some(p => {
        const v = valueAtPath(data, p)
        if (!IsConfigSecretEncrypted(v)) { return false }
        const id = ConfigSecretKeyIdOf(v)
        return id !== undefined && id !== ring.current?.id && ring.byId.has(id)
    })
}

/** Whether the contents have plain secrets (for cleaning up a .bak) */
export const HasPlainConfigSecrets = (key: string, data: unknown): boolean =>
    secretPathsIn(key, data).some(p => isPlainSecret(valueAtPath(data, p)))

/**
 * Whether config secrets are written encrypted, judged from db.yaml's contents: always in strict mode (sql_mode: strict),
 * and in simple mode with encrypt_secrets: true. tile-server decides from its own db.yaml too.
 */
export const ConfigSecretEncryptionOf = (db: unknown): boolean =>
    isObj(db) && ((db as Obj).sql_mode === "strict" || (db as Obj).encrypt_secrets === true)
