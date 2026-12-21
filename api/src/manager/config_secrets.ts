import _ from "ansuko"
import { CleanUpOldConfigKeys, ConfigSecretEncryption, ConfigSecretsStatus, EnableConfigSecretEncryption, EncryptConfigFile, type EncryptConfigFileResult, RekeyConfigSecrets } from "kazamap-shared/helpers/config"
import { ConfigKeyringInfo, ConfigSecretError } from "kazamap-shared/helpers/config_secret"
import { GetConfigSecretsResult, PostConfigSecretsEnableResult, PostConfigSecretsEncryptResult, PostConfigSecretsRekeyResult } from "kazamap-shared/types/system"
import { EnableTileServerSecretEncryption } from "@src/manager/setup/tile_server"

// Status of config secrets, and "encrypt", "rotate key" and "turn on encryption" for the api's config files.
// SECURITY (secrets): never return values (plaintext, ciphertext, keys). Only files, paths, states and key ids are returned.
// The tile server's config (another volume, another key) is not looked at here; the tile server has its own CLI for it.
// Only "turn on encryption" is passed on to the tile server, which rewrites its files with its own key.
// Rotation covers only the api's key file (the tile server uses kazamap-tile config rekey). Other api processes check the key file and
// re-read it before encrypting, but an api that does not share the key through a volume is not rotated (the screen and the guide tell
// the operator to restart it).

/** Maps a key error to the reason returned to the screen (key_busy: another process holds the key lock) */
const keyReasonOf = (e: unknown): "config_key_missing" | "config_key_invalid" | "config_key_busy" =>
    !(e instanceof ConfigSecretError) ? "config_key_invalid"
        : e.reason === "key_missing" ? "config_key_missing"
        : e.reason === "key_busy" ? "config_key_busy"
        : "config_key_invalid"

/** Config files the api writes that hold secrets */
const API_SECRET_CONFIG_KEYS = ["db", "redis", "auth", "app"] as const

/**
 * Body of GET /system/config_secrets. The keyring is read even when encryption is off, so the screen can tell whether a key made
 * earlier exists before turning it on (no key is created; warnings about the key file's permissions still appear).
 * The key file's location is not returned: it is a path inside the container and of no use to the person on the screen.
 */
export const ConfigSecretsResult = (): GetConfigSecretsResult => {
    const { encryption, findings } = ConfigSecretsStatus(API_SECRET_CONFIG_KEYS)
    let keyring: GetConfigSecretsResult["keyring"] = null
    try {
        const info = ConfigKeyringInfo()
        keyring = { source: info.source, current_key_id: info.currentKeyId ?? null, key_ids: info.keyIds, on_container_layer: info.onContainerLayer }
    } catch (e) {
        // The key is malformed or unreadable (message holds no values). Returned as if there were no keyring
        console.warn("[CONFIG]", "cannot read the config keyring", e instanceof ConfigSecretError ? e.message : (e as NodeJS.ErrnoException)?.code)
    }
    return {
        encryption,
        keyring,
        locations: findings.map(f => _.omitBy({ file: `${f.key}.yaml`, path: f.path, state: f.state, key_id: f.keyId, reason: f.reason }, _.isUndefined) as GetConfigSecretsResult["locations"][number]),
    }
}

export type EncryptConfigSecretsOutcome =
    | { ok: true, result: PostConfigSecretsEncryptResult }
    | { ok: false, reason: "config_secret_encryption_off" | "config_key_missing" | "config_key_invalid" | "config_key_busy" }

/**
 * "Encrypt": rewrites plaintext secrets and ciphertext under old keys in the api's config files with the current key (creating the key
 * if there is none). Does nothing when encryption is off ("turn on encryption" in simple mode writes the switch and then does the same
 * rewrite). With a key file, old key files no longer used are removed afterwards; this is also how a rotation that stopped halfway is
 * finished. Recorded in the log as [CONFIG_AUDIT] (no values).
 */
export const EncryptConfigSecrets = (userUid: string | null): EncryptConfigSecretsOutcome => {
    if (!ConfigSecretEncryption()) { return { ok: false, reason: "config_secret_encryption_off" } }
    const files: PostConfigSecretsEncryptResult["files"] = []
    let cleaned: ReturnType<typeof CleanUpOldConfigKeys> = null
    try {
        for (const key of API_SECRET_CONFIG_KEYS) { files.push(fileResultOf(EncryptConfigFile(key))) }
        cleaned = CleanUpOldConfigKeys(API_SECRET_CONFIG_KEYS)
    } catch (e) {
        // No key and cannot create one, or the keyring is unreadable (ConfigSecretError). Failing to remove old key files (fs errors) also stops. message holds no values
        console.error("[CONFIG]", "encrypting config secrets stopped", e instanceof ConfigSecretError ? e.message : (e as NodeJS.ErrnoException)?.code ?? e)
        logAudit("config_secrets_encrypt", userUid, { files })
        return { ok: false, reason: keyReasonOf(e) }
    }
    const keys = cleaned ? { removed_key_ids: cleaned.removed, kept_key_ids: cleaned.kept } : {}
    logAudit("config_secrets_encrypt", userUid, { files, ...keys })
    return { ok: true, result: { ...ConfigSecretsResult(), files, ...keys } }
}

const fileResultOf = (r: EncryptConfigFileResult): PostConfigSecretsEncryptResult["files"][number] =>
    _.omitBy({ file: `${r.key}.yaml`, status: r.status, removed_backup: r.removedBackup, rewritten_backup: r.rewrittenBackup }, _.isUndefined) as PostConfigSecretsEncryptResult["files"][number]

/** Logged only when something was rewritten or removed ("encrypt" that changes nothing is not logged; rotations always are) */
const logAudit = (kind: string, userUid: string | null, fields: { files: PostConfigSecretsEncryptResult["files"], removed_key_ids?: string[], [k: string]: unknown }) => {
    if (kind === "config_secrets_encrypt" && !fields.files.some(f => f.status !== "unchanged" || f.removed_backup || f.rewritten_backup) && !fields.removed_key_ids?.length) { return }
    console.info("[CONFIG_AUDIT]", _.jsonStringify({ kind, user_uid: userUid, ...fields }))
}

export type RekeyConfigSecretsOutcome =
    | { ok: true, result: PostConfigSecretsRekeyResult }
    | { ok: false, reason: "config_secret_encryption_off" | "config_key_from_env" | "config_key_missing" | "config_key_invalid" | "config_key_busy" | "config_key_not_writable" }

/**
 * "Rotate key" (with a key file): creates a new key, moves the current key to the previous keys, rewrites the api's config files with
 * the new key, and removes old key files no longer used (RekeyConfigSecrets). Does nothing when encryption is off, when the key comes
 * from an environment variable (KZ_CONFIG_KEY), or when there is no key yet.
 * If rewriting fails after the rotation (a file that cannot be written), the old key is kept, so files stay readable ("encrypt" finishes
 * the job). If rewriting or cleanup stops with an exception, the key has already been rotated, so the result is returned with stopped
 * and is audited too. Recorded in the log as [CONFIG_AUDIT] (key ids only).
 */
export const RotateConfigKey = (userUid: string | null): RekeyConfigSecretsOutcome => {
    if (!ConfigSecretEncryption()) { return { ok: false, reason: "config_secret_encryption_off" } }
    let rekeyed: ReturnType<typeof RekeyConfigSecrets>
    try {
        rekeyed = RekeyConfigSecrets(API_SECRET_CONFIG_KEYS)
    } catch (e) {
        // Only reached when stopping before or during the rotation itself (steps 1-2; stopping in steps 3-4 returns stopped). The key has not been rotated
        if (e instanceof ConfigSecretError) {
            console.error("[CONFIG]", "rotating the config key stopped", e.message)
            return { ok: false, reason: e.reason === "key_from_env" ? "config_key_from_env" : keyReasonOf(e) }
        }
        // The key directory cannot be written (read-only mount, permissions) and the like
        console.error("[CONFIG]", "rotating the config key stopped", (e as NodeJS.ErrnoException)?.code ?? e)
        return { ok: false, reason: "config_key_not_writable" }
    }
    const files = rekeyed.files.map(fileResultOf)
    const fields = { old_key_id: rekeyed.oldKeyId, new_key_id: rekeyed.newKeyId, files, removed_key_ids: rekeyed.removedKeyIds, kept_key_ids: rekeyed.keptKeyIds }
    logAudit("config_secrets_rekey", userUid, rekeyed.stopped ? { ...fields, stopped: rekeyed.stopped } : fields)
    return { ok: true, result: { ...ConfigSecretsResult(), ...fields, ...(rekeyed.stopped ? { stopped: true } : {}) } }
}

export type EnableConfigSecretsOutcome =
    | { ok: true, result: PostConfigSecretsEnableResult }
    | { ok: false, reason: "uninitialized" | "config_not_writable" | "config_key_missing" | "config_key_invalid" | "config_key_busy" }

/**
 * "Turn on encryption" in simple mode: writes encrypt_secrets: true to db.yaml and rewrites the api's config files with the current key
 * (creating the key if there is none). Writes nothing when the key cannot be created (KZ_CONFIG_KEY_AUTOGEN=off) or read. If already on
 * (strict mode included), only rewrites.
 * After the api, the tile server is told as well. If it cannot be reached or fails, the api stays on and the outcome is reported in
 * tile_server of the result (the screen guides the operator). Recorded in the log as [CONFIG_AUDIT] (no values).
 */
export const EnableConfigSecrets = async (userUid: string | null): Promise<EnableConfigSecretsOutcome> => {
    let enabled: ReturnType<typeof EnableConfigSecretEncryption>
    try {
        enabled = EnableConfigSecretEncryption(API_SECRET_CONFIG_KEYS)
    } catch (e) {
        // No key and cannot create one, or the keyring is unreadable (malformed KZ_CONFIG_KEY, key file permissions). message holds no values
        console.error("[CONFIG]", "enabling config secret encryption stopped", e instanceof ConfigSecretError ? e.message : (e as NodeJS.ErrnoException)?.code ?? e)
        return { ok: false, reason: keyReasonOf(e) }
    }
    if (!enabled) { return { ok: false, reason: "uninitialized" } }
    if (enabled.status === "not_writable") { return { ok: false, reason: "config_not_writable" } }
    const files = enabled.files.map(fileResultOf)
    const tile = await EnableTileServerSecretEncryption()
    console.info("[CONFIG_AUDIT]", _.jsonStringify({ kind: "config_secrets_enable", user_uid: userUid, switch: enabled.status, files, tile_server: tile }))
    return { ok: true, result: { ...ConfigSecretsResult(), files, switch: enabled.status, tile_server: tile } }
}
