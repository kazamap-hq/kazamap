import { createHash } from "node:crypto"

// Startup warnings for a weak shared secret between the API and tile-server (TILE_SERVER_API_KEY).
// Only logs; startup goes on. Both the API and tile-server call it at startup.

/** Example values from stack/.env.example. Copied as is, they match on both sides and everything works, insecurely */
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
