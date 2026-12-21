import path from "node:path"
import { AnyObject } from "../types"
import _ from "ansuko"
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs"
import * as yaml from "js-yaml"
import deepmerge from "deepmerge"
import { CONFIG_APPLY, CONFIG_RECHECK_MS } from "../types/config_apply"
import {
    ApplyConfigSecrets, ConfigKeyringInfo, ConfigSecretEncryptionOf, ConfigSecretError, type ConfigSecretFinding, ConfigSecretKeyIdsIn, DecryptConfigSecrets,
    ConfigKeyContainerLayerWarning, FsyncDir, HasConfigSecrets, HasOldKeyConfigSecrets, HasPlainConfigSecrets, ReencryptConfigSecrets, RemoveUnusedOldConfigKeys, RotateConfigKeyFile,
    WithConfigKeyLock,
} from "./config_secret"

// Reads and writes the YAML config files in CONFIG_DIR, with a per-process cache.
//
// SECURITY (secrets): config secret encryption. Get, Peek and ReadYamlFile decrypt ciphertext (enc:v1:...) when reading, and Put
// encrypts plain secrets when writing (when the setup encrypts). Which values are secrets: CONFIG_SECRET_PATHS in config_secret.ts
// (from SECRET_RULES). The cache and returned values are always plain. Unreadable ciphertext is treated as missing, and only its
// location is logged with [CONFIG]. When changing: never log or return secret values, and keep writes going through Put.

const privateConfigs:AnyObject<AnyObject> = {}

/** File stamp at read time (Put replaces by rename, so ino changes too; size and ino also catch two writes in the same millisecond) */
interface FileStamp { mtimeMs: number, size: number, ino: number }
/** Per key: the file stamp at the last read attempt (null if the file was gone) and when it was last checked */
const stamps: AnyObject<{ stamp: FileStamp | null, checkedAt: number }> = {}

const yamlPathOf = (key: string) => path.resolve(process.env.CONFIG_DIR!, `${key}.yaml`)

const stampOf = (yamlPath: string): FileStamp | null => {
    try {
        const s = statSync(yamlPath)
        return { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino }
    } catch {
        return null
    }
}

const sameStamp = (a: FileStamp | null, b: FileStamp | null) =>
    a === null || b === null ? a === b : a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino

/**
 * Whether the cache can be used as is. Only keys whose CONFIG_APPLY is immediate (app, auth) are reread, and even those are not
 * stat-ed until CONFIG_RECHECK_MS has passed since the last check. db, redis and the like keep their startup values: pools and
 * connections are not rebuilt, so new values alone would disagree with them.
 */
const isFresh = (key: string, yamlPath: string): boolean => {
    if ((CONFIG_APPLY as AnyObject)[key] !== "immediate") { return true }
    const held = stamps[key]
    if (!held) { return true }
    const now = Date.now()
    if (now - held.checkedAt < CONFIG_RECHECK_MS) { return true }
    if (sameStamp(stampOf(yamlPath), held.stamp)) {
        held.checkedAt = now
        return true
    }
    return false
}

/** Reads the YAML into the cache. false if missing, empty or unreadable (the cache is left alone) */
const load = <T>(key: string, yamlPath: string): T | false => {
    // The stamp is taken before reading: if the file is replaced while being read, the next check sees a different stamp and rereads.
    // A failed read (gone, empty, error) also keeps its stamp, so it is not retried until the file changes (and is logged once).
    const stamp = stampOf(yamlPath)
    stamps[key] = { stamp, checkedAt: Date.now() }
    if (!stamp) { return false }
    const raw = readYaml<T>(yamlPath)
    // Nothing is cached in privateConfigs for a file without contents
    if (raw === false) { return false }
    const data = decryptSecrets(key, raw, { warn: true })
    privateConfigs[key] = data as AnyObject
    return data
}

/** Current contents of db.yaml, ciphertext left as is. Used only to decide whether to encrypt (sql_mode and encrypt_secrets are not secrets) */
const rawDbConfig = (): unknown => {
    const yamlPath = yamlPathOf("db")
    return existsSync(yamlPath) ? readYaml(yamlPath) : false
}

/**
 * Whether config secrets are written encrypted: sql_mode: strict or encrypt_secrets: true in db.yaml.
 * When db.yaml itself is being written, the new contents decide.
 */
export const ConfigSecretEncryption = (key?: string, data?: unknown): boolean =>
    ConfigSecretEncryptionOf(key === "db" && data !== undefined ? data : rawDbConfig())

/**
 * Decrypts ciphertext in what was read. With warn, logs with [CONFIG] the locations (never the values) of unreadable ciphertext and,
 * only when the setup encrypts, of plain secrets.
 * An unreadable key (malformed KZ_CONFIG_KEY, key file permissions) only makes that ciphertext missing; it does not throw.
 */
const decryptSecrets = <T>(key: string, raw: T, { warn }: { warn: boolean }): T => {
    if (!HasConfigSecrets(key)) { return raw }
    const { value, findings } = DecryptConfigSecrets(key, raw)
    if (warn) { warnFindings(key, raw, findings) }
    return value
}

/**
 * "How to fix it" text added to the plain-secret warning, per file key. The fix differs by process (the API: the system settings
 * screen; tile-server: saving the setup again), so each process sets it at startup with SetPlainSecretHint.
 * The default only suggests `${KZ_ENV_...}`, which works in every process.
 */
let plainSecretHint: (key: string) => string = () => "Write ${KZ_ENV_...} instead."
export const SetPlainSecretHint = (hint: (key: string) => string) => { plainSecretHint = hint }

/**
 * "How to fix it" text for the unreadable-ciphertext warning (lost or different key), per file key. If the db.yaml or redis.yaml
 * password cannot be read, there is no database or Redis connection, so not even the server admin account can sign in to fix it on screen.
 */
const unreadableSecretHint = (key: string): string => {
    if (key === "db" || key === "redis") {
        return `It is encrypted with a config key that is missing or different, so the ${key === "db" ? "database" : "Redis"} connection fails and nobody can sign in to fix it on screen. `
            + `Restore the config key, or write the password again in plain text in ${key}.yaml and restart: see the config-secrets guide, "When the key is lost".`
    }
    if (key === "servers") { return "Write it again in servers.yaml (in plain text or as ${KZ_ENV_...})." }
    return "Enter it again in the settings."
}

const warnFindings = (key: string, raw: unknown, findings: ConfigSecretFinding[]) => {
    for (const f of findings.filter(f => f.state === "unreadable")) {
        console.warn("[CONFIG]", `${key}.yaml: ${f.path} cannot be read and is treated as missing. ${unreadableSecretHint(key)}`, f.message)
    }
    const plain = findings.filter(f => f.state === "plain")
    if (plain.length && ConfigSecretEncryption(key, raw)) {
        console.warn("[CONFIG]", `${key}.yaml has plain-text secrets: ${plain.map(f => f.path).join(", ")}. ${plainSecretHint(key)}`)
    }
}

/** Reads a YAML file. false if empty, comments only, or unreadable */
const readYaml = <T>(yamlPath: string): T | false => {
    try {
        const context = readFileSync(yamlPath, "utf-8")
        if (!context) { return false }
        const data = yaml.load(context, { schema: yaml.JSON_SCHEMA })
        // A comments-only or empty document means "not configured" (placeholder db.yaml and the like)
        if (_.isNil(data)) { return false }
        return data as T
    } catch (e) {
        // Some js-yaml versions throw YAMLException for an empty document (comments only). That is the normal "not configured" case,
        // so it quietly returns false; only other syntax errors are logged.
        if (e instanceof yaml.YAMLException && /empty/i.test((e as Error).message)) { return false }
        // SECURITY (secrets): log only the reason and position (line, column) of a YAML error. js-yaml's message quotes the lines
        // around the error, which could include password lines of db.yaml or servers.yaml.
        if (e instanceof yaml.YAMLException) {
            const mark = (e as yaml.YAMLException & { mark?: { line: number, column: number } }).mark
            console.error("[CONFIG_HELPER]", "Read config error", `${path.basename(yamlPath)}: ${e.reason}${mark ? ` (line ${mark.line + 1}, column ${mark.column + 1})` : ""}`)
            return false
        }
        console.error("[CONFIG_HELPER]", "Read config error", path.basename(yamlPath), (e as Error)?.message)
        return false
    }
}

/** Dumps to a config YAML string, in the same form as Put (used by tile-server's kazamap-tile tenant add to append to servers.yaml) */
export const DumpYaml = (data: AnyObject): string => yaml.dump(data, { schema: yaml.JSON_SCHEMA })

/** Parses a YAML string, the same way as Get. false if empty or invalid */
export const ParseYaml = <T = AnyObject>(text: string): T | false => {
    try {
        const data = yaml.load(text, { schema: yaml.JSON_SCHEMA })
        return _.isNil(data) ? false : data as T
    } catch {
        return false
    }
}

/**
 * Reads a YAML file outside CONFIG_DIR, without caching (tile-server's kazamap-tile config check --file). false if empty,
 * comments only, or unreadable. With key, ciphertext is decrypted as for that key's file (servers.yaml).
 */
export const ReadYamlFile = <T = AnyObject>(yamlPath: string, key?: string): T | false => {
    const raw = readYaml<T>(yamlPath)
    return raw === false || key === undefined ? raw : decryptSecrets(key, raw, { warn: true })
}

/**
 * Reads a config. From the second call on, returns the in-process cache (the same object until reread; regions.ts, cors.ts and
 * auth_config.ts rebuild when it changes). For immediate keys, the file stamp is checked every CONFIG_RECHECK_MS and the file
 * is reread if it changed (a Put by another process, or YAML edited by hand).
 * SECURITY (authentication): if the file is gone, empty or has a syntax error at reread, the previous values stay in use.
 * Otherwise a half-written or mistyped file could drop auth to "none" and let anyone in. A fixed file is read at the next check;
 * to really remove a config, use Delete or restart.
 */
export const Get = <T = AnyObject>(key:string, force:boolean = false): T | false => {
    const yamlPath = yamlPathOf(key)
    if (_.has(privateConfigs, key) && !force) {
        if (isFresh(key, yamlPath)) { return privateConfigs[key] as T }
        const reloaded = load<T>(key, yamlPath)
        if (reloaded === false) {
            console.warn("[CONFIG_HELPER]", `${key}.yaml was changed but is missing, empty or invalid; keep using the previous values`)
            return privateConfigs[key] as T
        }
        console.info("[CONFIG_HELPER]", `${key}.yaml was changed; reloaded`)
        return reloaded
    }
    return load<T>(key, yamlPath)
}

/**
 * Reads the file's current contents without touching the cache (neither reads nor writes it). Even for keys not reread until restart,
 * such as db and redis, it returns what is written (values shown on the settings screen, before/after values compared for the audit log).
 * false if missing, empty or unreadable.
 */
export const Peek = <T = AnyObject>(key: string): T | false => {
    const yamlPath = yamlPathOf(key)
    const raw = existsSync(yamlPath) ? readYaml<T>(yamlPath) : false
    // Ciphertext is returned decrypted, so the audit comparison does not report secrets as changed every time.
    // Unreadable ones are missing; the log is written by Get's read.
    return raw === false ? raw : decryptSecrets(key, raw, { warn: false })
}

export interface PutOptions {
    /**
     * Whether to encrypt plain secrets. When omitted, the current db.yaml decides (the new contents when writing db.yaml itself;
     * ConfigSecretEncryption). The first setup may have no db.yaml yet, so it decides from the db input and passes the result.
     */
    encrypt?: boolean
    /** false creates no .bak (used by "encrypt now", so the old plain text is not left in a .bak) */
    backup?: boolean
    /** Keep previous ciphertext only if it uses the current key (used by "encrypt now") */
    reencryptOldKeys?: boolean
    /**
     * fsync the temp file before replacing, and fsync CONFIG_DIR too ("encrypt now" and key rotation),
     * so the rewrite is durable before an old key is deleted.
     */
    durable?: boolean
}

/**
 * SECURITY (secrets): config files that hold secrets (.bak and temp files included) are written with mode 0600, plain text in
 * setups without encryption too. With durable, fsync before closing. The open mode applies only when the file is created, so chmod as well.
 */
const writeConfigFile = (file: string, content: string, secret: boolean, durable: boolean) => {
    const fd = openSync(file, "w", secret ? 0o600 : 0o666)
    try {
        writeSync(fd, content)
        if (durable) { fsyncSync(fd) }
    } finally {
        closeSync(fd)
    }
    if (secret) { chmodSync(file, 0o600) }
}

export const Put = (key: string, data: AnyObject, overwrite:boolean = true, options: PutOptions = {}):boolean => {
    const current = Get(key)
    if (current && !overwrite) { return false }
    const encrypt = options.encrypt ?? (HasConfigSecrets(key) && ConfigSecretEncryption(key, data))
    // When encrypting, the key lock is held from reading the previous contents to the replace, so it never interleaves with
    // key rotation or old-key cleanup
    if (!(encrypt && HasConfigSecrets(key))) { return write(key, data, encrypt, options) }
    try {
        return WithConfigKeyLock(() => write(key, data, encrypt, options))
    } catch (e) {
        if (!(e instanceof ConfigSecretError)) { throw e }
        console.error("[CONFIG]", `${key}.yaml was not written:`, e.message)
        return false
    }
}

const write = (key: string, data: AnyObject, encrypt: boolean, options: PutOptions): boolean => {
    const yamlPath = yamlPathOf(key)
    const previous = existsSync(yamlPath) ? readYaml<AnyObject>(yamlPath) : false
    const secret = HasConfigSecrets(key)
    const durable = options.durable === true
    let toWrite: AnyObject
    try {
        toWrite = ApplyConfigSecrets(key, data, previous, { encrypt, reencryptOldKeys: options.reencryptOldKeys })
    } catch (e) {
        // No key can be created (no key with KZ_CONFIG_KEY_AUTOGEN=off) or the key is malformed. Never fall back to plain text
        // (the message holds no values)
        console.error("[CONFIG]", `${key}.yaml was not written: the secrets cannot be encrypted.`, e instanceof ConfigSecretError ? e.message : e)
        return false
    }
    const context = yaml.dump(toWrite, { schema: yaml.JSON_SCHEMA })
    const tmpPath = `${yamlPath}.${process.pid}.tmp`
    let writtenStamp: FileStamp | null = null
    try {
        // Keep one .bak of the file before the change, so a configuration mistake that locks people out can be undone by hand.
        // When encrypting and the previous file had plain secrets, the .bak gets them encrypted (no plain text left in the .bak).
        if (options.backup !== false && existsSync(yamlPath)) {
            if (encrypt && previous && HasPlainConfigSecrets(key, previous)) {
                writeConfigFile(`${yamlPath}.bak`, yaml.dump(ApplyConfigSecrets(key, previous, previous, { encrypt: true }), { schema: yaml.JSON_SCHEMA }), secret, durable)
            } else {
                copyFileSync(yamlPath, `${yamlPath}.bak`)
                if (secret) { chmodSync(`${yamlPath}.bak`, 0o600) }
            }
        }
        // Write to a temp file, then replace by rename (a crash while writing does not corrupt the YAML)
        writeConfigFile(tmpPath, context, secret, durable)
        // The stamp is taken from the temp file before the rename (rename keeps mtime, size and ino). Taking it afterwards could
        // attach the stamp of a file another process put there in between to our own contents.
        writtenStamp = stampOf(tmpPath)
        renameSync(tmpPath, yamlPath)
        if (durable) { FsyncDir(path.dirname(yamlPath)) }
    } catch (e) {
        console.error("[CONFIG_HELPER]", "Write config error", e)
        try { rmSync(tmpPath, { force: true }) } catch { /* A leftover is overwritten by the next write */ }
        return false
    }
    // The cache is replaced with what was written, so later Gets in this process do not return old values.
    // It holds the parsed-back form rather than data, to match what Get would read (undefined values dropped),
    // and it holds plain values, not ciphertext (what was written is decrypted).
    const written = yaml.load(context, { schema: yaml.JSON_SCHEMA })
    if (_.isNil(written)) { delete privateConfigs[key] }
    else { privateConfigs[key] = decryptSecrets(key, written as AnyObject, { warn: false }) }
    // Keep the stamp of our own write, so the next check does not reread it as a change
    if (writtenStamp) { stamps[key] = { stamp: writtenStamp, checkedAt: Date.now() } }
    return true
}
export const Set = (key:string, data:AnyObject) => Put(key, data, true)

export const Merge = <T = AnyObject>(key: string, data: AnyObject): T | false => {
    const current = Get(key)
    Put(key, deepmerge(current || {}, data))
    return Get(key)
}
export const Update = Merge

export const Delete = (key: string, force: boolean = true): boolean => {
    const yamlPath = yamlPathOf(key)
    if (!existsSync(yamlPath)) { return false }
    try {
        rmSync(yamlPath, { force })
        delete privateConfigs[key]
        delete stamps[key]

        return true
    } catch(e) {
        console.debug("[CONFIG_HELPER]", "Remove file error", e)
        return false
    }
}

export const Reload = <T = AnyObject>(key: string): T | false =>
    Get(key, true)

export const Exists = (key: string): boolean => {
    const yamlPath = yamlPathOf(key)
    if (!existsSync(yamlPath)) { return false }
    try {
        const context = readFileSync(yamlPath, "utf-8")
        const data = yaml.load(context, { schema: yaml.JSON_SCHEMA })
        // A comments-only or empty document means "not configured" (same rule as Get)
        return !_.isNil(data)
    } catch (e) {
        if (e instanceof yaml.YAMLException && /empty/i.test((e as Error).message)) { return false }
        console.error('[CONFIG_HELPER]', 'check error', e)
        return false
    }
}

/**
 * Key check at startup. When the setup encrypts (encryption; db.yaml decides when omitted) and there is no key with
 * KZ_CONFIG_KEY_AUTOGEN=off, or the keyring is unreadable (malformed KZ_CONFIG_KEY, key file permissions), returns the reason
 * (the caller stops startup). null if fine. Never creates a key.
 */
export const ConfigKeyStartupProblem = (encryption: boolean = ConfigSecretEncryption()): string | null => {
    if (!encryption) { return null }
    try {
        const info = ConfigKeyringInfo()
        // A key outside a volume (in the container's writable layer) only gets a warning: recreating the container would lose it
        if (info.currentKeyId && info.onContainerLayer) { console.warn("[CONFIG]", ConfigKeyContainerLayerWarning(info.file!)) }
        if (info.currentKeyId || process.env.KZ_CONFIG_KEY_AUTOGEN !== "off") { return null }
        return `config secrets are encrypted, but there is no config key and KZ_CONFIG_KEY_AUTOGEN=off does not create one. Set KZ_CONFIG_KEY (32-byte base64, e.g. openssl rand -base64 32) or put the key in ${info.file}.`
    } catch (e) {
        return `config secrets are encrypted, but the config key cannot be read: ${e instanceof ConfigSecretError ? e.message : (e as NodeJS.ErrnoException)?.code}`
    }
}

/** State of config secrets (GET /system/config_secrets). Never contains values */
export interface ConfigSecretsState {
    /** Whether the setup writes secrets encrypted */
    encryption: boolean
    /** Locations of plain text, old-key ciphertext and unreadable ciphertext. Plain text is not listed when the setup does not encrypt */
    findings: Omit<ConfigSecretFinding, "message">[]
}

/** State of the secrets in the files of keys. Without ciphertext the key is not touched */
export const ConfigSecretsStatus = (keys: readonly string[]): ConfigSecretsState => {
    const encryption = ConfigSecretEncryption()
    const findings = keys.flatMap(key => {
        const yamlPath = yamlPathOf(key)
        const raw = existsSync(yamlPath) ? readYaml<AnyObject>(yamlPath) : false
        return raw === false || !HasConfigSecrets(key) ? [] : DecryptConfigSecrets(key, raw).findings
    })
    return {
        encryption,
        findings: findings.filter(f => encryption || f.state !== "plain").map(({ message: _m, ...f }) => f),
    }
}

export interface EncryptConfigFileResult {
    key: string
    /** rewritten: rewritten. unchanged: nothing to rewrite. not_writable: could not write (a read-only mount and the like) */
    status: "rewritten" | "unchanged" | "not_writable"
    /** Whether a .bak holding plain text was deleted */
    removedBackup?: boolean
    /** Whether a .bak holding old-key ciphertext was rewritten with the current key */
    rewrittenBackup?: boolean
}

/**
 * "Encrypt now": rewrites the file with its plain secrets and old-key ciphertext encrypted with the current key.
 * Unreadable ciphertext is left as is. No .bak is created, and an existing .bak with plain secrets is deleted. A .bak with old-key
 * ciphertext is rewritten with the current key, so it stays usable for a manual restore while old keys can be cleaned up.
 * It encrypts even when the setup does not (the caller decides).
 */
export const EncryptConfigFile = (key: string): EncryptConfigFileResult => WithConfigKeyLock(() => encryptConfigFile(key))

const encryptConfigFile = (key: string): EncryptConfigFileResult => {
    const yamlPath = yamlPathOf(key)
    const raw = existsSync(yamlPath) ? readYaml<AnyObject>(yamlPath) : false
    let status: EncryptConfigFileResult["status"] = "unchanged"
    if (raw !== false && HasConfigSecrets(key)) {
        const { value, changed } = ReencryptConfigSecrets(key, raw)
        if (changed) { status = Put(key, value, true, { encrypt: true, backup: false, reencryptOldKeys: true, durable: true }) ? "rewritten" : "not_writable" }
    }
    const bakPath = `${yamlPath}.bak`
    const bak = existsSync(bakPath) ? readYaml<AnyObject>(bakPath) : false
    if (status !== "not_writable" && bak !== false && HasPlainConfigSecrets(key, bak)) {
        try {
            rmSync(bakPath)
            return { key, status, removedBackup: true }
        } catch (e) {
            console.error("[CONFIG]", `cannot remove ${key}.yaml.bak that has plain-text secrets`, (e as Error)?.message)
            return { key, status: "not_writable" }
        }
    }
    if (status !== "not_writable" && bak !== false && HasOldKeyConfigSecrets(key, bak)) {
        const tmpPath = `${bakPath}.${process.pid}.tmp`
        try {
            writeConfigFile(tmpPath, yaml.dump(ReencryptConfigSecrets(key, bak).value, { schema: yaml.JSON_SCHEMA }), true, true)
            renameSync(tmpPath, bakPath)
            FsyncDir(path.dirname(bakPath))
            return { key, status, rewrittenBackup: true }
        } catch (e) {
            try { rmSync(tmpPath, { force: true }) } catch { /* A leftover is overwritten by the next rewrite */ }
            if (e instanceof ConfigSecretError) { throw e }
            console.error("[CONFIG]", `cannot rewrite ${key}.yaml.bak with the current config key`, (e as Error)?.message)
            return { key, status: "not_writable" }
        }
    }
    return { key, status }
}

/** Key ids used by ciphertext in the files of keys and their .bak (to decide whether old keys can go; unreadable ciphertext's key ids too) */
const usedConfigKeyIds = (keys: readonly string[]): string[] =>
    _.uniq(keys.flatMap(key => {
        const yamlPath = yamlPathOf(key)
        return [yamlPath, `${yamlPath}.bak`].flatMap(p => {
            const raw = existsSync(p) ? readYaml<AnyObject>(p) : false
            return raw === false ? [] : ConfigSecretKeyIdsIn(key, raw)
        })
    }))

/**
 * Deletes old key files that are no longer used. keys is every config file that may be encrypted with these keys, including
 * files that are not rewritten (tile-server's servers.yaml), so a key used by hand-written ciphertext is kept.
 * null when keys come from environment variables (a person removes KZ_CONFIG_KEY_PREVIOUS). If a file or .bak cannot be read
 * (YAML error), nothing is deleted, because whether a key is in use cannot be known.
 */
export const CleanUpOldConfigKeys = (keys: readonly string[]): { removed: string[], kept: string[] } | null => WithConfigKeyLock(() => {
    const info = ConfigKeyringInfo()
    if (info.source === "env") { return null }
    const unreadable = keys.some(key => {
        const yamlPath = yamlPathOf(key)
        return [yamlPath, `${yamlPath}.bak`].some(p => existsSync(p) && readYaml<AnyObject>(p) === false)
    })
    if (unreadable) {
        console.warn("[CONFIG]", "old config keys were not removed: a config file cannot be read, so it is unknown which keys are still used")
        return { removed: [], kept: info.keyIds.filter(id => id !== info.currentKeyId) }
    }
    return RemoveUnusedOldConfigKeys(usedConfigKeyIds(keys))
})

export interface RekeyConfigSecretsResult {
    oldKeyId: string
    newKeyId: string
    /** Results of rewriting the files of rewriteKeys with the new key (EncryptConfigFile) */
    files: EncryptConfigFileResult[]
    /** Old keys deleted, and old keys kept because still in use (files that could not be written, unreadable ciphertext) */
    removedKeyIds: string[]
    keptKeyIds: string[]
    /** Why the rewrite or cleanup after the key rotation stopped (no values). Absent when it did not stop */
    stopped?: string
}

/**
 * Key rotation (with key files): (1) create a new key, (2) move the current key to the old keys (RotateConfigKeyFile),
 * (3) rewrite the secrets in the files of rewriteKeys with the new key, (4) delete old key files no longer used
 * (judged by usedKeys, which includes rewriteKeys).
 * A crash during (3) keeps everything readable, since the old key stays in the keyring. To resume, use "encrypt now"
 * (EncryptConfigFile and CleanUpOldConfigKeys). Everything runs synchronously, so it never interleaves with saves in this process;
 * other processes look at the key files and reread them before encrypting.
 */
export const RekeyConfigSecrets = (rewriteKeys: readonly string[], usedKeys: readonly string[] = rewriteKeys): RekeyConfigSecretsResult => WithConfigKeyLock(() => {
    // If (1) or (2) fails, nothing has changed (the exception propagates)
    const { oldKeyId, newKeyId } = RotateConfigKeyFile()
    const files: EncryptConfigFileResult[] = []
    try {
        for (const key of rewriteKeys) { files.push(EncryptConfigFile(key)) }
        const cleaned = CleanUpOldConfigKeys(_.uniq([...rewriteKeys, ...usedKeys]))
        return { oldKeyId, newKeyId, files, removedKeyIds: cleaned?.removed ?? [], keptKeyIds: cleaned?.kept ?? [] }
    } catch (e) {
        // Stopped in (3) or (4): the key is already rotated, and the old key remains, so everything is readable.
        // The caller records it and tells the user to continue with "encrypt now".
        const stopped = e instanceof ConfigSecretError ? e.message : `${(e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message}`
        console.error("[CONFIG]", `rotated the config key to ${newKeyId}, but rewriting the config stopped: ${stopped}. Run "encrypt" again to finish.`)
        return { oldKeyId, newKeyId, files, removedKeyIds: [], keptKeyIds: [], stopped }
    }
})

export interface EnableConfigSecretEncryptionResult {
    /** written: wrote encrypt_secrets: true to db.yaml. already: already encrypting (strict mode, or on). not_writable: could not write db.yaml */
    status: "written" | "already" | "not_writable"
    /** Results of rewriting the files of keys with the current key (EncryptConfigFile; db first) */
    files: EncryptConfigFileResult[]
}

/**
 * "Turn on encryption" in simple mode: writes encrypt_secrets: true to db.yaml and rewrites the plain secrets in the files of keys,
 * encrypted with the current key. If no key can be created (KZ_CONFIG_KEY_AUTOGEN=off) or the keyring is unreadable, writes nothing
 * and throws ConfigSecretError (writing only the switch would make the next startup stop at ConfigKeyStartupProblem).
 * null without db.yaml (before setup).
 * The switch is added to db.yaml's file contents (keeping unreadable ciphertext, which Peek would drop as missing).
 * There is deliberately no way to turn it off again.
 */
export const EnableConfigSecretEncryption = (keys: readonly string[]): EnableConfigSecretEncryptionResult | null => {
    const yamlPath = yamlPathOf("db")
    const raw = existsSync(yamlPath) ? readYaml<AnyObject>(yamlPath) : false
    if (raw === false) { return null }
    const info = ConfigKeyringInfo()
    if (!info.currentKeyId && process.env.KZ_CONFIG_KEY_AUTOGEN === "off") {
        throw new ConfigSecretError("key_missing", `no config key. Set KZ_CONFIG_KEY (32-byte base64, e.g. openssl rand -base64 32) or put the key in ${info.file}. KZ_CONFIG_KEY_AUTOGEN=off disables creating it.`)
    }
    let status: EnableConfigSecretEncryptionResult["status"] = "already"
    if (!ConfigSecretEncryptionOf(raw)) {
        status = Put("db", { ...raw, encrypt_secrets: true }, true, { encrypt: true }) ? "written" : "not_writable"
    }
    if (status === "not_writable") { return { status, files: [] } }
    const files = ["db", ...keys.filter(k => k !== "db")].map(EncryptConfigFile)
    // The Put that writes the switch also encrypts db.yaml's plain secrets, so the rewrite that follows finds nothing left.
    // The result is reported as rewritten.
    if (status === "written" && HasPlainConfigSecrets("db", raw) && files[0].status === "unchanged") { files[0] = { ...files[0], status: "rewritten" } }
    return { status, files }
}
