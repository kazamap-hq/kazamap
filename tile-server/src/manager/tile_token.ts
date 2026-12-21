import clc from "cli-color"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { GetSqlMode } from "kazamap-shared/helpers/db"
import { Eval as RedisEval } from "kazamap-shared/helpers/redis"
import { ParseTileVerifyKeys, TileKeyState, TileKeyStateOf, TileVerifyKeys, VerifyTileToken } from "kazamap-shared/helpers/tile_token"
import type { LayerVisibility } from "kazamap-shared/types"
import { LayerError } from "./layer_sql"
import { TenantMark } from "./tenant_scope"

// SECURITY (tile tokens): keys that verify tile tokens for private layers in strict mode. Verification itself is in shared/helpers/tile_token.ts.
// The keys come from the TILE_VERIFY_KEYS env (public keys only; list several to rotate). The tile server never holds the signing key,
// so a leak cannot mint tokens. A tile server without keys (off) applies no gate (the standalone assumption).
// When changing: never treat invalid as off; invalid must refuse to serve private layers. Read once on first use (restart after changing).

let verifyKeys: TileKeyState<TileVerifyKeys> | undefined

/** The verify keys (off: not set, invalid: could not be read) */
export const TileVerifyKeysState = (): TileKeyState<TileVerifyKeys> => verifyKeys ??= TileKeyStateOf(process.env.TILE_VERIFY_KEYS, ParseTileVerifyKeys)

/** Startup notices: [CONFIG] in red if unreadable, [SECURITY] in yellow if the signing key is set, and one line with the kids if set */
export const WarnTileVerifyKeys = (): void => {
    const keys = TileVerifyKeysState()
    if (keys.state === "invalid") { console.error("[CONFIG]", clc.red(`TILE_VERIFY_KEYS is invalid: ${keys.error}.`)) }
    if (keys.state === "on") { console.info("[TILE_TOKEN]", `verify keys kid=${[...keys.value.keys()].join(",")}`) }
    if (process.env.TILE_SIGN_KEY?.trim()) {
        console.warn("[SECURITY]", clc.yellow("TILE_SIGN_KEY is set for tile-server but is not used here. Keep the signing key only on api; "
            + "a tile-server that holds it could be used to sign tile tokens if it leaks."))
    }
}

// SECURITY (authorization, tile delivery):
// In strict mode (the current tenant's sql_mode: strict) with TILE_VERIFY_KEYS set, the tile server requires a token to serve layers
// and maps whose visibility is not public (MVT and raster under /tiles, /pmtiles, images under /maps). One of these passes:
// - A request that passed with a management key (TILE_SERVER_API_KEY or the tenant's key). The admin is fully open
// - A valid token (?t= or Authorization: Bearer kzt1....). Its l is the layer_id for a layer, map:<public_id> for a map
// - The internal pass (?ti=) the tile server adds to .pbf URLs fetched by the raster render worker (InternalPasser below)
// Missing layers and maps return 404 as before (their existence is not hidden). If the keys are invalid, private ones return 503 invalid_config.

/** Query parameter for the token (`?t=kzt1....`) */
export const TILE_TOKEN_QUERY = "t"
/** Query parameter for the render worker's internal pass (`?ti=<exp>.<mac>`) */
export const TILE_INTERNAL_PASS_QUERY = "ti"

/** Delivery credentials carried by a request (built by TileAccessOf in service/tiles.ts) */
export interface TileAccess {
    /** A management key passed (served without a token) */
    admin: boolean
    /** kzt1.... from `?t=` or Bearer (`?t=` wins if both) */
    token: string | null
    /** The token came from `?t=` (the URL carries the token) */
    tokenInQuery: boolean
    /** `?ti=` (the render worker's internal pass) */
    internal: string | null
}

/**
 * SECURITY (caching): how access was granted. It changes the response's cache headers (ApplyTileGrantHeaders):
 * - open: no gate (public, or the gate is off). Unchanged
 * - query: a `?t=` token. The URL carries the token, so shared caches (CDN) may keep it, but never past the token's expiry
 * - private: a Bearer token, a management key or the internal pass. The URL alone cannot tell them apart, so shared caches must not keep it
 */
export type TileGrant = { via: "open" } | { via: "query", exp: number } | { via: "private" }

const OPEN: TileGrant = { via: "open" }

const nowSeconds = () => Math.floor(Date.now() / 1000)

/** The current tenant's name (null for the default tenant), compared with the token's s */
const tenantName = (): string | null => TenantMark()?.slice(1) ?? null

/** Whether the gate applies to the current tenant: strict mode with keys set. Includes invalid, which fails closed */
export const TileGateOn = (): boolean => GetSqlMode() === "strict" && TileVerifyKeysState().state !== "off"

/**
 * SECURITY (authorization): whether subject (layer_id or map:<public_id>) may be served; throws LayerError if not. visibility can be
 * a function for things that are costly to look up, such as maps (not called when the gate is off).
 * When changing: the token's subject and tenant must both match; never skip the tenant check.
 */
export const AssertTileAccess = async (
    subject: string, visibility: LayerVisibility | (() => Promise<LayerVisibility>), access: TileAccess,
): Promise<TileGrant> => {
    if (!TileGateOn()) { return OPEN }
    if ((typeof visibility === "function" ? await visibility() : visibility) === "public") { return OPEN }
    if (access.admin) { return { via: "private" } }
    const keys = TileVerifyKeysState()
    if (keys.state !== "on") {
        throw new LayerError("invalid_config", 503, "TILE_VERIFY_KEYS is invalid, so private layers are not served")
    }
    if (access.internal && await verifyInternalPass(access.internal, subject)) { return { via: "private" } }
    if (!access.token) { throw new LayerError("tile_token_required", 403, `"${subject}" is private; a tile token is required`) }
    const verdict = VerifyTileToken(access.token, { layerId: subject, tenant: tenantName(), keys: keys.value })
    if (!verdict.ok) {
        throw new LayerError(verdict.reason === "expired" ? "tile_token_expired" : "tile_token_invalid", 403, `tile token for "${subject}" was rejected (${verdict.reason})`)
    }
    return access.tokenInQuery ? { via: "query", exp: verdict.exp } : { via: "private" }
}

/** Adjusts Cache-Control to how access was granted (open is unchanged) */
export const ApplyTileGrantHeaders = (headers: Record<string, string>, grant: TileGrant): Record<string, string> => {
    if (grant.via === "open") { return headers }
    const cc = headers["Cache-Control"] ?? "max-age=0"
    if (grant.via === "private") { return { ...headers, "Cache-Control": cc.startsWith("public") ? cc.replace(/^public/, "private") : `private, ${cc}` } }
    // Never cache past the token's expiry. immutable is dropped too, so the same URL is fetched again after the expiry
    const maxAge = Math.min(Number(/max-age=(\d+)/.exec(cc)?.[1] ?? 0), Math.max(0, grant.exp - nowSeconds()))
    return { ...headers, "Cache-Control": `public, max-age=${maxAge}${cc.includes("must-revalidate") ? ", must-revalidate" : ""}` }
}

// SECURITY (internal pass): the render worker's internal pass, using a shared internal key in Redis. The worker fetches .pbf through
// the style's URLs and cannot add headers. The tile server keeps one random key in Redis (SET NX, shared by replicas and tenants)
// and adds `?ti=<exp>.<HMAC(key, tenant, layer_id, exp)>` to the kazamap .pbf URLs in the style handed to the worker. Any replica
// can verify it with the same key, and no setting is added.
// exp is rounded to one-hour buckets and also goes into the key that reuses the worker's renderer (style_key), so a new bucket reloads the style.
// The key is reread from Redis every 60 seconds, so when Redis is lost and recreated every replica moves to the new key within 60 seconds.
// When changing: keep the tenant and subject inside the MAC, so a pass cannot be reused for another tenant or layer.

const INTERNAL_KEY_REDIS_KEY = "tile-internal-pass-key"
const INTERNAL_PASS_BUCKET_SECONDS = 3600
const INTERNAL_PASS_MAX_AHEAD_SECONDS = INTERNAL_PASS_BUCKET_SECONDS * 2 + 300
const INTERNAL_KEY_REFRESH_MS = 60_000
/** Minimum interval for rereading the key after a failed check, so bogus passes from outside cannot hammer Redis */
const INTERNAL_KEY_FORCE_REFRESH_MS = 5_000

let internalKey: { value: Buffer, readAt: number } | null = null
let internalKeyForcedAt = 0

const INTERNAL_KEY_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1], 'NX')
return redis.call('GET', KEYS[1])`

const loadInternalKey = async (force = false): Promise<Buffer> => {
    if (internalKey && !force && Date.now() - internalKey.readAt < INTERNAL_KEY_REFRESH_MS) { return internalKey.value }
    const v = await RedisEval(INTERNAL_KEY_SCRIPT, [INTERNAL_KEY_REDIS_KEY], [randomBytes(32).toString("hex")])
    if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v)) { throw new Error("the internal pass key in Redis is not 32 bytes of hex") }
    internalKey = { value: Buffer.from(v, "hex"), readAt: Date.now() }
    return internalKey.value
}

const internalMac = (key: Buffer, subject: string, exp: number): string =>
    createHmac("sha256", key).update(`kzi1|${TenantMark() ?? ""}|${subject}|${exp}`).digest("base64url")

/** Builds passes for the render worker (exp goes into style_key). null when the gate is off (URLs are left unchanged) */
export interface InternalPasser {
    exp: number
    passOf: (layerId: string) => string
}

export const InternalPasser = async (): Promise<InternalPasser | null> => {
    if (!TileGateOn()) { return null }
    const key = await loadInternalKey()
    const exp = Math.floor(nowSeconds() / INTERNAL_PASS_BUCKET_SECONDS) * INTERNAL_PASS_BUCKET_SECONDS + INTERNAL_PASS_BUCKET_SECONDS * 2
    return { exp, passOf: layerId => `${exp}.${internalMac(key, layerId, exp)}` }
}

const verifyInternalPass = async (pass: string, subject: string): Promise<boolean> => {
    const m = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(pass)
    if (!m) { return false }
    const exp = Number(m[1])
    const now = nowSeconds()
    if (exp < now || exp > now + INTERNAL_PASS_MAX_AHEAD_SECONDS) { return false }
    const given = Buffer.from(m[2], "base64url")
    const matches = (key: Buffer) => timingSafeEqual(given, Buffer.from(internalMac(key, subject, exp), "base64url"))
    try {
        if (matches(await loadInternalKey())) { return true }
        // The key may have just changed (Redis recreated), so reread it once, rate-limited
        if (Date.now() - internalKeyForcedAt < INTERNAL_KEY_FORCE_REFRESH_MS) { return false }
        internalKeyForcedAt = Date.now()
        return matches(await loadInternalKey(true))
    } catch (e) {
        console.warn("[TILE_TOKEN]", "failed to read the internal pass key from Redis", (e as Error)?.message)
        return false
    }
}
