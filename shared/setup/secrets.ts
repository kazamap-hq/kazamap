import { IsEnvRefOnly } from "./env"

// Secrets in the config. Reads (GET /setup/current, the POST /setup response) return a mark instead of the value;
// writes (PUT /setup, the check before saving) put the current YAML value back for secrets that come back as marks
// ("unchanged" is the default). What is masked is defined only in the table below
// (the web UI's settings screen reads it too, so this must not depend on Node APIs).
//
// SECURITY (secrets):
// - A mark is { "$secret": "<original path>" }. It carries the original path so that reordering or deleting array items
//   (notify.webhooks) does not attach a secret to another destination.
// - A mark is restored only when the place it is put and its original path match the same row of the table (so a client_secret
//   mark put in issuer_url or a webhook's headers cannot carry the secret to another destination). Marks elsewhere are errors.
// - When a bound field (the destination: host, issuer_url, base_url, ...) changes, the mark is an error and the secret must be
//   entered again (so swapping only the destination cannot send the current secret to the new one).
// - When a field that protects the secret on the way (keptOn: redis tls, mail secure) is turned off, the mark is an error too. The Redis
//   client sends the password as soon as it connects, so even a failed connection test would send the current one in plain text.
//   SMTP without secure uses STARTTLS only if the server offers it, so the password could go in plain text.
// - A value that is only `${KZ_ENV_...}` (just an environment variable name) is returned unmasked: the name is not a secret, and
//   the screen can show which variable it points to.
// When changing: keep these five rules; a new secret field needs a row with its bound destination fields.

/** Key of the mark */
export const SECRET_MARK_KEY = "$secret"

/** Mark meaning "set, value not returned". $secret is the original path (dot-separated; array items by index) */
export interface SecretMark { $secret: string }

/** Sections holding secrets (keys of values in POST /setup and GET /setup/current) */
export type SecretSection = "db" | "redis" | "auth" | "app" | "mail" | "ai" | "error_report"

export interface SecretRule {
    /** Path in the section (dot-separated; * matches any array index or object key) */
    path: string
    /**
     * Destination paths (from the top of the section; * matches the same position as in path). If any changes from the current value,
     * a mark cannot be saved (the secret must be entered again). Paths are from the section top, not relative to the secret,
     * so ssl.key is bound to host, not ssl.host.
     */
    bound?: readonly string[]
    /**
     * Paths (written like bound) that must stay on if they are on in the current value; turning one off is handled like a changed
     * destination. Turning one on is fine.
     */
    keptOn?: readonly string[]
}

export const SECRET_RULES: Record<SecretSection, readonly SecretRule[]> = {
    db: [
        { path: "password", bound: ["host", "port"] },
        { path: "su_password", bound: ["host", "port"] },
        // Client certificate private key, its passphrase and PKCS#12 (ca and cert are public). The API uses only key (BuildSsl), but hand-written ones are not returned either
        { path: "ssl.key", bound: ["host", "port"] },
        { path: "ssl.passphrase", bound: ["host", "port"] },
        { path: "ssl.pfx", bound: ["host", "port"] },
        // Strict mode: login connections per pg_role. Roles without host or port use the main ones, so both are bound
        ...["password", "ssl.key", "ssl.passphrase", "ssl.pfx"].map(key => (
            { path: `roles.*.${key}`, bound: ["host", "port", "roles.*.host", "roles.*.port"] }
        )),
        // tile-server's render user. The API does not read it, but it goes into tile-server's db.yaml and the tenants' db in servers.yaml
        ...["password", "ssl.key", "ssl.passphrase", "ssl.pfx"].map(key => (
            { path: `render.${key}`, bound: ["host", "port", "render.host", "render.port"] }
        )),
    ],
    redis: [
        { path: "password", bound: ["host", "port"], keptOn: ["tls"] },
    ],
    auth: [
        // Sent to discovery's token_endpoint. firebase's api_key is handed to browsers, so it is not a secret
        { path: "client_secret", bound: ["issuer_url"] },
    ],
    mail: [
        { path: "pass", bound: ["transport", "host", "port"], keptOn: ["secure"] },
    ],
    // AI settings. The screen treats ai as its own section and writes to ai in app.yaml (like mail). Changing provider must not send the key to another company
    ai: [
        { path: "api_key", bound: ["provider", "base_url"] },
    ],
    app: [
        // The screen treats ai as its own section, but app.yaml can also hold ai (when written in app on the YAML tab, like mail.pass)
        { path: "ai.api_key", bound: ["ai.provider", "ai.base_url"] },
        // Notification webhooks. The URL itself is the key (Slack Incoming Webhook)
        { path: "notify.webhooks.*.url" },
        { path: "notify.webhooks.*.token" },
        { path: "notify.webhooks.*.headers", bound: ["notify.webhooks.*.url"] },
        // The screen treats mail as its own section, but app.yaml can also hold mail (when written in app on the YAML tab)
        { path: "mail.pass", bound: ["mail.transport", "mail.host", "mail.port"], keptOn: ["mail.secure"] },
        // Monitoring token. It can read the details of /healthz
        { path: "status.token" },
    ],
    // Error reports. No secrets (the destination is not a secret and is shown on the settings screen)
    error_report: [],
}

type Obj = Record<string, unknown>

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)

export const IsSecretMark = (v: unknown): v is SecretMark =>
    isObject(v) && Object.keys(v).length === 1 && typeof v[SECRET_MARK_KEY] === "string"

const segmentsOf = (path: string) => path.split(".")

const childAt = (v: unknown, seg: string): unknown =>
    Array.isArray(v) ? (/^\d+$/.test(seg) ? v[Number(seg)] : undefined) : isObject(v) && Object.prototype.hasOwnProperty.call(v, seg) ? v[seg] : undefined

const valueAt = (v: unknown, path: string): unknown => segmentsOf(path).reduce(childAt, v)

const setAt = (v: unknown, path: string, value: unknown) => {
    const segs = segmentsOf(path)
    const parent = segs.slice(0, -1).reduce(childAt, v)
    const last = segs[segs.length - 1]
    if (Array.isArray(parent)) { parent[Number(last)] = value }
    else if (isObject(parent)) { parent[last] = value }
}

/** Concrete paths in the value that match a table row's path (with *), including ones without a value. The web UI also uses it to drop secrets from drafts */
export const ExpandSecretPath = (v: unknown, pattern: string): string[] => {
    let paths: { path: string[], value: unknown }[] = [{ path: [], value: v }]
    for (const seg of segmentsOf(pattern)) {
        paths = paths.flatMap(({ path, value }) => {
            if (seg !== "*") { return [{ path: [...path, seg], value: childAt(value, seg) }] }
            const keys = Array.isArray(value) ? value.map((_v, i) => String(i)) : isObject(value) ? Object.keys(value) : []
            return keys.map(k => ({ path: [...path, k], value: childAt(value, k) }))
        })
    }
    return paths.map(p => p.path.join("."))
}

/** Table row a concrete path matches (undefined if none) */
const ruleOf = (section: SecretSection, path: string): SecretRule | undefined => {
    const segs = segmentsOf(path)
    return SECRET_RULES[section].find(rule => {
        const pattern = segmentsOf(rule.path)
        return pattern.length === segs.length && pattern.every((p, i) => p === "*" || p === segs[i])
    })
}

/** Fills the * in a destination path with the values at the same * of the secret's concrete path (matched against rule.path) */
const boundPathOf = (rule: SecretRule, concrete: string, bound: string) => {
    const segs = segmentsOf(concrete)
    const wildcards = segmentsOf(rule.path).flatMap((p, i) => (p === "*" ? [segs[i]] : []))
    return segmentsOf(bound).map((p, i, all) => (p === "*" ? wildcards[all.slice(0, i).filter(x => x === "*").length] : p)).join(".")
}

/** Whether the value is masked (absent or empty is not a secret; a bare environment variable name is not masked either) */
const isMaskable = (v: unknown) => v !== undefined && v !== null && v !== "" && !IsEnvRefOnly(v)

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)))

/** Returns a copy with the secrets replaced by marks (the original is not modified) */
export const MaskSecrets = <T>(section: SecretSection, value: T): T => {
    const masked = clone(value)
    for (const rule of SECRET_RULES[section]) {
        for (const path of ExpandSecretPath(masked, rule.path)) {
            if (isMaskable(valueAt(masked, path))) { setAt(masked, path, { [SECRET_MARK_KEY]: path } satisfies SecretMark) }
        }
    }
    return masked
}

/** Places of the marks in the value (including inside arrays) */
const marksIn = (v: unknown, prefix = ""): { path: string, mark: SecretMark }[] => {
    if (IsSecretMark(v)) { return [{ path: prefix, mark: v }] }
    const entries = Array.isArray(v) ? v.map((c, i) => [String(i), c] as const) : isObject(v) ? Object.entries(v) : []
    return entries.flatMap(([k, c]) => marksIn(c, prefix ? `${prefix}.${k}` : k))
}

export interface RestoreSecretsResult<T> {
    /** Copy with marks replaced by the current values (do not use it if errors is not empty) */
    value: T
    /** Places of marks that could not be restored (not in the table, no original value, destination changed, protection turned off) */
    errors: string[]
}

/**
 * SECURITY (secrets): restores secrets that came back as marks to the current values (current, before masking). Values that are
 * not marks stay as they are (rewritten secrets). Any mark that cannot be restored is listed in errors, and the caller must not save.
 */
export const RestoreSecrets = <T>(section: SecretSection, value: T, current: unknown): RestoreSecretsResult<T> => {
    const restored = clone(value)
    const marks = marksIn(restored)
    const errors: string[] = []
    // Value of a destination (bound) to compare. If the destination field is itself a mark (a webhook's url), the current value it points to
    const resolvedAt = (path: string) => {
        const v = valueAt(value, path)
        return IsSecretMark(v) ? valueAt(current, v.$secret) : v
    }
    for (const { path, mark } of marks) {
        const rule = ruleOf(section, path)
        const source = mark.$secret
        const original = valueAt(current, source)
        const ok = !!rule
            && ruleOf(section, source) === rule
            && isMaskable(original)
            && (rule.bound ?? []).every(b => JSON.stringify(resolvedAt(boundPathOf(rule, path, b))) === JSON.stringify(valueAt(current, boundPathOf(rule, source, b))))
            && (rule.keptOn ?? []).every(k => !valueAt(current, boundPathOf(rule, source, k)) || !!valueAt(value, boundPathOf(rule, path, k)))
        if (!ok) {
            errors.push(path || SECRET_MARK_KEY)
            continue
        }
        if (path) { setAt(restored, path, clone(original)) }
    }
    return { value: restored, errors }
}
