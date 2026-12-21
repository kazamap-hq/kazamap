import _ from "ansuko"
import { useCallback } from "react"
import type { AnyObject } from "kazamap-shared/types"
import { FIRST_ADMIN_AUTH_TYPES, type FirstAdminErrorReason } from "kazamap-shared/types/auth"
import UseApiManager from "@_manager/api"

/**
 * Browser side of the first administrator claim: the first admin sign-in is tied to the browser that ran setup.
 * - Setup token: localStorage (stays until cleared; the admin creation ticket is requested again from it). Stored from the done response of `POST /setup`, or from the CLI reissue URL (/first-admin/setup#setup=...).
 * - Admin creation ticket: sessionStorage (until the tab is closed). Received with `POST /auth/first_admin/ticket` just before sign-in and used for the claim on /first-admin after returning from the IdP.
 *
 * SECURITY (authentication): never show the values on screen or put them in URLs or logs. Clear both once the claim succeeds.
 */

const SETUP_KEY = "kazamap:first_admin:setup"
const TICKET_KEY = "kazamap:first_admin:ticket"
const PROBE_KEY = "kazamap:first_admin:probe"

/** Path of the URL printed by the CLI reissue (same as the api's FirstAdminSetupUrl) */
export const FIRST_ADMIN_SETUP_PATH = "/first-admin/setup"

/** Where the IdP returns to (the api callback creates a record and redirects here; the screen that claims) */
export const FIRST_ADMIN_PATH = "/first-admin"

/** Whether the auth type uses the first administrator claim. */
export const UsesFirstAdmin = (type: unknown): boolean => typeof type === "string" && FIRST_ADMIN_AUTH_TYPES.includes(type)

/** Writes to storage, reads it back and removes it (in a private window or with browser settings that block storage, this throws or cannot read back) */
const probe = (storage: () => Storage): boolean => {
    try {
        const s = storage()
        const value = String(Date.now())
        s.setItem(PROBE_KEY, value)
        const ok = s.getItem(PROBE_KEY) === value
        s.removeItem(PROBE_KEY)
        return ok
    } catch {
        return false
    }
}

/** Whether both localStorage and sessionStorage work (if not, the setup token is not sent) */
export const FirstAdminStorageUsable = (): boolean => probe(() => window.localStorage) && probe(() => window.sessionStorage)

const read = (storage: () => Storage, key: string): string | null => _.swallow(() => storage().getItem(key)) || null

const write = (storage: () => Storage, key: string, value: string): boolean => {
    try {
        storage().setItem(key, value)
        return storage().getItem(key) === value
    } catch {
        return false
    }
}

/** Reads the setup token (localStorage). */
export const ReadFirstAdminSetup = () => read(() => window.localStorage, SETUP_KEY)
/** Saves the setup token. Returns false if it could not be stored. */
export const SaveFirstAdminSetup = (setup: string) => write(() => window.localStorage, SETUP_KEY, setup)

/** Reads the admin creation ticket (sessionStorage). */
export const ReadFirstAdminTicket = () => read(() => window.sessionStorage, TICKET_KEY)
/** Saves the admin creation ticket. Returns false if it could not be stored. */
export const SaveFirstAdminTicket = (ticket: string) => write(() => window.sessionStorage, TICKET_KEY, ticket)

/**
 * Token for registering the first user of the password auth type (create_user_setup in the done response of POST /setup). Sent with POST /setup/user.
 * Kept in localStorage (so it can still be sent after reopening the registration screen). In browsers that cannot store it, it is held in memory until this page closes.
 */
const CREATE_USER_KEY = "kazamap:setup:create_user"
let createUserSetupInMemory: string | null = null
/** Saves the first-user registration token (memory and localStorage). */
export const SaveCreateUserSetup = (setup: string): void => {
    createUserSetupInMemory = setup
    write(() => window.localStorage, CREATE_USER_KEY, setup)
}
/** Reads the first-user registration token. */
export const ReadCreateUserSetup = (): string | null => createUserSetupInMemory ?? read(() => window.localStorage, CREATE_USER_KEY)
/** Clears the first-user registration token. */
export const ClearCreateUserSetup = (): void => {
    createUserSetupInMemory = null
    _.swallow(() => window.localStorage.removeItem(CREATE_USER_KEY))
}

/** Clears both once the user became admin (claim succeeded) or the server no longer has the token */
export const ClearFirstAdmin = () => {
    _.swallow(() => window.localStorage.removeItem(SETUP_KEY))
    _.swallow(() => window.sessionStorage.removeItem(TICKET_KEY))
}

/**
 * Clears only the admin creation ticket (claim returned ticket_mismatch). This can also happen when another tab requested a new ticket later, so the setup token is kept.
 * If setup was recreated, the next ticket request returns setup_mismatch and both are cleared then.
 */
export const ClearFirstAdminTicket = () => {
    _.swallow(() => window.sessionStorage.removeItem(TICKET_KEY))
}

type FirstAdminResponse<T> = { result?: boolean, reason?: string, rows?: T[] }

/**
 * `POST /auth/first_admin/ticket` and `claim`. A 403 or 429 for a mismatch is also returned through the reason in the body (no exception, and no API_ERROR event).
 * When rejected, returns the reason (FirstAdminErrorReason; system_error if it cannot be read).
 */
export const useFirstAdminApi = () => {
    const { Post } = UseApiManager()

    const call = useCallback(async <T,>(path: string, data: AnyObject): Promise<{ row: T } | { reason: FirstAdminErrorReason | "system_error" }> => {
        try {
            const res = await Post<FirstAdminResponse<T>, true>(path, data, { responseRaw: true, validateStatus: () => true })
            const row = res.data?.rows?.[0]
            if (res.status === 200 && res.data?.result && row) { return { row } }
            return { reason: (res.data?.reason as FirstAdminErrorReason | undefined) ?? "system_error" }
        } catch (e) {
            console.error("[FirstAdmin]", path, e)
            return { reason: "system_error" }
        }
    }, [Post])

    const RequestTicket = useCallback((setup: string) => call<{ ticket: string }>("auth/first_admin/ticket", { setup }), [call])
    const Claim = useCallback((ticket: string) => call<AnyObject>("auth/first_admin/claim", { ticket }), [call])

    return { RequestTicket, Claim }
}
