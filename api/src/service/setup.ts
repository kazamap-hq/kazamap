import { ResponseApiError, ResponseJson, ResponseStatusCode } from "@manager/api_gateway"
import { HandleResponseServiceDef, ServiceDef, ServiceFunc, ServiceType } from "@src/router"
import { RequestEvent } from "@src/app"

import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import type { DbSwitchCheckResult, GetCurrentSetupResult, SetupHints, ValidAiResult, ValidAuthResult, ValidMailResult, ValidNewUserResult, StrictSwitchCheckResult, StrictSwitchDone } from "kazamap-shared/types/setup"
import { GENERATE_PASSWORD, GeneratePassword, ParseDbUrl, ParseRedisUrl } from "kazamap-shared/setup/connection"
import { IsSeparatedUser } from "kazamap-shared/setup/owner_role"
import { WithGuideRef } from "kazamap-shared/helpers/guide_refs"
import { BuildSetupConfigs, CheckSetupConfigs, InitialSetup, UpdateSetup } from "@manager/setup"
import { TestDBConfigConnections } from "@manager/setup/db"
import { InspectDB } from "@manager/setup/inspect_db"
import type { InspectTileDb } from "@manager/setup/inspect_strict"
import { BuiltinRedis, TestRedisConnection, buildRedisYaml } from "@manager/setup/redis"
import { Get as GetConfig} from "kazamap-shared/helpers/config"
import { One } from "kazamap-shared/helpers/db"
import { getAuthConfig } from "@manager/auth_config"
import { PublicUrlEnvOf } from "@manager/public_url"
import { CheckAuthConfig, DiscoverOidc, MissingOidcEnv, SetupFirstAdminPgRoles } from "@manager/setup/auth"
import { VerifyMail } from "@manager/mail"
import { VerifyAi } from "@manager/setup/ai"
import { ConfigRevision, CurrentSetupValues, RestoreSectionSecrets, RestoreSetupSecrets } from "@manager/setup/current"
import { RecordSettingsChanges, SnapshotConfigs } from "@manager/setup/audit"
import { CheckDbSwitch, SwitchDb } from "@manager/setup/db_switch"
import { CheckStrictSwitch, SwitchStrict } from "@manager/setup/strict_switch"
import { MaskSecrets, type SecretSection } from "kazamap-shared/setup/secrets"
import { BeginSetupRun, EndSetupRun, IsConfigured, SetupRunning } from "@src/gateway/setup"
import { ReadNewUser } from "@src/manager/new_user"
import { PgRoleCandidates, UnusablePgRoles } from "@src/manager/users"
import { DefaultRegions } from "@src/manager/regions"
import { ResolveRegions } from "kazamap-shared/plugin/registry"
import { hashPassword, PasswordSubject, validatePasswordPolicy } from "@manager/password"
import { EnsureLocalAdmin, LOCAL_ADMIN_PROVIDER } from "@manager/local_admin"
import { CreateFirstUserWithSetup, FirstAdminPgRolesOf, FirstAdminRoleNames, IssueCreateUserSetup, IssueFirstAdminSetup, UsesFirstAdmin, WidestFirstAdminRole } from "@manager/first_admin"
import { AuditActorOf } from "@src/manager/audit_log"
import { WarnApiSystemSchemaAcl } from "@src/manager/tile_connection_check"
import { WarnRoleLogins } from "kazamap-shared/helpers/role_check"
import { LoginRoleNameOf, ReadCreateRolesInput } from "kazamap-shared/setup/create_roles"
import { GeneratedBasemapError, GeneratedBasemapProgresses, ReadSetupGeneratedBasemaps, StartGeneratedBasemapBuild, StartGeneratedBasemapImport } from "@src/manager/generated_basemaps"
import { GeocodePlaceBuildState, GeocodePlaceError, StartGeocodePlaceBuild } from "@src/manager/geocode_place_jobs"
import { DiscardSetupFonts, FONT_ZIP_CONTENT_TYPES, FontInstallFailure, FontStoreAvailable, InstallSetupFonts, NewSetupFontStage, ReadSetupFontUploads, ReceiveFontZip, SweepFontStoreTemp } from "@src/manager/fonts"
import { FONT_PACK_LIMITS, type GetSetupFontsResult, type PostSetupFontResult, type SetupFontResult } from "kazamap-shared/types/fonts"
import { rm, stat } from "node:fs/promises"
import type { GeneratedBasemapProgress } from "kazamap-shared/types/generated_basemap"
import type { SetupGeocodePlaceProgress } from "kazamap-shared/types/geocode_place"
import type { Response } from "express"

// Roles that initial setup can create. Chicken-and-egg (someone has to become admin first), so the first user is admin only.
// Which roles a signed-in user may assign in normal operation is decided by the user management API from the requester's role.
const SETUP_ASSIGNABLE_ROLES = ["admin"] as const
type SetupAssignableRole = typeof SETUP_ASSIGNABLE_ROLES[number]

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * SECURITY (SSRF, port scanning): whether connection tests (valid_db, valid_redis, check) are allowed. The server connects to the
 * given address, so if left open it becomes a stepping stone for probing internal ports from outside. Open to guests only before
 * setup; admins only afterwards. Not with API keys (denyApiKey on each endpoint), so a leaked admin key cannot be used as a
 * stepping stone. When changing: keep every connection test behind this check.
 */
const canTestConnection = (event: RequestEvent): boolean =>
    !IsConfigured() || ["system", "admin"].includes(event.userInfo?.user?.role ?? "guest")

const SECRET_REENTER = "SECRET_REENTER_REQUIRED"

/** tile_db for inspect_db (strings up to 63 bytes, port 1 to 65535; anything else is dropped) */
const tileDbOf = (v: unknown): InspectTileDb | undefined => {
    if (!_.isPlainObject(v)) { return undefined }
    const o = v as AnyObject
    const str = (x: unknown) => typeof x === "string" && x.trim() && new TextEncoder().encode(x).length <= 63 ? x.trim() : undefined
    const port = _.toNumber(o.port)
    return _.omitBy({
        host: typeof o.host === "string" && o.host.trim() ? o.host.trim() : undefined,
        port: port && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined,
        database: str(o.database),
        user: str(o.user),
        system_schema: str(o.system_schema),
    }, _.isUndefined) as InspectTileDb
}

/**
 * Restores masked secrets (masked by GET /setup/current) in a connection test body to their current values, so the settings screen
 * can test with secrets left unchanged.
 * SECURITY (secrets): a mask with a changed destination or in a place not in the table becomes SECRET_REENTER_REQUIRED (the user must
 * re-enter it; shared/setup/secrets.ts). A missing body stays as is. Restoring happens only after setup (admin only); before setup the
 * endpoint is open to guests, so masks are rejected. When changing: never restore a secret toward a different destination.
 */
const restoredSection = (section: SecretSection, value: AnyObject | undefined): AnyObject | undefined | typeof SECRET_REENTER =>
    value && RestoreSectionSecrets(section, value, IsConfigured())

/**
 * Environment values the web UI needs to derive, from the draft public_url, the values to register with the IdP and the initial web UI URL.
 * Derived with the same function as the API (ApiBaseOfDraft in shared/setup/public_url.ts). GET /setup/builtins and GET /setup/current
 * return the same.
 */
const setupHints = (): SetupHints => PublicUrlEnvOf()

/** Interval for streaming the progress of blank basemaps prepared after applying */
const GENERATED_RELAY_MS = 3000

/**
 * After applying, starts building (or downloading) the chosen blank basemaps and the search's town blocks and block numbers, and streams progress:
 * event: generated_basemaps ({ basemaps: GeneratedBasemapProgress[] }) and event: geocode_places (SetupGeocodePlaceProgress)
 * until they finish, fail or the screen closes. Jobs continue after closing. Failing to build does not roll back setup.
 */
const relayGeneratedBasemaps = async (chosen: ReturnType<typeof ReadSetupGeneratedBasemaps>, places: boolean, res: Response, closed: () => boolean): Promise<void> => {
    const ids = chosen.map(c => c.id)
    const failed = new Map<string, string>()
    for (const { id, prebuilt } of chosen) {
        try {
            await (prebuilt ? StartGeneratedBasemapImport(id, { source: "prebuilt" }, null) : StartGeneratedBasemapBuild(id))
        } catch (e) {
            const reason = e instanceof GeneratedBasemapError ? e.reason : (e as Error)?.message ?? String(e)
            console.warn("[SETUP]", "failed to start the generated basemap", id, reason)
            failed.set(id, reason)
        }
    }
    // Town blocks and block numbers: if they cannot start, stream error once and stop. Otherwise watch until the job is gone (done) or fails (error)
    let placesError: string | null = null
    if (places) {
        try {
            await StartGeocodePlaceBuild({})
        } catch (e) {
            placesError = e instanceof GeocodePlaceError ? e.reason : (e as Error)?.message ?? String(e)
            console.warn("[SETUP]", "failed to start the geocode places", placesError)
            res.write(`event: geocode_places\ndata: ${_.jsonStringify({ status: "error", build: null, error: placesError } satisfies SetupGeocodePlaceProgress)}\n\n`)
        }
    }
    const watchPlaces = places && placesError === null
    try {
        while (!closed()) {
            let building = false
            if (ids.length) {
                const basemaps = (await GeneratedBasemapProgresses(ids))
                    .map((p): GeneratedBasemapProgress => failed.has(p.id) && p.status !== "building" ? { ...p, status: "error", error: failed.get(p.id)! } : p)
                res.write(`event: generated_basemaps\ndata: ${_.jsonStringify({ basemaps })}\n\n`)
                building = basemaps.some(p => p.status === "building")
            }
            if (watchPlaces) {
                const build = await GeocodePlaceBuildState()
                const progress: SetupGeocodePlaceProgress = build?.status === "error"
                    ? { status: "error", build: null, error: build.error }
                    : build ? { status: "building", build, error: null } : { status: "done", build: null, error: null }
                res.write(`event: geocode_places\ndata: ${_.jsonStringify(progress)}\n\n`)
                building ||= progress.status === "building"
            }
            if (!building) { return }
            await new Promise(resolve => setTimeout(resolve, GENERATED_RELAY_MS))
        }
    } catch (e) {
        // Jobs continue even if progress cannot be read (visible later in system settings and the header's jobs box)
        console.warn("[SETUP]", "failed to relay the generated progress", (e as Error)?.message)
    }
}

const SetupService = () => {
    
    const post_index: HandleResponseServiceDef = [async (params, event) => {
        
        const res = params.response
        // SECURITY (SSRF): not open to guests once setup is done. The first stage connects from the server to the addresses in the body,
        // which would defeat limiting POST /setup/check to admins (WriteConfig stops writing when config exists, but the check stage would
        // still run). Redoing or changing settings goes through the settings screen (PUT /setup).
        // While an earlier POST /setup is running ("try again" after the SSE dropped, etc.), a second one is not started. This is checked
        // first because config files can be partly written during a run, making IsConfigured true.
        // No await between here and BeginSetupRun before InitialSetup.
        if (SetupRunning()) {
            return void res.status(409).json({ result: false, position: "SETUP", reason: "setup_in_progress" })
        }
        if (IsConfigured()) {
            return void res.status(409).end()
        }
        if (!params.data?.db || !params.data.redis || !params.data.app) {
            return void res.status(503).end()
        }
        // Blank basemaps to prepare after applying (SetupGeneratedBasemap[]). Not written to config, so removed before InitialSetup
        const requested: unknown = params.data.generated_basemaps
        delete params.data.generated_basemaps
        // Whether to build the search's town blocks and block numbers after applying (when true). Not written to config either
        const geocodePlaces = params.data.geocode_places === true
        delete params.data.geocode_places
        const generated = ReadSetupGeneratedBasemaps(requested)
        // Font zips provided (temp tokens from POST /setup/fonts). Not written to config either
        const fontUploads = ReadSetupFontUploads(params.data.fonts)
        delete params.data.fonts

        res.setHeader("Content-Type", "text/event-stream")
        res.setHeader("Cache-Control", "no-cache")
        res.setHeader("Connection", "keep-alive")
        res.flushHeaders()
        
        // New password of the bundled database's admin user. If it is the placeholder (returned by GET /setup/builtins), it is generated here.
        // Whether it was generated is returned explicitly in the done event (the frontend does not compare values; it shows it as a value to note down)
        let dbPasswordGenerated = false
        if (params.data.db.su_new_password === GENERATE_PASSWORD) {
            params.data.db.su_new_password = GeneratePassword()
            dbPasswordGenerated = true
        }
        const dbSeparated = IsSeparatedUser(params.data.db)

        // When the client aborts the fetch, the connection closes and close fires.
        // close also fires on a normal end (res.end()), so the completed flag tells them apart; only a close before completion
        // (the user aborted) is passed to InitialSetup so it stops cooperatively and rolls back.
        const abort = new AbortController()
        let completed = false
        let closed = false
        res.on("close", () => {
            closed = true
            if (!completed) { abort.abort() }
        })

        BeginSetupRun()
        let result: boolean
        try {
            result = await InitialSetup(params.data, (message:string) => {
                res.write(`data: ${message}\n\n`)
            }, abort.signal)
        } finally {
            EndSetupRun()
        }
        completed = true

        // Installs the provided fonts (after config is written; a failure does not roll back setup). Comment lines keep streaming while installing
        const installFonts = async (): Promise<SetupFontResult[]> => {
            const fonts = await InstallSetupFonts(fontUploads, { keepAlive: { tick: () => { if (!closed) { res.write(": ping\n\n") } } } })
            for (const f of fonts) { console.info("[FONTS]", "setup", f.id ? `installed ${f.id}` : `failed ${f.reason}: ${f.message}`) }
            // Temp uploads not passed in are never used after setup (POST /setup/fonts returns 409), so delete them
            void SweepFontStoreTemp({ setupDone: true })
            return fonts
        }

        // When aborted the socket is already closed, so finish without writing to the SSE stream
        if (abort.signal.aborted) {
            // Closing during the last stage (FinalizeDB) leaves result true (setup is done). Fonts cannot be re-sent after setup (POST /setup/fonts returns 409), so install them
            if (result) { await installFonts() } else { await DiscardSetupFonts(fontUploads.map(f => f.token)) }
            try { res.end() } catch { /* already closed */ }
            return
        }

        const nextStep = params.data!.auth.type === "password" ? "CREATE_USER" : "LOGIN"

        // Already an SSE stream (headers flushed), so res.json cannot be used (re-sending headers throws ERR_HTTP_HEADERS_SENT).
        // The final result is sent as an SSE event before ending the stream; success is told by the event, not the HTTP status.
        if (result) {
            // Creates the server admin (local-admin) for every auth type. Its password goes only to the server log and a file in CONFIG_DIR
            await EnsureLocalAdmin()
            // SECURITY (authentication, first admin): the first admin's setup right. For oidc and firebase it is issued even when connecting
            // to an existing kazamap that already has admins.
            // The value is returned only in this response's done event (the web UI keeps it in localStorage; never in logs or files).
            // If it cannot be issued, continue since setup is done (it can be reissued with the server CLI `kazamap first-admin reissue`).
            // In strict mode the token also carries the roles for the claiming admin (auth.first_admin from the input, checked against
            // roles in the written db.yaml; the shape was validated in the check stage).
            let firstAdminSetup: string | undefined
            try {
                if (UsesFirstAdmin(params.data.auth.type)) {
                    // The default is the widest role even for an existing database without create_roles (same as POST /setup/user)
                    const widest = await WidestFirstAdminRole(FirstAdminRoleNames())
                    const roles = SetupFirstAdminPgRoles(params.data.auth, { ...(GetConfig<AnyObject>("db", true) || {}), create_roles: params.data.db?.create_roles }, { widest })
                    firstAdminSetup = await IssueFirstAdminSetup("setup", undefined, _.isString(roles) ? undefined : roles)
                }
            } catch (e) {
                console.error("[SETUP]", "failed to issue the first admin setup right; use `kazamap first-admin reissue`", (e as Error)?.message)
            }
            // SECURITY (authentication): token for registering the first password user. Returned only in this response's done event
            // (the web UI keeps it in localStorage and sends it with POST /setup/user).
            // If it cannot be issued, continue since setup is done (sign in as local-admin to create users).
            let createUserSetup: string | undefined
            if (params.data.auth.type === "password") {
                try {
                    createUserSetup = await IssueCreateUserSetup()
                } catch (e) {
                    console.error("[SETUP]", "failed to issue the first user setup right; sign in as local-admin to create users", (e as Error)?.message)
                }
            }
            // Warns when someone can CREATE in kazamap's schema (same as at startup, so it shows right after choosing a shared schema
            // without waiting for a restart)
            void WarnApiSystemSchemaAcl()
            // Also checks the conditions on strict mode login roles, as at startup
            void WarnRoleLogins("api")
            // Installs the provided fonts; the result is sent once as event: fonts before done
            const fonts = await installFonts()
            if (fonts.length && !closed) { res.write(`event: fonts\ndata: ${_.jsonStringify({ fonts })}\n\n`) }
            // The generated config is complete only after a successful initial setup, so read it and return it
            const db = GetConfig<AnyObject>("db", true) || {}
            // Login roles setup created on the bundled database. Their passwords were generated, so they are returned only here, once
            // (db.yaml holds ciphertext). Roles from the input (entered by a person for an existing database) are not returned.
            const createdSpecs = ReadCreateRolesInput(params.data.db, { builtin: true })
            const createdRoles = Array.isArray(createdSpecs)
                ? createdSpecs.map(s => ({ pg_role: s.pg_role, access: s.access, user: LoginRoleNameOf(s.pg_role), password: db.roles?.[s.pg_role]?.password }))
                    .filter(r => typeof r.password === "string")
                : []
            const resp = {
                // SECURITY (secrets): the only database value returned is the password (the web UI shows it once at the end so it can be
                // noted down when generated). Per-role connections in strict mode (db.roles passwords) and redis settings are not needed,
                // so not returned. The admin user's new password (admin_password) made when separating users is not kept in db.yaml,
                // so it is returned here, once.
                db: {
                    password: db.password,
                    ...(dbSeparated && dbPasswordGenerated ? { admin_password: params.data.db.su_new_password } : {}),
                    ...(createdRoles.length ? { created_roles: createdRoles } : {}),
                },
                // ai.api_key (when written directly), notification credentials and the mail pass are masked (the table is in shared/setup/secrets.ts)
                app: MaskSecrets("app", GetConfig("app", true)),
                nextStep,
            }
            // db_password_generated: whether the db.yaml password was generated (without separation it is the admin user's new password)
            // first_admin_setup: the first admin's setup right (only when issued)
            res.write(`event: done\ndata: ${_.jsonStringify({ result: true, config: resp, db_password_generated: dbPasswordGenerated && !dbSeparated, ...(firstAdminSetup ? { first_admin_setup: firstAdminSetup } : {}), ...(createUserSetup ? { create_user_setup: createUserSetup } : {}) })}\n\n`)
            // After done, keep streaming progress until the chosen blank basemaps are built (the screen can wait or move on)
            if (generated.length || geocodePlaces) { await relayGeneratedBasemaps(generated, geocodePlaces, res, () => closed) }
        } else {
            await DiscardSetupFonts(fontUploads.map(f => f.token))
            res.write(`event: error\ndata: ${_.jsonStringify({ result: false })}\n\n`)
        }
        res.end()
    }, { allowGuest: true, disableCheckRole: true, handleResponse: true }]

    /** GET /setup/fonts - whether font zips can be provided during setup (the store is writable). Only before setup (409 afterwards; use GET /system/fonts) */
    const get_fonts: ServiceDef = [() => {
        if (IsConfigured()) { return ResponseStatusCode(409) }
        return ResponseJson({ available: FontStoreAvailable() } satisfies GetSetupFontsResult)
    }, { allowGuest: true, denyApiKey: true }]

    /**
     * POST /setup/fonts - stages a font zip for setup (the body; same Content-Type as POST /system/fonts) in the store's .tmp and returns a token.
     * Not validated here (it is installed after POST /setup has written config; InstallSetupFonts in manager/fonts.ts). Only before setup (409 afterwards).
     * SECURITY (guest upload): open to guests before setup (like setup itself). Staged files are never placed where they are served
     * and are deleted after 24 hours.
     */
    const post_fonts: ServiceDef = [async (_params, event) => {
        if (IsConfigured()) { return ResponseStatusCode(409) }
        const fontError = (reason: string, message: string, statusCode: number) => ({ ...ResponseApiError({ position: "SETUP_FONTS", reason, message }), statusCode })
        const type = String(event.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase()
        if (!FONT_ZIP_CONTENT_TYPES.includes(type)) { return fontError("invalid_zip", "send the zip as the request body (Content-Type: application/zip)", 415) }
        const length = Number(event.headers["content-length"])
        if (Number.isFinite(length) && length > FONT_PACK_LIMITS.zipBytes) { return fontError("too_large", `max ${FONT_PACK_LIMITS.zipBytes} bytes`, 413) }
        let stage: { token: string, file: string }
        try {
            stage = await NewSetupFontStage()
        } catch (e) {
            if (e instanceof FontInstallFailure) { return fontError(e.reason, e.message, 409) }
            throw e
        }
        try {
            if (!await ReceiveFontZip(event, stage.file)) {
                await rm(stage.file, { force: true }).catch(() => undefined)
                return fontError("too_large", `max ${FONT_PACK_LIMITS.zipBytes} bytes`, 413)
            }
        } catch (e) {
            await rm(stage.file, { force: true }).catch(() => undefined)
            throw e
        }
        // If setup finished while receiving, this upload was written after the post-setup cleanup (SweepFontStoreTemp) and would stay unused until the next start, so delete it here
        if (IsConfigured()) {
            await rm(stage.file, { force: true }).catch(() => undefined)
            return ResponseStatusCode(409)
        }
        const bytes = (await stat(stage.file)).size
        return ResponseJson({ token: stage.token, bytes } satisfies PostSetupFontResult)
    }, { allowGuest: true, denyApiKey: true }]
    

    /**
     * GET /setup/roles - role choices for the first-user screen.
     * Setup is the bootstrap path (no signed-in user), so assignable roles are static. The first user is always admin, so only admin
     * is returned. The shape {id,label}[] matches the user management API.
     */
    const get_roles: ServiceDef = [() => {
        return ResponseJson(SETUP_ASSIGNABLE_ROLES.map(role => ({ id: role, label: role })))
    }, { allowGuest: true, disableCheckRole: true}]

    /**
     * GET /setup/pg_roles - candidates for allowed roles and the default role on the first-user screen (type: password).
     * { sql_mode, roles: pg_roles from roles in db.yaml, default_role: default when omitted }. roles is empty in simple mode.
     * SECURITY (guest access): open to guests only before the first user is created (same condition as POST /setup/user;
     * afterwards use GET /users/pg_roles in user management).
     */
    const get_pg_roles: ServiceDef = [async () => {
        if (!IsConfigured()) {
            return ResponseApiError({ position: "SETUP_PG_ROLES", reason: "uninitialized" })
        }
        // Not returned while setup is running (config files are written but may still be rolled back)
        if (SetupRunning()) {
            return ResponseApiError({ position: "SETUP_PG_ROLES", reason: "setup_in_progress" })
        }
        const cnt = await One("SELECT COUNT(1) FROM $T{users_live} WHERE provider IS DISTINCT FROM $1", [LOCAL_ADMIN_PROVIDER])
        if (Number(cnt) > 0) {
            return ResponseApiError({ position: "SETUP_PG_ROLES", reason: "already_initialized" })
        }
        const names = FirstAdminRoleNames()
        const fallback = FirstAdminPgRolesOf(undefined, names, { preferred: await WidestFirstAdminRole(names) })
        return ResponseJson({
            sql_mode: names ? "strict" : "simple",
            roles: names ?? [],
            default_role: fallback && !_.isString(fallback) ? fallback.defaultRole : null,
        })
    }, { allowGuest: true, disableCheckRole: true }]

    /**
     * POST /setup/user - registers the first user (type: password).
     * SECURITY (bootstrap): rejected if any user already exists (this bootstrap path is open to guests).
     */
    const post_user: ServiceDef = [async (params) => {

        // Not created while setup is running (the token would also stop it, but this avoids reading config files mid-run)
        if (SetupRunning()) {
            return ResponseApiError({ position: "SETUP_CREATE_USER", reason: "setup_in_progress" })
        }
        const auth = getAuthConfig()
        // Only password auth registers the first user explicitly (OIDC/Firebase provision on first sign-in)
        if (auth.type !== "password") {
            return ResponseApiError({ position: "SETUP_CREATE_USER", reason: "auth_type_not_password" })
        }

        const data = (params.data ?? {}) as AnyObject
        const email = _.trim(data.email as string)
        const password = data.password as string
        const displayName = _.trim(data.display_name as string) || undefined
        const role = ((data.role as string) || "admin") as SetupAssignableRole

        if (!SETUP_ASSIGNABLE_ROLES.includes(role)) {
            return ResponseApiError({ position: "SETUP_CREATE_USER", reason: "invalid_role" })
        }
        // Allowed roles and default role in strict mode, checked against roles in db.yaml. When omitted: all roles, with the widest as default
        // (WidestFirstAdminRole, else the first). Not set in simple mode (pg_role_not_in_roles if sent)
        const pgInput = _.isNil(data.pg_roles) && _.isNil(data.pg_role) ? undefined : { pg_roles: data.pg_roles, pg_role: data.pg_role }
        const pgNames = FirstAdminRoleNames()
        const pgRoles = FirstAdminPgRolesOf(pgInput, pgNames, { preferred: pgInput ? undefined : await WidestFirstAdminRole(pgNames) })
        if (_.isString(pgRoles)) {
            return ResponseApiError({ position: "SETUP_CREATE_USER", reason: pgRoles })
        }
        if (!email || !EMAIL_RE.test(email)) {
            return ResponseApiError({ position: "SETUP_CREATE_USER", reason: "invalid_email" })
        }
        const policy = validatePasswordPolicy(password, auth)
        if (policy !== true) {
            return ResponseApiError({ position: "SETUP_CREATE_USER", reason: policy })
        }

        try {
            // SECURITY (bootstrap): checks and consumes the token returned in POST /setup's done (create_user_setup) and creates the user in the
            // same transaction. already_initialized if users exist (local-admin, created when setup succeeds, is not counted).
            const passwordHash = await hashPassword(password)
            // Stored as provider='password' / subject=email, like other providers. subject is lowercased (case-insensitive;
            // PasswordSubject). email stays as typed
            const created = await CreateFirstUserWithSetup(data.setup, async client => await One(
                `INSERT INTO $T{users} (provider, subject, email, password_hash, display_name, role, pg_roles, pg_role)
                 VALUES ('password', $1, $2, $3, $4, $5, $6::text[], $7) RETURNING uid`,
                [PasswordSubject(email), email, passwordHash, displayName ?? email, role, pgRoles?.roles ?? null, pgRoles?.defaultRole ?? null], client,
            ) as string | null)
            if (created === "already_initialized" || created === "setup_mismatch") {
                return ResponseApiError({ position: "SETUP_CREATE_USER", reason: created })
            }
            if (!created) {
                return ResponseApiError({ position: "SETUP_CREATE_USER", reason: "insert_failed" })
            }
        } catch (e) {
            console.error("SETUP", "create initial user failed", e)
            return ResponseApiError({ position: "SETUP_CREATE_USER", reason: "system_error" })
        }

        // An empty result is fine (statusCode alone is not used because a bare 200 counts as an API error in the web UI)
        return ResponseJson({})
    }, { allowGuest: true, disableCheckRole: true}]

    const put_index: HandleResponseServiceDef = [async (params, event) => {

        const res = params.response
        res.setHeader("Content-Type", "text/event-stream")
        res.setHeader("Cache-Control", "no-cache")
        res.setHeader("Connection", "keep-alive")
        res.flushHeaders()

        // Compares files before and after and records the changed sections and keys (values are not recorded)
        const before = SnapshotConfigs()
        const typeBefore = getAuthConfig().type
        const result = await UpdateSetup(params.data ?? {}, message => {
            res.write(`data: ${message}\n\n`)
        })
        await RecordSettingsChanges(event.userInfo?.user?.uid ?? null, before)

        // When auth type switches to oidc or firebase, issue the first admin's setup right (admins of the previous type cannot sign in
        // with the new IdP). Returned once as first_admin_setup in done, like POST /setup (the saving screen keeps it in localStorage).
        // If it cannot be issued, continue since saving is done (reissue with the CLI `kazamap first-admin reissue`).
        const typeAfter = getAuthConfig().type
        if (result && typeAfter !== typeBefore && UsesFirstAdmin(typeAfter)) {
            try {
                const firstAdminSetup = await IssueFirstAdminSetup("settings", AuditActorOf(event))
                res.write(`event: done\ndata: ${_.jsonStringify({ first_admin_setup: firstAdminSetup })}\n\n`)
            } catch (e) {
                console.error("[SETUP]", "failed to issue the first admin setup right; use `kazamap first-admin reissue`", (e as Error)?.message)
            }
        }

        res.status(result ? 200: 500).end()
        // SECURITY (authorization, API keys): rewrites config files (app, auth, ...), so admin only (with the default user role, any signed-in
        // user could rewrite auth.yaml). Not with API keys: replacing the IdP in auth.yaml with a leaked admin key would keep access even
        // after the key is revoked.
    }, { handleResponse: true, role: "admin", denyApiKey: true }]

    /**
     * GET /setup/current - current settings. { values, revision, hints, builtin_redis }. values has the same shape as setup's values (db, redis, auth, app, mail, ai).
     * SECURITY (secrets): secrets are masked as { $secret: path } (the table in shared/setup/secrets.ts). ${ENV} is not expanded.
     * db is for display only (changing it has its own flow).
     * revision is the config files' version. A PUT /setup containing masks carries revision at the top level of the body (if it
     * differs, CONFIG_CHANGED and nothing is written). Admin only, not with API keys (same as PUT /setup).
     */
    const get_current: ServiceDef = [() => {
        // Take the revision first (if config changes while reading, the next PUT fails on a revision mismatch)
        const revision = ConfigRevision()
        const builtinRedis = BuiltinRedis()
        return ResponseJson({
            values: CurrentSetupValues(),
            revision,
            // Shows the URLs to register with the IdP on the auth form (same as GET /setup/builtins)
            hints: setupHints(),
            // Lets the redis form tell the bundled Redis from an external one (no password in it)
            ...(builtinRedis ? { builtin_redis: builtinRedis } : {}),
        } satisfies GetCurrentSetupResult)
    }, { role: "admin", denyApiKey: true }]

    const get_builtins: ServiceDef = [() => {
        if (!process.env.BUILTIN_DB_INTERNAL_URL) {
            return ResponseApiError({
                position: "GET_BUILTIN",
                reason: "builtin_db_env_missing",
                message: "the BUILTIN_DB_INTERNAL_URL environment variable is not set",
            })
        }
        if (!process.env.BUILTIN_REDIS_INTERNAL_URL) {
            return ResponseApiError({
                position: "GET_BUILTIN",
                reason: "builtin_redis_env_missing",
                message: "the BUILTIN_REDIS_INTERNAL_URL environment variable is not set",
            })
        }

        const parsedDb = ParseDbUrl(process.env.BUILTIN_DB_INTERNAL_URL)
        const parsedRedis = ParseRedisUrl(process.env.BUILTIN_REDIS_INTERNAL_URL)
        if (!parsedDb || !parsedRedis) {
            return ResponseApiError({
                position: "GET_BUILTIN",
                reason: "invalid_builtin_url",
                message: "the builtin connection URL is invalid",
            })
        }

        // SECURITY (secrets): database secrets are not returned once configured (setup changed the admin user's password, so the initial
        // one from env no longer works; redoing setup or the settings screen asks for the admin user's password).
        const configured = IsConfigured()
        return ResponseJson({
            db: {
                host: parsedDb.host,
                user: parsedDb.user,
                // For the builtin database the connection user is the admin itself. CheckDBConfig requires su_user, so fill it in.
                su_user: parsedDb.user,
                // password is not written (the app user is the admin user, so the new password, or su_password if unchanged, is the app password; NormalizeDbConfig)
                ...(configured ? {} : {
                    su_password: parsedDb.password,
                    // The admin user's initial password (a well-known value) is replaced by a generated one at run time (placeholder; generated in post_index)
                    su_new_password: GENERATE_PASSWORD,
                }),
                port: parsedDb.port,
                database: parsedDb.database,
                ...(parsedDb.ssl === undefined ? {} : { ssl: parsedDb.ssl }),
                // public is not allowed as the system schema. Same kazamap default as compose
                system_schema: process.env.BUILTIN_DB_SYSTEM_SCHEMA || "kazamap",
            },
            redis: {
                host: parsedRedis.host,
                user: parsedRedis.user,
                // SECURITY (secrets): redis secrets are not returned once configured either (this endpoint is open to guests)
                ...(configured ? {} : { password: parsedRedis.password }),
                port: parsedRedis.port,
                database: parsedRedis.database,
                ...(parsedRedis.tls ? { tls: true } : {}),
            },
            app: {
                // Same origin only by default (to allow other sites, choose it in setup or set ENABLE_CORS)
                cors: _.toBool(process.env.ENABLE_CORS) ?? false,
                // The web UI proxies to the tile server via same-origin /tiles in both dev (vite) and prod (nginx).
                // Override with BUILTIN_TILE_SERVER_ENDPOINT to use an external tile server.
                tile_server_endpoint: process.env.BUILTIN_TILE_SERVER_ENDPOINT || "/tiles",
                // Initial choice of country or region (those in KAZAMAP_DEFAULT_REGIONS included in the build). If empty, the web UI guesses from
                // the browser language. The default language and map defaults are filled by the web UI from the chosen pack's recommended
                // (in kazamap-plugin.json).
                regions: ResolveRegions(undefined, DefaultRegions()),
            },
            auth: {
                type: "password",
            },
            // Mail is "do not send" by default (not required)
            mail: {},
            // AI is "not used" by default (every feature works without AI)
            ai: {},
            // No default for error reports (it must be chosen in setup). off when not written
            error_report: {},
            hints: setupHints(),
        })
    }, { allowGuest: true, disableCheckRole: true, }]
    

    /**
     * db values from the body (url or separate fields). url is split with ParseDbUrl from shared (same interpretation as pasting in the web UI).
     * Fields sent along with url (su_user, su_password, ssl, ...) are kept; values split from url take precedence.
     */
    const dbConfigOf = (data: AnyObject): AnyObject | undefined => {
        if (_.has(data, "url")) {
            const parsed = ParseDbUrl(data.url as string)
            return parsed && { ..._.omit(data, ["url"]), ...parsed }
        }
        return _.has(data, "host") ? data : undefined
    }

    /**
     * POST /setup/valid_db - connection test. Connects as the connection user, and also as the admin user when su_user is given (same as CheckDBConfig).
     * ssl is passed too (so RDS with rds.force_ssl does not fail). Returns { status: true | "DB_CONNECT_ERROR" | "DB_SU_CONNECT_ERROR" | "DB_USER_CANNOT_CREATE" | "DB_USER_PASSWORD_REQUIRED" | "DB_USER_PASSWORD_INVALID", user_will_be_created, guide? } (guide is the guide location; shared/helpers/guide_refs.ts).
     * SECURITY (information leak): the server's response (error text) is not returned. The endpoint is open to guests, so it tells
     * nothing beyond whether the server is reachable and authentication passes.
     */
    const post_valid_db: ServiceDef = [async (params, event) => {

        if (!canTestConnection(event)) { return ResponseStatusCode(401) }

        const config = restoredSection("db", _.isPlainObject(params.data) ? dbConfigOf(params.data as AnyObject) : undefined)
        if (config === SECRET_REENTER) { return ResponseJson({ status: SECRET_REENTER }) }
        if (!config?.host || !config.user || !config.database) { return ResponseStatusCode(400) }

        const result = await TestDBConfigConnections(config)
        // user_will_be_created: the app user does not exist in the database and setup will create it (treated as connected)
        // guide: guide location for the error code ("existing-db#7" etc.)
        return ResponseJson({ status: result.status, user_will_be_created: !!result.userWillBeCreated, ...WithGuideRef(result.status) })
    }, { allowGuest: true, denyApiKey: true }]

    /**
     * POST /setup/inspect_db - connects as the admin user and reads what the db form offers as choices. Read only.
     * Returns InspectDbResult or { status: "DB_SU_CONNECT_ERROR" | ... }. Allowed like the connection tests.
     * The body is the db section and optionally tile_db (host, user and system_schema of the db in the tile_server section). For strict
     * mode on an existing database it also returns strict (the role checks).
     */
    const post_inspect_db: ServiceDef = [async (params, event) => {

        if (!canTestConnection(event)) { return ResponseStatusCode(401) }

        // tile_db: the db of the tile_server section (the strict mode role checks look at whether tile-server's connection user is a member
        // of pg_role, and at the cache schema; neither is checked for a different database). Not part of the db config, so removed.
        // SECURITY (SQL): its values are used only as bind parameters and quoted identifiers.
        const data = _.isPlainObject(params.data) ? params.data as AnyObject : undefined
        const tileDb = tileDbOf(data?.tile_db)
        const config = restoredSection("db", data ? dbConfigOf(_.omit(data, ["tile_db"])) : undefined)
        if (config === SECRET_REENTER) { return ResponseJson({ status: SECRET_REENTER }) }
        if (!config) { return ResponseStatusCode(400) }

        const result = await InspectDB(config, { tileDb })
        return ResponseJson(_.isString(result) ? { status: result, ...WithGuideRef(result) } : { status: true, ...result })
    }, { allowGuest: true, denyApiKey: true }]

    /** POST /setup/valid_redis - connection test. Returns { status: true | "REDIS_CONNECT_ERROR" } (like valid_db, the server's text is not returned) */
    const post_valid_redis: ServiceDef = [async (params, event) => {
        if (!canTestConnection(event)) { return ResponseStatusCode(401) }

        const data = (_.isPlainObject(params.data) ? params.data : {}) as AnyObject
        const option = restoredSection("redis", _.has(data, "url") ? ParseRedisUrl(data.url as string) as AnyObject | undefined : _.has(data, "host") ? data : undefined)
        if (option === SECRET_REENTER) { return ResponseJson({ status: SECRET_REENTER }) }
        if (!option?.host) { return ResponseStatusCode(400) }

        try {
            await TestRedisConnection(buildRedisYaml(option))
        } catch (e) {
            console.error("SETUP", "Check redis connection error", e)
            return ResponseJson({ status: "REDIS_CONNECT_ERROR" })
        }

        return ResponseJson({ status: true })
    }, { allowGuest: true, denyApiKey: true }]
    
    /**
     * POST /setup/check - check before saving. The body is the same as POST /setup, and only InitialSetup's first stage (Check*Config) runs.
     * Writes nothing. Returns true or an error code per section ({ db: true | "DB_CONNECT_ERROR", ... }).
     * The server connects to the addresses in the body (db, redis, OIDC issuer), so it is allowed like the connection tests (canTestConnection).
     */
    const post_check: ServiceDef = [async (params, event) => {
        if (!canTestConnection(event)) { return ResponseStatusCode(401) }

        if (!_.isPlainObject(params.data)) { return ResponseStatusCode(400) }

        // Masked secrets are restored to current values for the check (settings screen; sections that cannot be restored return that code)
        const { config, errors } = RestoreSetupSecrets(params.data as AnyObject, IsConfigured())
        if (!_.isEmpty(errors)) { return ResponseJson(errors) }
        return ResponseJson(await CheckSetupConfigs(BuildSetupConfigs(config), undefined, { initial: !IsConfigured() }))
    }, { allowGuest: true, denyApiKey: true }]

    /**
     * POST /setup/valid_auth - auth connection test. The body is the auth section. Checks the same way as CheckAuthConfig, and for OIDC
     * also returns what discovery found (issuer, whether end_session_endpoint exists) (ValidAuthResult).
     * The server sends an HTTP GET to issuer_url, so it is allowed like the connection tests (canTestConnection). The response body is not returned.
     * If a ${NAME} in the values is not set in the API, returns AUTH_ENV_NOT_SET with those names (missing_env).
     */
    const post_valid_auth: ServiceDef = [async (params, event) => {
        if (!canTestConnection(event)) { return ResponseStatusCode(401) }

        if (!_.isPlainObject(params.data)) { return ResponseStatusCode(400) }
        const config = RestoreSectionSecrets("auth", params.data as AnyObject, IsConfigured())
        if (config === SECRET_REENTER) { return ResponseJson({ status: SECRET_REENTER } satisfies ValidAuthResult) }

        if (config.type !== "oidc") {
            return ResponseJson({ status: await CheckAuthConfig(config) } satisfies ValidAuthResult)
        }
        const result = await DiscoverOidc(config)
        return ResponseJson((_.isString(result)
            // Also returns the missing variable names (they come from the body; this only tells whether the API has a variable with that name)
            ? { status: result, ...(result === "AUTH_ENV_NOT_SET" ? { missing_env: MissingOidcEnv(config) } : {}) }
            : { status: true, oidc: { issuer: result.issuer, end_session_endpoint: result.endSessionEndpoint } }) satisfies ValidAuthResult)
    }, { allowGuest: true, denyApiKey: true }]

    /**
     * POST /setup/valid_new_user - whether the pg_role of auto-created users (new_user in auth) is usable now. Body { new_user }. Writes nothing.
     * Checked only after the database is configured (admin or system via canTestConnection); before that DB_NOT_CONFIGURED (check in
     * system settings once the database exists). Unusable roles do not block saving (the role may be created right then; the screen
     * shows a warning and "check again").
     */
    const post_valid_new_user: ServiceDef = [async (params, event) => {
        if (!canTestConnection(event)) { return ResponseStatusCode(401) }

        if (!_.isPlainObject(params.data)) { return ResponseStatusCode(400) }
        const parsed = ReadNewUser((params.data as AnyObject).new_user)
        if (_.isString(parsed)) { return ResponseJson({ status: parsed } satisfies ValidNewUserResult) }
        if (!IsConfigured()) { return ResponseJson({ status: "DB_NOT_CONFIGURED" } satisfies ValidNewUserResult) }
        const [unusable, candidates] = await Promise.all([UnusablePgRoles(parsed.roles), PgRoleCandidates()])
        return ResponseJson({ status: true, unusable, candidates: candidates.roles.map(r => r.name) } satisfies ValidNewUserResult)
    }, { allowGuest: true, denyApiKey: true }]

    /**
     * POST /setup/valid_mail - mail transport connection test. The body is the mail section. **Sends nothing**:
     * smtp goes as far as connect, STARTTLS and auth (nodemailer verify); ses calls GetAccount (sandbox or not, daily limit).
     * The server connects to the host in the body, so it is allowed like the connection tests (canTestConnection). Only codes are
     * returned (not the server's text).
     * SECURITY (mail relay): guests can never send, or this would be an endpoint that mails anywhere (test sends are the admin's POST /system/notify).
     */
    const post_valid_mail: ServiceDef = [async (params, event) => {
        if (!canTestConnection(event)) { return ResponseStatusCode(401) }

        if (!_.isPlainObject(params.data) || _.isEmpty(params.data)) { return ResponseStatusCode(400) }
        const config = RestoreSectionSecrets("mail", params.data as AnyObject, IsConfigured())
        if (config === SECRET_REENTER) { return ResponseJson({ status: SECRET_REENTER } satisfies ValidMailResult) }
        return ResponseJson((await VerifyMail(config)) satisfies ValidMailResult)
    }, { allowGuest: true, denyApiKey: true }]

    /**
     * POST /setup/valid_ai - AI settings connection test. The body is the ai section.
     * By default it only reads the model list (sends nothing, no charge): tells whether the key, endpoint and chosen model work (ValidAiResult).
     * SECURITY (billing abuse, SSRF): send: true in the body sends one request (charged). Sending is allowed only after setup (admin or
     * system via canTestConnection); guests before setup get 403, so the API's environment key cannot be used to spend money
     * (like limiting mail test sends to admins). The server connects to base_url in the body, so it is allowed like the connection
     * tests (canTestConnection). Only codes and model ids are returned.
     */
    const post_valid_ai: ServiceDef = [async (params, event) => {
        if (!canTestConnection(event)) { return ResponseStatusCode(401) }

        if (!_.isPlainObject(params.data)) { return ResponseStatusCode(400) }
        const { send, ...section } = params.data as AnyObject
        if (!_.isNil(send) && typeof send !== "boolean") { return ResponseStatusCode(400) }
        if (send && !IsConfigured()) { return ResponseStatusCode(403) }
        const config = RestoreSectionSecrets("ai", section, IsConfigured())
        if (config === SECRET_REENTER) { return ResponseJson({ status: SECRET_REENTER } satisfies ValidAiResult) }
        return ResponseJson((await VerifyAi(config, send === true)) satisfies ValidAiResult)
    }, { allowGuest: true, denyApiKey: true }]

    /**
     * POST /setup/db_check - check before changing the database connection. Body DbSwitchInput. Writes nothing (no migrate either).
     * Connects with the new connection and returns which case it is (same / outdated / new / other), what will be done, what is running,
     * and tile-server's current connection (DbSwitchCheckResult).
     * Moving to another database (new, other) copies the switching admin (this requester) or looks them up there, so the uid is passed.
     * Passwords are not returned.
     * SECURITY (API keys): admin only, not with API keys, so a leaked admin key cannot replace the connection (same as PUT /setup).
     */
    const post_db_check: ServiceDef = [async (params, event) => {
        return ResponseJson((await CheckDbSwitch(params.data, event.userInfo?.user?.uid ?? null)) satisfies DbSwitchCheckResult)
    }, { role: "admin", denyApiKey: true }]

    /**
     * POST /setup/strict_check - check before switching from simple mode to strict mode. Body StrictSwitchInput.
     * Writes nothing. Returns the database kind (bundled not separated, separated, existing), the shape after separation, the data schema
     * whose owner moves, the SQL to run (passwords masked), role checks for an existing database, and counts of users without a role,
     * layers and scheduled imports (StrictSwitchCheckResult).
     * SECURITY (API keys): admin only, not with API keys, so a leaked admin key cannot preview role creation or owner changes (same as db_check).
     */
    const post_strict_check: ServiceDef = [async (params, event) => {
        return ResponseJson((await CheckStrictSwitch(params.data, event.userInfo?.user?.uid?.trim() ?? null)) satisfies StrictSwitchCheckResult)
    }, { role: "admin", denyApiKey: true }]

    /**
     * POST /setup/db_switch - switches the database connection. Body DbSwitchInput.
     * Progress is streamed as SSE (stage codes in data: { jobs?, db?, tile_server? }; same shape as POST /setup). Ends with event: done
     * ({ result: true }) or event: error ({ result: false, running? }; running is what could not be waited for). During the switch other
     * requests get 503 db_switching.
     * When moving to another database, done is { result: true, relogin: true, local_admin_created } (sessions were deleted, so this user
     * signs in again too).
     * SECURITY (API keys): admin only, not with API keys.
     */
    const post_db_switch: HandleResponseServiceDef = [async (params, event) => {
        const res = params.response
        res.setHeader("Content-Type", "text/event-stream")
        res.setHeader("Cache-Control", "no-cache")
        res.setHeader("Connection", "keep-alive")
        res.flushHeaders()

        // The switch runs to the end even if the screen closes (stopping midway would leave it unclear how far it got). Stop writing once closed
        let closed = false
        res.on("close", () => { closed = true })
        const write = (chunk: string) => { if (!closed) { res.write(chunk) } }

        const outcome = await SwitchDb(params.data, event.userInfo?.user?.uid ?? null, status => write(`data: ${_.jsonStringify(status)}\n\n`))
        write(outcome.ok
            ? `event: done\ndata: ${_.jsonStringify({ result: true, ..._.pick(outcome, ["relogin", "local_admin_created"]) })}\n\n`
            : `event: error\ndata: ${_.jsonStringify({ result: false, ...(outcome.running ? { running: outcome.running } : {}) })}\n\n`)
        if (!closed) { res.end() }
    }, { handleResponse: true, role: "admin", denyApiKey: true }]

    /**
     * POST /setup/strict_switch - switches from simple mode to strict mode. Body StrictSwitchInput (same as check; cancel_running allows
     * stopping imports and exports that cannot be waited for). Progress is streamed as SSE (stage codes in data: { jobs?, encryption?, db?,
     * tile_server?, users?, admin_password? }; same shape as db_switch). Ends with event: done (StrictSwitchDone; created roles and the
     * admin user's password are returned here, once) or event: error ({ result: false, running?, db_changed?, left_roles?, revert_failed? }).
     * db_changed: config files were reverted while SQL already run on the database remains. left_roles: roles left behind then (they have
     * to be cleaned up by hand). revert_failed: db.yaml could not be reverted and stays strict.
     * During the switch other requests get 503 db_switching.
     * SECURITY (API keys): admin only, not with API keys.
     */
    const post_strict_switch: HandleResponseServiceDef = [async (params, event) => {
        const res = params.response
        res.setHeader("Content-Type", "text/event-stream")
        res.setHeader("Cache-Control", "no-cache")
        res.setHeader("Connection", "keep-alive")
        res.flushHeaders()

        // The switch runs to the end even if the screen closes (same as db_switch)
        let closed = false
        res.on("close", () => { closed = true })
        const write = (chunk: string) => { if (!closed) { res.write(chunk) } }

        const outcome = await SwitchStrict(params.data, event.userInfo?.user?.uid?.trim() ?? null, status => write(`data: ${_.jsonStringify(status)}\n\n`))
        write(outcome.ok && outcome.done
            ? `event: done\ndata: ${_.jsonStringify(outcome.done satisfies StrictSwitchDone)}\n\n`
            : `event: error\ndata: ${_.jsonStringify({ result: false, ...(outcome.running ? { running: outcome.running } : {}), ...(outcome.db_changed ? { db_changed: true, left_roles: outcome.left_roles ?? [] } : {}), ...(outcome.revert_failed ? { revert_failed: true } : {}) })}\n\n`)
        if (!closed) { res.end() }
    }, { handleResponse: true, role: "admin", denyApiKey: true }]

    return {
        get_builtins,
        get_current,
        get_fonts,
        get_roles,
        get_pg_roles,
        post_check,
        post_db_check,
        post_db_switch,
        post_strict_check,
        post_strict_switch,
        post_fonts,
        post_index,
        post_inspect_db,
        post_user,
        put_index,
        post_valid_ai,
        post_valid_auth,
        post_valid_db,
        post_valid_mail,
        post_valid_new_user,
        post_valid_redis,
    }
}

export default SetupService