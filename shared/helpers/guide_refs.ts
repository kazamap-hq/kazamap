// Error code -> guide location. API responses (guide), migrate CLI output and web UI links all look up the same table,
// so that not only people but also AIs reading responses or CLI output can go from a code straight to a guide section.
//
// A location is "<guide id>#<section number>" (e.g. "existing-db#7"). The guide body is docs/guide/<id>.md (English; translations are plugins/<pack>/guides/<locale>/<id>.md).
// The section number is the leading number of a heading (kept the same in translations; see webui/src/guides). When changing a section here, check the guide heading too

/**
 * Guide ids (file names under docs/guide). Lists every chapter in docs/guide/index.yaml, in the same order (so the in-app guide and links
 * between chapters can open inside the screen). The golden test guide_refs checks that this matches index.yaml
 */
export const GUIDE_IDS = [
    // user
    "getting-started", "screen-tour", "import", "tables", "date-formats", "table-display-names", "maps", "layers", "map-search", "sharing",
    "print-export", "sql", "ai-chat", "personal-settings",
    // admin
    "first-setup", "system-settings", "users", "public-url", "existing-db", "auth-recovery", "server-cli", "backup", "moving", "config-secrets",
    // reference
    "mcp", "api-reference", "import-scenarios", "data", "raster-tiles", "fonts", "private-tiles", "front-waf", "tile-server-multi-db", "network",
    "config-reference",
] as const
export type GuideId = (typeof GUIDE_IDS)[number]

/** A guide location ("<id>#<section>") */
export type GuideRef = `${GuideId}#${string}`

/** Code -> guide location (the golden test guide_refs checks that the sections exist in the guide and that every code in the guide's tables is covered) */
export const GUIDE_REFS: Readonly<Record<string, GuideRef>> = {
    // Setup db and tile_server (the table in section 7 of the existing-db guide: cause and fix)
    DB_CONNECT_ERROR: "existing-db#7",
    DB_SU_CONNECT_ERROR: "existing-db#7",
    DB_USER_CANNOT_CREATE: "existing-db#7",
    db_system_schema_public: "existing-db#7",
    db_system_schema_reserved: "existing-db#7",
    DB_SYSTEM_SCHEMA_CONFLICT: "existing-db#7",
    db_owner_role_needs_separate_user: "existing-db#7",
    db_owner_role_not_allowed: "existing-db#7",
    db_owner_role_error: "existing-db#7",
    migrate_error: "existing-db#7",
    TILE_SERVER_DB_USER_MISSING: "existing-db#7",
    // Strict mode (the path chosen at setup)
    db_strict_roles_required: "existing-db#7",
    db_roles_need_strict: "existing-db#7",
    db_role_connect_error: "existing-db#7",
    TILE_SQL_MODE_MISMATCH: "existing-db#7",
    // Password when creating the app user (alphanumeric only; section 3.2)
    DB_USER_PASSWORD_REQUIRED: "existing-db#3.2",
    DB_USER_PASSWORD_INVALID: "existing-db#3.2",
    // Version upgrade (split setups: the CLI with --su-user, and 503; the "when it stops" table in section 5.1)
    DB_VERSION_SU_USER_UPGRADE: "existing-db#5.1",
    SU_PASSWORD_NOT_FOUND: "existing-db#5.1",
    connect_failed: "existing-db#5.1",
    SU_USER_IS_APP_USER: "existing-db#5.1",
    db_owner_role_cannot_set: "existing-db#5.1",
    db_version_too_new: "existing-db#5.1",
    // Appears both in setup (section 7) and upgrade (section 5.1). This entry is the setup one (an existing schema was chosen); upgrade uses UPGRADE_GUIDE_REFS
    db_schema_owner_mismatch: "existing-db#7",
}

/** Codes whose location differs when raised by an upgrade (the migrate CLI with --su-user): the "when it stops" table in section 5.1 */
export const UPGRADE_GUIDE_REFS: Readonly<Record<string, GuideRef>> = {
    db_schema_owner_mismatch: "existing-db#5.1",
}

/** The guide location for a code. Also accepts the "CODE: message" and "CODE:detail" (setup progress) forms. undefined if none */
export const GuideRefOf = (code: string | null | undefined): GuideRef | undefined => {
    const key = code?.split(":")[0].trim()
    // Own properties only (so "constructor" etc. do not hit Object.prototype)
    return key && Object.hasOwn(GUIDE_REFS, key) ? GUIDE_REFS[key] : undefined
}

/** "existing-db#3.2" -> { guide: "existing-db", section: "3.2" } */
export const ParseGuideRef = (ref: GuideRef): { guide: GuideId, section?: string } => {
    const [guide, section] = ref.split("#")
    return { guide: guide as GuideId, section: section || undefined }
}

/** The shape to add to a response ({ guide } if the code has a guide) */
export const WithGuideRef = (code: string | true | null | undefined): { guide?: GuideRef } => {
    const ref = typeof code === "string" ? GuideRefOf(code) : undefined
    return ref ? { guide: ref } : {}
}

/** The leading "code: ..." of a message. Reasons are lowercase (role_required); upgrade CLI codes are uppercase (SU_USER_IS_APP_USER) */
const CODE_PREFIX_RE = /^([A-Z][A-Z0-9_]+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?::|$)/
/** The JSON reason ("reason":"connect_failed") */
const REASON_IN_JSON_RE = /"reason"\s*:\s*"([A-Za-z][A-Za-z0-9_]+)"/

/**
 * Extracts the code from an exception message: "CODE: message" (upgrade CLI) or a JSON reason (connect_failed from GetClient, MigrateVersionError)
 */
export const ErrorCodeOf = (message: string): string | undefined =>
    message.match(CODE_PREFIX_RE)?.[1] ?? message.match(REASON_IN_JSON_RE)?.[1]

/**
 * One line for the CLI and logs (from an exception message or a code; undefined if there is no guide). Containers have no docs, so the in-repo location is included too.
 * upgrade: raised by the upgrade CLI (UPGRADE_GUIDE_REFS is checked first)
 */
export const GuideHintLine = (message: string | null | undefined, options: { upgrade?: boolean } = {}): string | undefined => {
    const code = message ? ErrorCodeOf(message) ?? message : undefined
    const ref = (options.upgrade && code && Object.hasOwn(UPGRADE_GUIDE_REFS, code) ? UPGRADE_GUIDE_REFS[code] : undefined) ?? GuideRefOf(code)
    if (!ref) { return undefined }
    const { guide, section } = ParseGuideRef(ref)
    // Translations belong to the language packs (plugins/<pack>/guides/<locale>/); the core does not assume which packs exist
    return `guide: ${ref} (docs/guide/${guide}.md${section ? ` §${section}` : ""}; translations: guides/<locale>/${guide}.md in the language packs)`
}
