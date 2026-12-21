import type { AiUserKeyProvider, AiUserKeySecret } from "kazamap-shared/types/ai"

// Storage of the user's own AI provider keys: encrypted in IndexedDB, decrypted only just before a call.
//
// SECURITY (personal key storage):
// - Keys are encrypted with WebCrypto AES-GCM and stored in IndexedDB. The decryption key comes from the server (GET /ai/user_key/secret, the user only).
//   Key values are never sent to the server.
// - The stored name includes the uid (kazamap-ai-key:<uid>:<provider>) because another user may use the same browser on a shared PC. The additional
//   authenticated data (AAD) also contains the name and key_id, so ciphertext copied into another user's or provider's row does not decrypt.
// - The fetched key is a non-extractable CryptoKey held only in this tab's memory (its value cannot be read from JS; this does not protect against XSS).
//   It is kept until the tab is reopened, so after an admin deletes the key this tab can still decrypt until reopened (a password change drops the whole session).
// - On save, the key is fetched again (so a stale key does not encrypt something that cannot be opened next time).
// - Ciphertext whose key_id differs from the current key, or that cannot be decrypted, is deleted and "stale" is returned (the screen guides re-registration).
//   When key_id differs, the key is re-fetched before comparing, so a tab with a merely outdated key (after re-registering in another tab) does not delete valid ciphertext.
// - Callers take the decrypted key from LoadAiUserKey right before the call and drop the reference after use.
// When changing: keep the uid and key_id in the AAD, and never log or persist plaintext keys.

const DB_NAME = "kazamap-ai"
const DB_VERSION = 1
const STORE = "user_keys"

/** One IndexedDB row (the key value is ciphertext only) */
interface StoredKey {
    name: string
    uid: string
    provider: AiUserKeyProvider
    key_id: string
    iv: Uint8Array<ArrayBuffer>
    data: ArrayBuffer
    saved_at: string
}

/** Registration state shown on screen (never contains the key value) */
export interface AiUserKeyEntry {
    provider: AiUserKeyProvider
    saved_at: string
}

/** Fetches the decryption key (GET /ai/user_key/secret) */
export type AiSecretLoader = () => Promise<AiUserKeySecret>

export type AiUserKeyLoad =
    | { status: "ok", apiKey: string }
    | { status: "none" }
    /** The key changed or the data was broken (the ciphertext was deleted) */
    | { status: "stale" }

const nameOf = (uid: string, provider: AiUserKeyProvider) => `kazamap-ai-key:${uid}:${provider}`
const aadOf = (name: string, keyId: string) => new TextEncoder().encode(`${name}\n${keyId}`)

// ------------------------------------------------------------------ Crypto (does not touch IndexedDB; the golden test ai_user_key checks the round trip with node's crypto.subtle)

/** Turns the decryption key (GET /ai/user_key/secret) into a non-extractable CryptoKey */
export const ImportAiSecret = async (secret: AiUserKeySecret): Promise<{ keyId: string, key: CryptoKey }> => {
    const raw = Uint8Array.from(atob(secret.secret), c => c.charCodeAt(0))
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
    raw.fill(0)
    return { keyId: secret.key_id, key }
}

/** Encrypts a key. The AAD contains the storage name (uid, provider) and key_id. */
export const SealAiUserKey = async (key: CryptoKey, keyId: string, uid: string, provider: AiUserKeyProvider, apiKey: string)
    : Promise<Pick<StoredKey, "key_id" | "iv" | "data">> => {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadOf(nameOf(uid, provider), keyId) }, key, new TextEncoder().encode(apiKey))
    return { key_id: keyId, iv, data }
}

/** Decrypts. Returns null if key_id differs or decryption fails (another user's or provider's ciphertext, or broken data). */
export const OpenAiUserKey = async (key: CryptoKey, keyId: string, uid: string, provider: AiUserKeyProvider, sealed: Pick<StoredKey, "key_id" | "iv" | "data">)
    : Promise<string | null> => {
    if (sealed.key_id !== keyId) { return null }
    try {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.iv, additionalData: aadOf(nameOf(uid, provider), keyId) }, key, sealed.data)
        return new TextDecoder().decode(plain)
    } catch {
        return null
    }
}

// ------------------------------------------------------------------ IndexedDB

let dbPromise: Promise<IDBDatabase> | null = null

const openDb = (): Promise<IDBDatabase> => {
    dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
            const store = req.result.createObjectStore(STORE, { keyPath: "name" })
            store.createIndex("uid", "uid")
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    }).catch(e => {
        // Reopen on the next call
        dbPromise = null
        throw e
    })
    return dbPromise
}

const run = async <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await openDb()
    return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode)
        const req = fn(tx.objectStore(STORE))
        tx.oncomplete = () => resolve(req.result)
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
    })
}

const getRow = (name: string) => run<StoredKey | undefined>("readonly", s => s.get(name) as IDBRequest<StoredKey | undefined>)
const putRow = (row: StoredKey) => run("readwrite", s => s.put(row))
const deleteRow = (name: string) => run("readwrite", s => s.delete(name))
const rowsOf = (uid: string) => run<StoredKey[]>("readonly", s => s.index("uid").getAll(uid) as IDBRequest<StoredKey[]>)

// ------------------------------------------------------------------ Key

/** Decryption key per uid (this tab's memory only; the CryptoKey is non-extractable) */
const keyCache = new Map<string, Promise<{ keyId: string, key: CryptoKey }>>()

const keyOf = (uid: string, load: AiSecretLoader, fresh = false) => {
    let p = fresh ? undefined : keyCache.get(uid)
    if (!p) {
        p = load().then(ImportAiSecret)
        keyCache.set(uid, p)
        // Failures are not remembered (fetched again next time)
        p.catch(() => { if (keyCache.get(uid) === p) { keyCache.delete(uid) } })
    }
    return p
}

/** Drops the key from the tab's memory (on sign-out or when the user deletes the key). Omit uid to drop all. */
export const ForgetAiSecretCache = (uid?: string) => {
    if (uid) { keyCache.delete(uid) } else { keyCache.clear() }
}

// ------------------------------------------------------------------ The user's keys

/** Encrypts and stores a key (replaces one for the same provider). */
export const SaveAiUserKey = async (uid: string, provider: AiUserKeyProvider, apiKey: string, load: AiSecretLoader): Promise<void> => {
    const { keyId, key } = await keyOf(uid, load, true)
    const sealed = await SealAiUserKey(key, keyId, uid, provider, apiKey)
    await putRow({ name: nameOf(uid, provider), uid, provider, ...sealed, saved_at: new Date().toISOString() })
}

/** Decrypts right before a call. If the key changed, deletes the ciphertext and returns stale. */
export const LoadAiUserKey = async (uid: string, provider: AiUserKeyProvider, load: AiSecretLoader): Promise<AiUserKeyLoad> => {
    const name = nameOf(uid, provider)
    const row = await getRow(name)
    if (!row) { return { status: "none" } }
    let { keyId, key } = await keyOf(uid, load)
    // A different key_id may only mean this tab's key is outdated (re-registered in another tab), so re-fetch and compare again.
    if (row.key_id !== keyId) { ({ keyId, key } = await keyOf(uid, load, true)) }
    const apiKey = await OpenAiUserKey(key, keyId, uid, provider, row)
    if (apiKey !== null) { return { status: "ok", apiKey } }
    if (row.key_id === keyId) { console.warn("[AiUserKey]", "could not decrypt; dropping the stored key", provider) }
    await deleteRow(name)
    return { status: "stale" }
}

/**
 * Lists registrations (never returns key values). Rows whose key_id differs from the current key are deleted and reported as stale (nothing is decrypted).
 */
export const ListAiUserKeys = async (uid: string, load: AiSecretLoader): Promise<{ entries: AiUserKeyEntry[], stale: AiUserKeyProvider[] }> => {
    const rows = await rowsOf(uid)
    if (!rows.length) { return { entries: [], stale: [] } }
    let { keyId } = await keyOf(uid, load)
    // If any differ, re-fetch the key and compare again (same as LoadAiUserKey).
    if (rows.some(r => r.key_id !== keyId)) { ({ keyId } = await keyOf(uid, load, true)) }
    const stale = rows.filter(r => r.key_id !== keyId)
    await Promise.all(stale.map(r => deleteRow(r.name)))
    return {
        entries: rows.filter(r => r.key_id === keyId).map(r => ({ provider: r.provider, saved_at: r.saved_at })),
        stale: stale.map(r => r.provider),
    }
}

/** Deletes keys on this device (omit provider to delete all of this user's keys). */
export const DeleteAiUserKey = async (uid: string, provider?: AiUserKeyProvider): Promise<void> => {
    const names = provider ? [nameOf(uid, provider)] : (await rowsOf(uid)).map(r => r.name)
    await Promise.all(names.map(deleteRow))
}
