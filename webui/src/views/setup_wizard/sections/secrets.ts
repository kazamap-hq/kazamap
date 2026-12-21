import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { ExpandSecretPath, SECRET_RULES, type SecretSection } from "kazamap-shared/setup/secrets"

// Builds the secrets of the section definitions from the API's table of secrets (SECRET_RULES in shared/setup/secrets.ts),
// so the two cannot drift apart. In a path, * stands for either an array index or an object key

/** Paths of the table rows (with *). Secrets only in the section definition (e.g. a new password entered in setup) are added in extra */
export const SecretPatternsOf = (section: SecretSection, extra: string[] = []) => [...SECRET_RULES[section].map(r => r.path), ...extra]

const segmentsOf = (path: string) => path.split(".")

/**
 * Whether a path touches a secret: the secret path (with *) itself, what is under it, or what is above it (like notify.webhooks, where an array is handled as one value and contains a secret).
 * Used to mask values on the review and completion screens
 */
export const IsSecretPath = (patterns: readonly string[], path: string) => {
    const segs = segmentsOf(path)
    return patterns.some(pattern => {
        const ps = segmentsOf(pattern)
        const n = Math.min(segs.length, ps.length)
        return ps.slice(0, n).every((p, i) => p === "*" || p === segs[i])
    })
}

/** Concrete secret paths inside a value (* expanded to the value's keys and indexes; includes those without a value) */
export const SecretPathsIn = (patterns: readonly string[], value: AnyObject | undefined) =>
    _.uniq(patterns.flatMap(pattern => pattern.includes("*") ? ExpandSecretPath(value, pattern) : [pattern]))
