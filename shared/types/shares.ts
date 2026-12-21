// Types for sharing maps and layers

/** Share access (chosen per person). view: open, put on one's own map, duplicate. edit: also edit a map's contents and a layer's name, style and tags. */
export const SHARE_ACCESSES = ["view", "edit"] as const
export type ShareAccess = typeof SHARE_ACCESSES[number]

/** What is shared */
export type ShareTargetKind = "map" | "layer"

/**
 * Access to a map or layer as seen by the current user. owner: the owner or an admin (view, edit, delete, change sharing, replace a layer's data).
 * edit and view: the shared access (a layer that is only placed on a shared map is view).
 */
export type TargetAccess = "owner" | ShareAccess

/** One person a map or layer is shared with */
export interface ShareUserEntry {
    user_uid: string
    access: ShareAccess
    /** Layer shares only. If true, the SQL text of a query layer is not returned to this person and they cannot duplicate it (false when omitted). */
    hide_sql?: boolean
}

/** Response of GET /maps/:uid/share and /layers/:uid/share, and of PUT (the current sharing) */
export interface ShareState {
    /** Sharing with everyone signed in (guests are not included). null if none. */
    all: ShareAccess | null
    /** Whether the share with everyone hides the SQL (layers only; false if there is no all) */
    all_hide_sql: boolean
    users: (ShareUserEntry & {
        /** Display name (else the email address) */
        name: string | null
        email: string | null
        /** A disabled user (the share is kept and comes back if the user is re-enabled) */
        disabled: boolean
    })[]
}

/** Body of PUT /maps/:uid/share and /layers/:uid/share. Omitted fields are not changed. users is replaced by the given set (people not in it are removed). */
export interface ShareUpdateRequest {
    all?: ShareAccess | null
    /** Whether the share with everyone hides the SQL (layers only; unchanged when omitted, false when omitted while all is newly set) */
    all_hide_sql?: boolean
    users?: ShareUserEntry[]
}

/**
 * Response of GET /maps/:uid/share/check and /layers/:uid/share/check (owner and admins only).
 * Called after saving a share. Among the people chosen individually, the number of people for whom some layer cannot be given with their current default role
 * (strict mode: layers that cannot be given; simple mode: layers whose source table is not visible to the role).
 */
export interface ShareCheck {
    /** People who have a default role, but some layer cannot be given with it */
    blocked_users: number
    /** People without a default role (they can see it once they choose a role) */
    role_required_users: number
    /**
     * In strict mode, people who have no role they may use at all (they cannot choose one; they can see it once an administrator assigns a role).
     * Not counted in role_required_users.
     */
    no_role_users: number
    /** uids of the people counted above (the share dialog marks their rows) */
    blocked_uids: string[]
    role_required_uids: string[]
    no_role_uids: string[]
}

/** One item of GET /shares/users?q= (a candidate person; ordinary users can call it too, so only uid, name and email are returned) */
export interface ShareUserCandidate {
    uid: string
    display_name: string | null
    email: string | null
}

export type ShareErrorReason =
    | "invalid_body"
    /** access is neither view nor edit */
    | "invalid_access"
    /** The person's uid does not exist, is disabled, or cannot be a share target (detail has the uid) */
    | "unknown_user"
    /** The owner was given as a person to share with */
    | "owner_as_user"
    /** hide_sql was set on a map share (layer shares only) */
    | "hide_sql_not_allowed"
    /** The same target is being changed concurrently */
    | "busy"

/**
 * SECURITY (sharing): why a shared layer cannot be given with the other person's current role (strict mode only).
 * no_privilege: the person's role lacks privileges on the table, columns or schema. rls: the layer reads a table with row-level security (whether it may be shown cannot be decided).
 * role_required: the person has not chosen a role. check_failed: the check could not be made (no connection info, timeout, and so on; it fails closed, as not viewable).
 * When changing: keep the failure case on the not-viewable side.
 */
export const SHARE_BLOCK_REASONS = ["no_privilege", "rls", "role_required", "check_failed"] as const
export type ShareBlockReason = typeof SHARE_BLOCK_REASONS[number]

/** Minimum number of characters for a candidate search */
export const SHARE_CANDIDATE_MIN_LENGTH = 2
/** Maximum number of candidates */
export const SHARE_CANDIDATE_LIMIT = 10

// ---------------------------------------------------------------- Public links

/**
 * Response of GET /maps/:uid/share/public and /layers/:uid/share/public, and of PUT (owner and admins only).
 * With a token, `/p/<token>` opens without signing in (one link per map or layer).
 */
export interface PublicLinkState {
    /** Whether the system settings (public_link in app.yaml) allow public links. If disabled, links already made do not open either. */
    allowed: boolean
    /** In strict mode, the role for public links (public_link_role in app.yaml) is not set (links cannot be created or opened) */
    role_required: boolean
    /** The current token. null if there is no link (an existing one is returned even if disabled or not allowed, so the owner can copy it again). */
    token: string | null
    /** Origin of the screen (public_url in app.yaml, then the API_BASE_URL environment variable). null if none (the screen uses the current origin). */
    app_origin: string | null
    /**
     * SECURITY (public link exposure): columns that go into the tiles of the layers shown by the link (per layer placed on a map, in the map's order). Returned whether or not a link exists
     * (the screen shows "columns anyone can read" before a link is made). Layers that cannot be shown by the link (for example unreadable with the public role in strict mode) are not included.
     * Only GET and PUT of .../share/public return it (no other endpoint does).
     */
    tile_columns?: PublicLinkLayerColumns[]
}

/** Columns in the tiles of one layer shown by a public link */
export interface PublicLinkLayerColumns {
    layer_uid: string
    name: string
    /** The layer's tile_columns is null (every column is included) */
    all: boolean
    /**
     * Columns in the tiles (excluding the geometry column and the key of a table layer; the overlap of the current data's columns, checked with the owner's privileges, and tile_columns).
     * null if they cannot be checked (no owner, the role was removed, the SQL does not run, and so on; the screen shows "cannot check").
     */
    columns: string[] | null
}

/** Body of PUT /maps/:uid/share/public and /layers/:uid/share/public. enable: create one if none. regenerate: recreate (the previous link stops opening). disable: stop. */
export interface PublicLinkUpdateRequest {
    op: "enable" | "regenerate" | "disable"
    /**
     * Only for disable: puts the layers included in the public link (for a map, the placed layers) back to private in strict-mode serving. By default they are not put back (they stay public).
     * Layers included in other live public links are not put back.
     */
    make_private?: boolean
}

export type PublicLinkErrorReason =
    | "invalid_body"
    /** The system settings do not allow public links */
    | "public_link_disabled"
    /** In strict mode, the role for public links is not set */
    | "public_role_required"
    | "busy"

/** Saving a cover image (PUT /maps/:uid/cover and /layers/:uid/cover). image is a base64 WebP (each side within 256px). */
export interface CoverUpdateRequest {
    image: string
}

/** Limits of a cover image (side in px, size in bytes): the size the web UI captures and the limit the API accepts */
export const COVER_MAX_SIDE = 256
export const COVER_MAX_BYTES = 64 * 1024
