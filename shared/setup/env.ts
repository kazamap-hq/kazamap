// Finds `${NAME}` written in config values (the API replaces them with environment variables, so secrets can stay out of the YAML).
// The web UI's form hints use the same syntax as the API's ExpandEnv (api/src/manager/util.ts).

export const ENV_REF_RE = /\$\{([^}]+)\}/g

/**
 * SECURITY (secrets): prefix of environment variables that config values may expand. Other names (BUILTIN_DB_INTERNAL_URL,
 * TILE_SERVER_API_KEY, AWS_*, ... secrets the API uses itself) are never expanded. Expanded values reach destinations the user wrote
 * (the issuer_url, AUTH to the SMTP host, ...), so without this restriction a guest before setup could exfiltrate the API's
 * environment variables. When changing: never widen expansion beyond this prefix.
 */
export const ENV_REF_PREFIX = "KZ_ENV_"

/** Whether a config value may expand the name (starts with ENV_REF_PREFIX followed by a name) */
export const IsExpandableEnvName = (name: string): boolean =>
    name.startsWith(ENV_REF_PREFIX) && name.length > ENV_REF_PREFIX.length

/** NAMEs of `${NAME}` in the value (deduplicated; empty if not a string) */
export const EnvRefsOf = (value: unknown): string[] =>
    typeof value === "string" ? [...new Set([...value.matchAll(ENV_REF_RE)].map(m => m[1]))] : []

/**
 * Whether the whole value is a single `${KZ_ENV_...}` (just an environment variable name). The name is not a secret, so secret
 * fields do not mask it (secrets.ts). Also used to check that no plain-text secret stays in the YAML (ai.api_key in app.yaml).
 */
export const IsEnvRefOnly = (value: unknown): boolean =>
    typeof value === "string" && /^\$\{([^}]+)\}$/.test(value) && IsExpandableEnvName(value.slice(2, -1))
