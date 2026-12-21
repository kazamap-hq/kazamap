import { ENV_REF_RE, EnvRefsOf, IsExpandableEnvName } from "../setup/env"

// Expansion of `${NAME}` in config values (API auth.yaml and app.yaml, tile-server servers.yaml). The syntax is defined in shared/setup/env.ts (shared with the web UI hints).
// Kept apart from setup/env.ts, which the browser also loads, because this reads process.env

/**
 * Replaces `${NAME}` in a config value with the environment variable (empty string if unset).
 * Only names starting with KZ_ENV_ are expanded; others yield an empty string, like unset variables, so config values cannot read the process's own secrets (see shared/setup/env.ts)
 */
export const ExpandEnv = (value: string): string =>
    value.replace(ENV_REF_RE, (_m, key) => IsExpandableEnvName(key) ? process.env[key] ?? "" : "")

/** The `${NAME}` references in values that are unset or empty in the environment, or not expandable. Reported up front, because an empty replacement would fail later in a confusing way */
export const MissingEnvOf = (values: unknown[]): string[] =>
    [...new Set(values.flatMap(EnvRefsOf))].filter(name => !IsExpandableEnvName(name) || !process.env[name])
