import { createHash, randomBytes } from "node:crypto"
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"

// The shared secret between the API and tile-server (TILE_SERVER_API_KEY): reading it, creating it when nobody set one,
// and startup warnings for a weak one.

/** Path of the key file (TILE_SERVER_API_KEY_FILE). Without it there is no key file and only the env counts */
const keyFilePath = (): string | undefined => (process.env.TILE_SERVER_API_KEY_FILE ?? "").trim() || undefined

/** The key in the file, or undefined when the file is missing or empty. Other read errors (permissions) are logged, not hidden */
const readKeyFile = (file: string): string | undefined => {
    try {
        return readFileSync(file, "utf8").trim() || undefined
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            console.error("[CONFIG]", `cannot read the tile-server key file ${file}: ${(e as Error).message}`)
        }
        return undefined
    }
}

/**
 * SECURITY (authentication): the shared key, or undefined. TILE_SERVER_API_KEY always wins; only when it is empty is the file
 * TILE_SERVER_API_KEY_FILE read. Read on every use instead of at startup: the API may start before tile-server has created the file.
 * When changing: never return "" (an empty key must match nothing), and never log the value.
 */
export const TileServerApiKey = (): string | undefined => {
    const fromEnv = (process.env.TILE_SERVER_API_KEY ?? "").trim()
    if (fromEnv) { return fromEnv }
    const file = keyFilePath()
    return file ? readKeyFile(file) : undefined
}

/**
 * SECURITY (authentication): creates the key file with a random key (256 bits, readable by the owner only) when TILE_SERVER_API_KEY
 * is empty and TILE_SERVER_API_KEY_FILE has no key yet. Only tile-server calls it; the API only reads. Returns the path if it was created.
 * The file is written under a temporary name and then linked, so a reader never sees half a key and, when several tile-servers start
 * at once, all of them use the first one's key. Throws when the file cannot be written.
 */
export const EnsureTileServerApiKeyFile = (): string | undefined => {
    const file = keyFilePath()
    if (!file || TileServerApiKey()) { return undefined }
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`
    try {
        writeFileSync(temp, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" })
        try {
            linkSync(temp, file)
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") { throw e }
            // Another tile-server was first: use its key. An empty file is replaced
            if (readKeyFile(file)) { return undefined }
            renameSync(temp, file)
        }
        return file
    } finally {
        rmSync(temp, { force: true })
    }
}

/** Example values that stack/.env.example had before, so an older .env may still hold them. They match on both sides and everything works, insecurely */
const EXAMPLE_KEYS = ["change-me-to-a-random-secret"]

/** Keys shorter than this are weak (openssl rand -hex 32, the example in .env.example, gives 64 characters) */
const MIN_LENGTH = 32

/**
 * Returns a warning for the log if the key has a problem, otherwise undefined.
 * An empty key makes tile-server answer 401 to every management request (setup and layer creation fail).
 */
export const TileServerApiKeyWarning = (key: string | undefined): string | undefined => {
    const k = (key ?? "").trim()
    if (!k) { return "TILE_SERVER_API_KEY is not set. tile-server rejects all management requests (setup, layers) with 401. Set the same random value for api and tile (e.g. openssl rand -hex 32)." }
    if (EXAMPLE_KEYS.includes(k)) { return "TILE_SERVER_API_KEY is still the example value from .env.example. Anyone who knows it can manage tile-server layers. Replace it with a random value (e.g. openssl rand -hex 32) for both api and tile." }
    if (k.length < MIN_LENGTH) { return `TILE_SERVER_API_KEY is shorter than ${MIN_LENGTH} characters. Use a longer random value (e.g. openssl rand -hex 32) for both api and tile.` }
    return undefined
}

/**
 * SECURITY (authentication): whether the key is set but weak (shorter than MIN_LENGTH, or an example value).
 * Empty is false: management requests already fail with 401, so there is nothing to block.
 * In strict mode, true makes tile-server answer 503 invalid_config to management requests (WeakKeyStrictError).
 * The length cannot be judged from a hash, so use this only for TILE_SERVER_API_KEY in env (the default scheme, which holds the plain key).
 */
export const IsWeakTileServerApiKey = (key: string | undefined): boolean => {
    const k = (key ?? "").trim()
    if (!k) { return false }
    return EXAMPLE_KEYS.includes(k) || k.length < MIN_LENGTH
}

/** SHA-256 of the example values (change-me-...), lower-case hex */
const EXAMPLE_KEY_SHA256 = EXAMPLE_KEYS.map(k => createHash("sha256").update(k).digest("hex"))

/**
 * Whether a tenant's api_key_sha256 (hex) is the hash of an example value (change-me-...). Used by the tenant check in servers.ts.
 * Tenants hold only the hash, so a short key cannot be detected, but a pasted example value can be caught by comparing hashes.
 */
export const IsExampleKeyHash = (hashHex: string): boolean => EXAMPLE_KEY_SHA256.includes(hashHex.trim().toLowerCase())
