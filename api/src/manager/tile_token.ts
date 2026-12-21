import clc from "cli-color"
import _ from "ansuko"
import { GetSqlMode } from "kazamap-shared/helpers/db"
import {
    CheckTileTokenBucketSeconds, ParseTileSignKey, SignTileToken, TILE_TOKEN_BUCKET_SECONDS_DEFAULT, TileKeyState, TileKeyStateOf, TileSignKey, TileTokenExpiryOf,
} from "kazamap-shared/helpers/tile_token"

// SECURITY (tile tokens): the key that signs tile tokens for private layers in strict mode. Signing and verification live in
// shared/helpers/tile_token.ts. The key is TILE_SIGN_KEY in env (a private key only api holds; made with kazamap tile-token keygen).
// Read once, on first use (restart after changing it).
// Tokens are issued by service/tile_tokens.ts, which decides who gets them. This file only loads, reports at startup and signs.

let signKey: TileKeyState<TileSignKey> | undefined
let bucket: TileKeyState<number> | undefined

/** Signing key (off: not set, invalid: unreadable) */
export const TileSignKeyState = (): TileKeyState<TileSignKey> => signKey ??= TileKeyStateOf(process.env.TILE_SIGN_KEY, ParseTileSignKey)

/** Bucket length that aligns token exp (seconds; TILE_TOKEN_BUCKET_SECONDS in env, default 600). invalid: out of range or not an integer */
export const TileTokenBucketState = (): TileKeyState<number> => {
    bucket ??= TileKeyStateOf(process.env.TILE_TOKEN_BUCKET_SECONDS, s => CheckTileTokenBucketSeconds(Number(s.trim())))
    return bucket.state === "off" ? { state: "on", value: TILE_TOKEN_BUCKET_SECONDS_DEFAULT } : bucket
}

/** Startup report (unreadable key or wrong bucket = [CONFIG] in red; when set, one line with kid. The key itself is never logged) */
export const WarnTileSignKey = (): void => {
    const key = TileSignKeyState()
    const b = TileTokenBucketState()
    if (key.state === "invalid") { console.error("[CONFIG]", clc.red(`TILE_SIGN_KEY is invalid: ${key.error}. Tile tokens for private layers cannot be signed.`)) }
    if (b.state === "invalid") { console.error("[CONFIG]", clc.red(`TILE_TOKEN_BUCKET_SECONDS is invalid: ${b.error}.`)) }
    if (key.state === "on" && b.state === "on") { console.info("[TILE_TOKEN]", `signing key kid=${key.value.kid}, bucket=${b.value}s`) }
}

/**
 * Whether tokens are issued: in strict mode with TILE_SIGN_KEY set (also when unreadable, so the failure is reported as 503).
 * Not in simple mode or without a key (tile-server's gate is also strict mode only; an api without a key behaves as without tokens).
 */
export const TileTokenEnabled = (): boolean => GetSqlMode() === "strict" && TileSignKeyState().state !== "off"

/**
 * SECURITY (tenant isolation): the tenant put in tokens (`/v1/<tenant>` in the path of TILE_SERVER_INTERNAL_URL; null = default if none).
 * Assumes the tile URL the screen fetches (tile_server_endpoint in app.yaml) points at the same tenant (otherwise tile-server returns
 * 403 wrong_tenant).
 */
export const TileTokenTenant = (): string | null => {
    const raw = _.trim(process.env.TILE_SERVER_INTERNAL_URL)
    if (!raw) { return null }
    try {
        const m = /^\/v1\/([^/]+)/.exec(new URL(raw).pathname)
        return m ? decodeURIComponent(m[1]) : null
    } catch {
        return null
    }
}

export type SignedTileTokens = { tokens: Record<string, string>, exp: number } | { error: "invalid_config" }

/**
 * Signs tokens for subjects (layer_id) that passed the check. invalid_config if the key or bucket is unreadable (the caller returns 503).
 * Within one bucket, everyone gets the same string for the same layer (Ed25519 is deterministic, so CDN caches are shared).
 * When changing: sign only subjects the caller has already authorized.
 */
export const SignTileTokens = (subjects: string[], now = Math.floor(Date.now() / 1000)): SignedTileTokens => {
    const key = TileSignKeyState()
    const b = TileTokenBucketState()
    if (key.state !== "on" || b.state !== "on") { return { error: "invalid_config" } }
    const tenant = TileTokenTenant()
    const tokens: Record<string, string> = {}
    for (const layerId of subjects) {
        tokens[layerId] = SignTileToken({ layerId, tenant, key: key.value, bucketSeconds: b.value, now })
    }
    return { tokens, exp: TileTokenExpiryOf(now, b.value) }
}
