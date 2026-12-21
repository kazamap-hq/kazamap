import type { UserRole } from "kazamap-shared/types/auth"

/** The signed-in user as held in the app state (from GET /auth/me). */
export interface User {
    uid: string
    name: string
    displayName: string
    role: UserRole
    /** Nothing else can be used until the password is changed (GET /auth/me) */
    passwordChangeRequired?: boolean
    /** The user can change their own password (password users and local-admin) */
    passwordChangeable?: boolean
    /** Show the user's API key list and revocation in My account (other than local-admin and guest) */
    apiKeysVisible?: boolean
    /** The user can issue API keys (among apiKeysVisible, roles allowed by api_key.access in app.yaml) */
    apiKeyIssuable?: boolean
    /** The assigned pg_role does not exist in PG (it was dropped; GET /auth/me). For non-admins, the reason is shown instead of the other screens. */
    pgRoleMissing?: boolean
    /** Can seed and export (export.access in app.yaml plus grants). Whether to show seed in the layer menu. */
    canExport?: boolean
    /** Can export data (xlsx, CSV, geospatial formats) (data_export.access in app.yaml plus grants) */
    canDataExport?: boolean
    /** Users can send error reports to the developers (error_report.send is users in app.yaml; GET /auth/me). Decides whether the failed import button reads "send to developers" or "report". */
    errorReportSend?: boolean
    /** No authentication (type: none in auth.yaml): running as the initial admin without signing in. The sign-out menu is not shown. */
    noAuth?: boolean
    /** Signed in with the server administration account (local-admin) (localAdmin of GET /auth/me; shown as a mark in the main screen header) */
    localAdmin?: boolean
    /** Whether two-factor authentication is set up (only included in GET /auth/me for local-admin; undefined means not local-admin) */
    mfaEnabled?: boolean
    /** Remaining recovery codes (local-admin only) */
    recoveryCodesLeft?: number
    /** Just signed in with a recovery code (a flag kept only within the screen; the main screen shows the remaining count and then clears it) */
    recoveryCodeUsed?: boolean
}

/** Partial update of the user in the app state; undefined fields keep the current value. */
export interface UpdateUser {
    name?: string
    displayName?: string
    role?: UserRole
    passwordChangeRequired?: boolean
    passwordChangeable?: boolean
    apiKeysVisible?: boolean
    apiKeyIssuable?: boolean
    pgRoleMissing?: boolean
    canExport?: boolean
    /** Can export data (xlsx, CSV, geospatial formats) (data_export.access in app.yaml plus grants) */
    canDataExport?: boolean
    /** Users can send error reports to the developers (error_report.send is users in app.yaml; GET /auth/me). Decides whether the failed import button reads "send to developers" or "report". */
    errorReportSend?: boolean
    /** No authentication (type: none in auth.yaml): running as the initial admin without signing in. The sign-out menu is not shown. */
    noAuth?: boolean
    /** Signed in with the server administration account (local-admin) (localAdmin of GET /auth/me; shown as a mark in the main screen header) */
    localAdmin?: boolean
    /** Whether two-factor authentication is set up (only included in GET /auth/me for local-admin; undefined means not local-admin) */
    mfaEnabled?: boolean
    /** Remaining recovery codes (local-admin only) */
    recoveryCodesLeft?: number
    /** Just signed in with a recovery code (a flag kept only within the screen; the main screen shows the remaining count and then clears it) */
    recoveryCodeUsed?: boolean
}
