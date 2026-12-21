import { Request } from "express"
import { ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { WithGuideRef } from "kazamap-shared/helpers/guide_refs"
import { CheckDbVersion, DbVersionCheck, DbVersionStatus, OwnerModeRole } from "@src/migrate"

type ThisRequest = Request

/**
 * Checks the database version. Placed after SetupGateway (which returns 503 first before setup).
 * If the database version does not match this api, every request gets 503 (an old image connected to a newer database, a failed migrate, ...).
 * - Once matched, it is not checked again (like SetupGateway). After switching the connection, ResetDbVersionCheck makes it check again.
 * - On mismatch or when it cannot tell (cannot connect), it checks again every RECHECK_MS (running migrate recovers without a restart).
 * - When it cannot tell, requests pass (a database that cannot be reached shows up as errors of each request, not from this gateway).
 */
const RECHECK_MS = 10_000

/** Statuses that give 503, with their reason. Everything except ok blocks */
const BLOCK_REASONS = {
    uninitialized: "db_version_uninitialized",
    outdated: "db_version_outdated",
    too_new: "db_version_too_new",
    incomplete: "db_version_incomplete",
} as const satisfies Record<Exclude<DbVersionStatus, "ok">, string>

let passed = false
let last: { at: number, check: DbVersionCheck | null } | null = null
let inflight: Promise<DbVersionCheck | null> | null = null
let okWaiters: (() => void)[] = []
let pollTimer: NodeJS.Timeout | null = null

/** The version matched (releases WaitDbVersionOk and stops polling) */
const markPassed = () => {
    passed = true
    if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
    }
    const waiters = okWaiters
    okWaiters = []
    waiters.forEach(resolve => resolve())
}

/** Forgets the result so the next request checks again (after switching the database connection) */
export const ResetDbVersionCheck = () => {
    passed = false
    last = null
}

/** Checks the version (reuses the last result within RECHECK_MS). null if it cannot tell */
export const CurrentDbVersionCheck = async (): Promise<DbVersionCheck | null> => {
    if (last && Date.now() - last.at < RECHECK_MS) { return last.check }
    // Concurrent requests share a single check
    inflight ??= (async () => {
        let check: DbVersionCheck | null = null
        try {
            check = await CheckDbVersion()
        } catch (e) {
            console.warn("[DB_VERSION]", "check failed", (e as Error)?.message ?? e)
        }
        last = { at: Date.now(), check }
        if (check?.status === "ok") { markPassed() }
        return check
    })().finally(() => { inflight = null })
    return inflight
}

/**
 * Waits until the version matches. Used to start background work (workers, scheduled tasks) only after the version matches
 * when it did not at startup (the split setup does not upgrade at startup, so every upgrade goes through here without a restart).
 * Checks every RECHECK_MS, and resolves earlier if a request check (DbVersionGateway) matches first. The timer is unref'd
 * (it does not keep the process alive by itself).
 */
export const WaitDbVersionOk = (): Promise<void> => {
    if (passed) { return Promise.resolve() }
    return new Promise(resolve => {
        okWaiters.push(resolve)
        if (!pollTimer) {
            pollTimer = setInterval(() => { void CurrentDbVersionCheck() }, RECHECK_MS)
            pollTimer.unref()
        }
    })
}

const DbVersionGateway = async (req: ThisRequest, res: any, next: any) => {
    if (passed) { return next() }
    if (req.path.startsWith("/setup") || !DBValidConfig()) { return next() }

    const check = await CurrentDbVersionCheck()
    if (!check || check.status === "ok") { return next() }

    const suUserUpgrade = check.status === "outdated" && !!OwnerModeRole()
    const reason = BLOCK_REASONS[check.status]
    return res.status(503).json({
        result: false,
        position: "DB_VERSION_GATEWAY",
        reason,
        // su_user_upgrade: outdated in the split setup (not run at startup; the admin upgrades with the CLI and --su-user).
        // Only changes the guidance on screen; the role name is not exposed
        message: { db: check.db, api: check.api, ...(suUserUpgrade ? { su_user_upgrade: true } : {}) },
        // Where the guide explains it
        ...WithGuideRef(suUserUpgrade ? "DB_VERSION_SU_USER_UPGRADE" : reason),
    })
}

export default DbVersionGateway
