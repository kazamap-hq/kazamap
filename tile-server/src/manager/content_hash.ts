import canonicalize from "canonicalize"
import { createHash } from "node:crypto"

/**
 * Canonicalizes with RFC 8785 (JSON Canonicalization Scheme), then takes the first 20 hex characters of the sha256.
 * Both the content-hash layer_id assignment (when layer_id is omitted) and the param_hash of tile cache keys share this.
 *
 * `JSON.stringify` depends on key order (a known weakness: the same content with a different key order
 * gives a different hash), so JCS canonicalization is used instead of plain JSON.stringify.
 */
export const ContentHash = (value: unknown): string => {
    const json = canonicalize(value) ?? "null"
    return createHash("sha256").update(json).digest("hex").slice(0, 20)
}
