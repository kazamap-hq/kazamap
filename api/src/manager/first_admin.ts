import crypto from "node:crypto"
import _ from "ansuko"
import { Client, First, GetSqlMode, One, Query, RoleConnectionUsers, RollbackAndRelease, ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import type { AuthOptions } from "kazamap-shared/types"
import { FIRST_ADMIN_AUTH_TYPES, type FirstAdminErrorReason } from "kazamap-shared/types/auth"
import { getAuthConfig } from "@src/manager/auth_config"
import { type AuditActor, AuditLog } from "@src/manager/audit_log"
import { CountSigninAttempt, ResetSigninAttempts } from "@src/manager/signin_limit"
import { LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { ForgetUserRole } from "@src/gateway/auth"
import { LockUserVersion } from "@src/manager/user_version"
import { AppOrigin } from "@src/manager/public_url"
import { ReadPgRoleInput } from "@src/manager/new_user"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import type { AppConfig } from "kazamap-shared/types/setup"

/**
 * The first administrator. With type: oidc or firebase in auth.yaml, only the browser that ran the setup can create the first admin
 * (not first come, first served).
 *
 * - Setup right: issued when `POST /setup` succeeds (or by `kazamap first-admin reissue` in the CLI); the browser keeps the value in
 *   localStorage. Admin tickets can be issued from it any number of times.
 * - Admin ticket: issued by `POST /auth/first_admin/ticket` just before signing in. The browser keeps it in sessionStorage and uses it
 *   once in `POST /auth/first_admin/claim` after returning from the IdP. Using it deletes the row (the setup right too).
 * - The server (first_admin_claims in the system schema) keeps only SHA-256 hashes of both. Values are 32 random bytes (base64url),
 *   compared with timingSafeEqual.
 * - While the row exists (pending), new people's OIDC sign-ins and Bearer JWTs do not create users (a lock; the callback in
 *   service/auth.ts and gateway/auth.ts).
 *
 * SECURITY (authentication, first admin):
 * - Never write the values to logs or files (they are returned only in the response that issues them; the CLI prints only to stdout).
 *   [AUTH_AUDIT] records only what was done plus iss and sub (no email).
 * - A claim takes the row FOR UPDATE, checks it and deletes it, then creates the admin, all in one transaction. Of two at the same time,
 *   the later one finds no row (only one person wins). When changing: keep the check, delete and create in one transaction.
 * - Cancelling and reissuing are only in the server CLI. When changing: add no screen or API endpoint for them, so a leaked local-admin
 *   password cannot be used to reissue the right and take over.
 */

export { FIRST_ADMIN_AUTH_TYPES }

export const UsesFirstAdmin = (type: AuthOptions["type"] = getAuthConfig().type): boolean => FIRST_ADMIN_AUTH_TYPES.includes(type)

/** The IdP identity (from the callback's claims or a Bearer JWT) */
export interface FirstAdminIdentity {
    iss: string
    sub: string
    email?: string
    name?: string
}

/** Key for the attempt limit (manager/signin_limit.ts). There is only one pending claim, so there is only one counter */
const ATTEMPT_IDENTIFIER = "ticket"

const hashOf = (value: string): string => crypto.createHash("sha256").update(value).digest("hex")

/** A value (32 random bytes, base64url) and its hash */
const newSecret = (): { value: string, hash: string } => {
    const value = crypto.randomBytes(32).toString("base64url")
    return { value, hash: hashOf(value) }
}

/** Whether the received value matches the stored hash (false for non-strings and different lengths). Compared in constant time */
const matches = (value: unknown, hash: string | null | undefined): boolean => {
    if (typeof value !== "string" || !value || !hash) { return false }
    const a = Buffer.from(hashOf(value), "hex")
    const b = Buffer.from(hash, "hex")
    return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** Claim operations come from guests (before signing in) or the CLI, so the audit actor is empty by default. Only saving system settings (PUT /setup) passes the admin who saved */
const NO_ACTOR: AuditActor = { uid: null, pgRole: null }
const audit = (kind: string, detail: Record<string, unknown> = {}, actor: AuditActor = NO_ACTOR) => AuditLog("AUTH", kind, actor, detail)

export interface FirstAdminClaimRow {
    created_at: Date
    ticket_at: Date | null
}

/** The pending claim (null if none). Reads the row whatever the auth type (status in the CLI) */
export const ReadFirstAdminClaim = async (): Promise<FirstAdminClaimRow | null> =>
    await First<FirstAdminClaimRow>(`SELECT created_at, ticket_at FROM $T{first_admin_claims} ORDER BY id DESC LIMIT 1`)

/** Whether a first admin is pending (auth type is oidc or firebase and the row exists). false when the database is not set up */
export const FirstAdminPending = async (): Promise<boolean> => {
    if (!DBValidConfig() || !UsesFirstAdmin()) { return false }
    return !!(await One(`SELECT EXISTS (SELECT 1 FROM $T{first_admin_claims})`))
}

/** Whether there is an admin other than local-admin (shown by status and reissue in the CLI) */
export const HasOtherAdmin = async (): Promise<boolean> =>
    !!(await One(`SELECT EXISTS (SELECT 1 FROM $T{users_live} WHERE role = 'admin' AND provider IS DISTINCT FROM $1)`, [LOCAL_ADMIN_PROVIDER]))

/** Roles given to the first administrator (the allowed set and the default; same shape as pg_roles and pg_role of users) */
export interface FirstAdminPgRoles {
    roles: string[]
    defaultRole: string | null
}

export type FirstAdminPgRolesError = "invalid_pg_roles" | "pg_role_default_not_in_set" | "pg_role_not_in_roles"

/**
 * Reads the roles given to the first administrator (auth.first_admin of POST /setup, pg_roles and pg_role of POST /setup/user).
 * roleNames are the pg_role values of roles in db (strict mode; null in simple mode).
 * - Simple: no roles (null). If roles are given, pg_role_not_in_roles (so a setting that would have no effect is never stored).
 * - Strict: when omitted, all of roles, with preferred as the default (if it is in roles) or the first one.
 *   Given roles are read like ReadPgRoleInput (an empty set is accepted; the screen only warns); a role not in roles is pg_role_not_in_roles.
 */
export const FirstAdminPgRolesOf = (
    input: unknown, roleNames: string[] | null, { preferred }: { preferred?: string } = {},
): FirstAdminPgRoles | null | FirstAdminPgRolesError => {
    if (_.isNil(input)) {
        if (!roleNames?.length) { return null }
        return { roles: [...roleNames], defaultRole: preferred && roleNames.includes(preferred) ? preferred : roleNames[0] }
    }
    if (!_.isPlainObject(input)) { return "invalid_pg_roles" }
    const parsed = ReadPgRoleInput(input as { pg_roles?: unknown, pg_role?: unknown }, { requireSet: false })
    if (_.isString(parsed)) { return parsed }
    if (!roleNames || parsed.roles.some(r => !roleNames.includes(r))) { return "pg_role_not_in_roles" }
    return { roles: parsed.roles, defaultRole: parsed.defaultRole }
}

/**
 * The widest of the candidates (editor with the bundled templates): the first role that can CREATE in the default import schema
 * (import.default_schema of app.yaml). db.yaml after setup no longer holds the kind of access (access of create_roles), so the catalog is used.
 * undefined when none fits, the roles or schema do not exist, or the query fails (the caller then uses the first role).
 */
export const WidestFirstAdminRole = async (roleNames: string[] | null): Promise<string | undefined> => {
    if (!roleNames?.length) { return undefined }
    const schema = (GetConfig<AppConfig>("app") || {}).import?.default_schema || "public"
    try {
        const name = await One(
            `SELECT r.rolname FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS t(name, i)
               JOIN pg_catalog.pg_roles r ON r.rolname OPERATOR(pg_catalog.=) t.name
               JOIN pg_catalog.pg_namespace n ON n.nspname OPERATOR(pg_catalog.=) $2
              WHERE pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')
              ORDER BY t.i LIMIT 1`,
            [roleNames, schema],
        )
        return _.isString(name) ? name : undefined
    } catch {
        return undefined
    }
}

/** Candidate roles for the first administrator from the current db.yaml (pg_role of roles in strict mode; null in simple mode) */
export const FirstAdminRoleNames = (): string[] | null =>
    GetSqlMode() === "strict" ? RoleConnectionUsers().map(r => r.pgRole) : null

/**
 * Issues a setup right, replacing the previous claim (the previous setup right and admin ticket stop working). Returns the value (the
 * caller hands it over once).
 * via is the caller recorded in the audit (setup; settings = auth type switched by PUT /setup; cli). actor is the audit actor (the admin
 * who saved, for settings).
 * roles are the roles given to the admin who claims (read from the input by POST /setup). When omitted, the previous claim's roles are
 * copied; without a previous claim, FirstAdminPgRolesOf with nothing given is used (strict: all of roles, with the widest
 * (WidestFirstAdminRole, as in POST /setup/user) or the first as the default; simple: none).
 */
export const IssueFirstAdminSetup = async (
    via: "setup" | "settings" | "cli", actor: AuditActor = NO_ACTOR, roles?: FirstAdminPgRoles | null,
): Promise<string> => {
    const { value, hash } = newSecret()
    // Default when there is no previous claim (reads the catalog, so done before locking the table)
    const names = roles === undefined ? FirstAdminRoleNames() : null
    const widest = names ? await WidestFirstAdminRole(names) : undefined
    const client = await Client(true)
    let replaced = 0
    let pgRoles: FirstAdminPgRoles | null = null
    try {
        // Keep one row even if two are issued at once (the table lock keeps others out between the delete and the insert)
        await Query({ text: `LOCK TABLE $T{first_admin_claims} IN EXCLUSIVE MODE` }, client)
        const previous = await First<{ pg_roles: string[] | null, pg_role: string | null }>(
            `SELECT pg_roles, pg_role FROM $T{first_admin_claims} ORDER BY id DESC LIMIT 1`, [], client)
        pgRoles = roles !== undefined ? roles
            : previous?.pg_roles ? { roles: previous.pg_roles, defaultRole: previous.pg_role }
            : FirstAdminPgRolesOf(undefined, names, { preferred: widest }) as FirstAdminPgRoles | null
        replaced = Number(await One(`WITH d AS (DELETE FROM $T{first_admin_claims} RETURNING 1) SELECT COUNT(1) FROM d`, [], client))
        await Query({
            text: `INSERT INTO $T{first_admin_claims} (setup_hash, pg_roles, pg_role) VALUES ($1, $2::text[], $3)`,
            values: [hash, pgRoles?.roles ?? null, pgRoles?.defaultRole ?? null],
        }, client)
        await Query({ text: "COMMIT" }, client)
    } finally {
        await RollbackAndRelease(client)
    }
    // Role names are not secret (same as the users audit). pg_role in the record is the actor's role, so the granted roles use grant_ names
    audit("first_admin_setup_issued", { via, replaced: replaced > 0, ...(pgRoles ? { grant_pg_roles: pgRoles.roles, grant_pg_role: pgRoles.defaultRole } : {}) }, actor)
    return value
}

/**
 * The setup right for registering the first user with password auth. Returned once in done of POST /setup and required by POST /setup/user.
 * SECURITY (authentication, first admin): without it, anyone could create the first admin with POST /setup/user as soon as the config
 * files were written (midway through setup, before done).
 * Stored in first_admin_claims like the oidc/firebase setup right (hash only, no roles: they are chosen on the screen).
 * With password, FirstAdminPending is false, so it does not lock OIDC sign-ins. If lost, sign in as local-admin and create users.
 */
export const IssueCreateUserSetup = (): Promise<string> => IssueFirstAdminSetup("setup", NO_ACTOR, null)

export type CreateFirstUserError = "setup_mismatch" | "already_initialized"

/**
 * Checks the setup right and creates the first user (POST /setup/user). In one transaction: takes the claim row FOR UPDATE, checks that
 * there are no users, deletes the claim, then runs insert (of two at the same time, the later one finds no row). insert returns the
 * created uid (null if it could not create one; then nothing changes).
 */
export const CreateFirstUserWithSetup = async (
    setup: unknown, insert: (client: Awaited<ReturnType<typeof Client>>) => Promise<string | null>,
): Promise<string | null | CreateFirstUserError> => {
    const client = await Client(true)
    try {
        const row = await First<{ id: string, setup_hash: string }>(
            `SELECT id, setup_hash FROM $T{first_admin_claims} ORDER BY id DESC LIMIT 1 FOR UPDATE`, [], client)
        // Check the right first: someone without it does not even learn whether users exist
        if (!row || !matches(setup, row.setup_hash)) {
            audit("first_user_rejected", { reason: "setup_mismatch" })
            return "setup_mismatch"
        }
        const users = await One(`SELECT COUNT(1) FROM $T{users_live} WHERE provider IS DISTINCT FROM $1`, [LOCAL_ADMIN_PROVIDER], client)
        if (Number(users) > 0) { return "already_initialized" }
        await Query({ text: `DELETE FROM $T{first_admin_claims}` }, client)
        const uid = await insert(client)
        if (!uid) { return null }
        await Query({ text: "COMMIT" }, client)
        return uid
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Deletes the pending claim (releasing the lock). true if deleted. SECURITY (first admin): call only from the server CLI */
export const CancelFirstAdmin = async (): Promise<boolean> => {
    const deleted = Number(await One(`WITH d AS (DELETE FROM $T{first_admin_claims} RETURNING 1) SELECT COUNT(1) FROM d`))
    audit("first_admin_cancelled", { via: "cli", deleted: deleted > 0 })
    return deleted > 0
}

/**
 * Issues an admin ticket (POST /auth/first_admin/ticket). If the setup right matches, creates a new value and replaces ticket_hash (the
 * previous admin ticket stops working). Attempts are counted before checking (signin_limit). Creates nothing when it does not match or
 * nothing is pending.
 */
export const IssueFirstAdminTicket = async (setup: unknown): Promise<{ ticket: string } | FirstAdminErrorReason> => {
    if (!UsesFirstAdmin()) { return "auth_type_not_supported" }
    if (!(await CountSigninAttempt("first-admin", ATTEMPT_IDENTIFIER))) { return "too_many_attempts" }
    const row = await First<{ id: string, setup_hash: string }>(`SELECT id, setup_hash FROM $T{first_admin_claims} ORDER BY id DESC LIMIT 1`)
    if (!row) { return "not_pending" }
    if (!matches(setup, row.setup_hash)) {
        audit("first_admin_ticket_rejected", { reason: "setup_mismatch" })
        return "setup_mismatch"
    }
    const { value, hash } = newSecret()
    // Do not replace it if it was reissued or claimed after the check
    const updated = await One(
        `WITH u AS (UPDATE $T{first_admin_claims} SET ticket_hash = $1, ticket_at = pg_catalog.clock_timestamp() WHERE id = $2 AND setup_hash = $3 RETURNING 1)
         SELECT COUNT(1) FROM u`,
        [hash, row.id, row.setup_hash],
    )
    if (Number(updated) === 0) { return "not_pending" }
    await ResetSigninAttempts("first-admin", ATTEMPT_IDENTIFIER)
    audit("first_admin_ticket_issued")
    return { ticket: value }
}

/**
 * Makes the IdP identity an admin with an admin ticket (POST /auth/first_admin/claim). In one transaction: takes the claim row, checks
 * it, deletes it, then adds an admin version to users (creating the user if absent; otherwise copying the latest version with only role
 * set to admin). Returns the uid. Changes nothing when it does not match, nothing is pending, or the row was used first.
 */
export const ClaimFirstAdmin = async (ticket: unknown, who: FirstAdminIdentity): Promise<{ uid: string, created: boolean } | FirstAdminErrorReason> => {
    if (!UsesFirstAdmin()) { return "auth_type_not_supported" }
    // Counted with the same key as ticket, before checking
    if (!(await CountSigninAttempt("first-admin", ATTEMPT_IDENTIFIER))) { return "too_many_attempts" }
    const client = await Client(true)
    let result: { uid: string, created: boolean }
    let grantedRoles: string[] | null = null
    try {
        // Of two at the same time, the later one waits here and finds no row once the first has deleted it (FOR UPDATE under READ COMMITTED)
        const row = await First<{ id: string, ticket_hash: string | null, pg_roles: string[] | null, pg_role: string | null }>(
            `SELECT id, ticket_hash, pg_roles, pg_role FROM $T{first_admin_claims} ORDER BY id DESC LIMIT 1 FOR UPDATE`, [], client)
        if (!row) { return "not_pending" }
        if (!matches(ticket, row.ticket_hash)) {
            audit("first_admin_claim_rejected", { reason: "ticket_mismatch", iss: who.iss, sub: who.sub })
            return "ticket_mismatch"
        }
        // There should be one row, but delete all of them (leave nothing from reissues behind)
        await Query({ text: `DELETE FROM $T{first_admin_claims}` }, client)
        // The claim's roles (set when the claim was issued in strict mode; null in simple mode, where no roles are given)
        const claimRoles = row.pg_roles
        grantedRoles = claimRoles
        const user = await First<{ uid: string, role: string, pg_roles: string[] | null, pg_role: string | null }>(
            `SELECT uid, role, pg_roles, pg_role FROM $T{users_live} WHERE provider = $1 AND subject = $2`, [who.iss, who.sub], client)
        if (!user) {
            const uid = await One(
                `INSERT INTO $T{users} (provider, subject, email, display_name, role, pg_roles, pg_role)
                 VALUES ($1, $2, $3, $4, 'admin', $5::text[], $6) RETURNING uid`,
                [who.iss, who.sub, who.email ?? null, who.name ?? null, claimRoles, claimRoles ? row.pg_role : null], client,
            ) as string
            result = { uid, created: true }
        } else {
            // An existing user gets the claim's roles added (roles they have are kept; their default stays, or the claim's default if they have none)
            const had = user.pg_roles ?? []
            const roles = claimRoles ? _.uniq([...had, ...claimRoles]) : null
            const defaultRole = claimRoles ? user.pg_role ?? row.pg_role : null
            const rolesChanged = !!roles && (roles.length !== had.length || defaultRole !== user.pg_role)
            if (user.role !== "admin" || rolesChanged) {
                // An existing user (after a reissue, after all OIDC admins were removed, and so on): copy the table's latest version within the
                // same statement and change only role (and the claim's roles), like SetUserRole in manager/users.ts.
                // disabled_at is copied too: disabled users are rejected before the claim, but forgetting it would silently re-enable them.
                // Serialized per uid with other versions written at the same moment
                await LockUserVersion(user.uid, client)
                await Query({
                    text: `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
                           SELECT t.uid, t.uid, t.properties, t.tags, t.status, t.provider, t.subject, t.email, t.password_hash, t.display_name, 'admin',
                                  CASE WHEN $2::boolean THEN $3::text ELSE t.pg_role END, CASE WHEN $2::boolean THEN $4::text[] ELSE t.pg_roles END,
                                  t.sql_write, t.default_locale, t.disabled_at
                           FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t`,
                    values: [user.uid, !!roles, defaultRole, roles],
                }, client)
            }
            result = { uid: user.uid, created: false }
        }
        await Query({ text: "COMMIT" }, client)
    } finally {
        await RollbackAndRelease(client)
    }
    ForgetUserRole(result.uid)
    await ResetSigninAttempts("first-admin", ATTEMPT_IDENTIFIER)
    audit("first_admin", { iss: who.iss, sub: who.sub, target_uid: result.uid, created: result.created, ...(grantedRoles ? { grant_pg_roles: grantedRoles } : {}) })
    return result
}

/**
 * The URL printed by reissue in the CLI (/first-admin/setup of the web UI). The value goes after #, so it is never sent to the server
 * and stays out of access logs (as in PasswordSetUrl). Only the path when there is no public URL.
 */
export const FirstAdminSetupUrl = (setup: string): string => {
    const hash = new URLSearchParams({ setup }).toString()
    const origin = AppOrigin()
    if (!origin) { return `/first-admin/setup#${hash}` }
    const url = new URL("/first-admin/setup", origin)
    url.hash = hash
    return url.href
}
