// Generation of UIDs and the PG default expression. Shared by the API and web UI, so it must not depend on Node APIs
// (randomness comes from Web Crypto getRandomValues, which node also has at globalThis.crypto).
//
// The format matches gen_uid() in kazamap_meta (migrate/v0.0.0/0-initial.sql):
// 16 base-26 characters as XXXX-XXXX-XXXX-XXXX, alphabet in ASCII order, one byte mapped to one character with % 26 (the modulo bias is negligible)

/** The UID alphabet (must be in ASCII order, to match the DB's string sort) */
export const UID_ALPHABET = "1345679ACDEFGHJKLMNPRTVWXZ"
export const UID_LENGTH = 19

/**
 * Checks the shape of a UID (rejects uids from paths, file names and query strings before use or before querying the DB).
 * 19 characters of uppercase letters, digits and "-"; the alphabet (UID_ALPHABET) is not checked (this replaces /^[0-9A-Z-]{19}$/, which was duplicated in many places.
 * Being stricter could reject values that were accepted before). Safe to share: no g flag, so no lastIndex state
 */
export const UID_RE = new RegExp(`^[0-9A-Z-]{${UID_LENGTH}}$`)
export const IsUid = (s: unknown): s is string => typeof s === "string" && UID_RE.test(s)

const BATCH = 256

/**
 * Generates n UIDs at once (getRandomValues takes at most 65536 bytes per call, so it draws BATCH at a time).
 * Used to assign uids to one chunk of rows in an import
 */
export const GenerateUids = (n: number): string[] => {
    const out: string[] = new Array(n)
    const bytes = new Uint8Array(16 * BATCH)
    for (let base = 0; base < n; base += BATCH) {
        crypto.getRandomValues(bytes)
        const m = Math.min(BATCH, n - base)
        for (let k = 0; k < m; k++) {
            let s = ""
            for (let i = 0; i < 16; i++) {
                if (i > 0 && i % 4 === 0) { s += "-" }
                s += UID_ALPHABET[bytes[k * 16 + i] % UID_ALPHABET.length]
            }
            out[base + k] = s
        }
    }
    return out
}

export const GenerateUid = (): string => GenerateUids(1)[0]

/**
 * Default expression for uid / id on imported tables (in the user's schema).
 * Written without kazamap's functions, so it does not depend on gen_uid() (removing kazamap must never block a DROP).
 * A DEFAULT cannot use subqueries or variables, so it calls gen_random_uuid() (built in since PG13; CSPRNG) once per character
 * and uses the first byte (the first byte of a uuid contains no version or variant bits).
 * It calls it 16 times per row, so it is slow (about 40 seconds for 200,000 rows). Imports do not use it: they generate with GenerateUids and include the uid in COPY.
 * The default only applies when a row is inserted from outside without a uid
 */
export const UID_DEFAULT_SQL = (() => {
    const ch = `substr('${UID_ALPHABET}', get_byte(uuid_send(gen_random_uuid()), 0) % ${UID_ALPHABET.length} + 1, 1)`
    const group = [ch, ch, ch, ch].join(" || ")
    return `(${[group, group, group, group].join(" || '-' || ")})`
})()
