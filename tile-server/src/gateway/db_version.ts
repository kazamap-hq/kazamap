import { Request, Response, NextFunction } from "express"
import _ from "ansuko"
import { CurrentTenant, DEFAULT_TENANT, ValidConfig } from "kazamap-shared/helpers/db"
import { CheckDbVersion, DbVersionCheck, DbVersionStatus, OwnerModeRole, SERVER_SYSTEM } from "@src/migrate"

/**
 * DB version check (same as api/src/gateway/db_version.ts). Placed after SetupGateway, which returns 503 first when not set up.
 * If the DB version does not match this tile server, every request gets 503 (an old image connected to a new DB, a failed migrate, ...).
 * - Once a match is confirmed it is not checked again (like SetupGateway). After changing the connection, ResetDbVersionCheck
 *   checks again. The state is per tenant (stateOf below)
 * - On a mismatch or when it cannot be checked (no connection), it checks again every RECHECK_MS, so running migrate recovers
 *   without a restart
 * - When it cannot be checked, requests pass: a DB that cannot be reached surfaces as an error of each handler, not of this gateway
 */
const RECHECK_MS = 10_000

/** States that return 503, with their reason. Everything except ok is blocked */
const BLOCK_REASONS = {
    uninitialized: "db_version_uninitialized",
    outdated: "db_version_outdated",
    too_new: "db_version_too_new",
    incomplete: "db_version_incomplete",
} as const satisfies Record<Exclude<DbVersionStatus, "ok">, string>

/**
 * SECURITY (tenant isolation): the check state is per tenant. The default tenant (db.yaml) and each tenant in servers.yaml
 * match or mismatch separately. Keyed by the tenant name: outside a tenant context it is the default tenant until
 * RequireTenantContext; after that, CurrentTenant() is empty and stateOf throws.
 */
interface VersionState {
    passed: boolean
    last: { at: number, check: DbVersionCheck | null } | null
    inflight: Promise<DbVersionCheck | null> | null
    okWaiters: (() => void)[]
    pollTimer: NodeJS.Timeout | null
    /** How many times the check was reset (ResetDbVersionCheck). Results of checks started before a reset are not used */
    epoch: number
}
const states = new Map<string, VersionState>()
const stateOf = (): VersionState => {
    const key = CurrentTenant()
    // Throws outside a tenant context (after RequireTenantContext): fail closed, never fall back to the default tenant's state
    if (!key) { throw new Error(_.jsonStringify({ position: "DB_VERSION_GATEWAY", reason: "tenant_context_missing", message: "the DB version state was read outside a tenant context" })) }
    let st = states.get(key)
    if (!st) {
        st = { passed: false, last: null, inflight: null, okWaiters: [], pollTimer: null, epoch: 0 }
        states.set(key, st)
    }
    return st
}

/** The version matched: releases WaitDbVersionOk waiters and stops polling */
const markPassed = (st: VersionState) => {
    st.passed = true
    if (st.pollTimer) {
        clearInterval(st.pollTimer)
        st.pollTimer = null
    }
    const waiters = st.okWaiters
    st.okWaiters = []
    waiters.forEach(resolve => resolve())
}

/**
 * Whether the current tenant's version matches, i.e. whether workers and periodic tasks may run that tenant's work.
 * Checks again if not yet passed (within RECHECK_MS, the previous result). Returns true when it cannot be checked (no connection),
 * like DbVersionGateway: a DB that cannot be reached surfaces as an error of each task.
 */
export const DbVersionReady = async (): Promise<boolean> => {
    if (stateOf().passed) { return true }
    const check = await CurrentDbVersionCheck()
    return !check || check.status === "ok"
}

/** Resets the current tenant's check (after changing the connection) */
export const ResetDbVersionCheck = () => {
    const st = stateOf()
    st.passed = false
    st.last = null
    // The running check (for the previous connection) is not used. The next check starts fresh
    st.epoch++
    st.inflight = null
}

/**
 * Drops the current tenant's check state (for a tenant removed from servers.yaml on reload), so a different DB added back
 * under the same name does not reuse the old match. Also stops the polling; waiting startup work is not released,
 * so work of a removed tenant never runs.
 */
export const ForgetDbVersionState = () => {
    const key = CurrentTenant()
    if (!key) { return }
    const st = states.get(key)
    if (st?.pollTimer) { clearInterval(st.pollTimer) }
    states.delete(key)
}

/** Records a check result. If the connection changed during the check (ResetDbVersionCheck), the old DB's result never counts as a match */
const recordCheck = (st: VersionState, epoch: number, check: DbVersionCheck | null) => {
    if (st.epoch !== epoch) { return }
    st.last = { at: Date.now(), check }
    if (check?.status === "ok") { markPassed(st) }
}

/**
 * Records the current tenant's version read by another path as this check's result too (the status check reads the version on
 * its own connection, probeDb in status.ts), so a match seen by the status check also lifts the 503.
 * A null result (could not check) is not recorded and does not clear the previous result. Pass read from the point where
 * the connection is taken: epoch is read before read(), so a connection change in between never makes the old DB's version
 * count for the new DB.
 */
export const ObserveDbVersionCheck = async (read: () => Promise<DbVersionCheck | null>): Promise<DbVersionCheck | null> => {
    const st = stateOf()
    const epoch = st.epoch
    const check = await read()
    if (check) { recordCheck(st, epoch, check) }
    return check
}

/** Checks the current tenant's version (within RECHECK_MS, the previous result). null when it cannot be checked */
export const CurrentDbVersionCheck = async (): Promise<DbVersionCheck | null> => {
    const st = stateOf()
    if (st.last && Date.now() - st.last.at < RECHECK_MS) { return st.last.check }
    // Concurrent requests share a single running check
    if (st.inflight) { return st.inflight }
    const epoch = st.epoch
    const inflight: Promise<DbVersionCheck | null> = (async () => {
        let check: DbVersionCheck | null = null
        try {
            check = await CheckDbVersion()
        } catch (e) {
            console.warn("[DB_VERSION]", "check failed", CurrentTenant() ?? "-", (e as Error)?.message ?? e)
        }
        recordCheck(st, epoch, check)
        return check
    })().finally(() => { if (st.inflight === inflight) { st.inflight = null } })
    st.inflight = inflight
    return inflight
}

/**
 * Waits until the current tenant's version matches. Used to start background work (worker, periodic tasks) only after the version
 * matches when it did not at startup (a split setup does not upgrade at startup, so every upgrade goes through here without a restart).
 * Checks every RECHECK_MS and returns early if a request check (DbVersionGateway) matches first. The timer is unref'd,
 * so it alone does not keep the process alive, and it inherits the caller's tenant context (AsyncLocalStorage).
 */
export const WaitDbVersionOk = (): Promise<void> => {
    const st = stateOf()
    if (st.passed) { return Promise.resolve() }
    return new Promise(resolve => {
        st.okWaiters.push(resolve)
        if (!st.pollTimer) {
            st.pollTimer = setInterval(() => { void CurrentDbVersionCheck() }, RECHECK_MS)
            st.pollTimer.unref()
        }
    })
}

const DbVersionGateway = async (req: Request, res: Response, next: NextFunction) => {
    if (stateOf().passed) { return next() }
    // GET /connection passes even on a mismatch: it only returns the connection user and schema names and touches no kazamap table,
    // and the API takes the schema names from here (otherwise it would fall back to the env names during the 503).
    // A default tenant without settings (waiting for /setup) gets 503 from SetupGateway first.
    // Tenant endpoints (/v1/:tenant; req.path is the part after the tenant) use the same check, with the settings from the current set:
    // reading db.yaml directly would let tenants pass unchecked in a process without db.yaml.
    if (req.path.startsWith("/setup") || req.path.replace(/\/+$/, "") === "/connection" || !ValidConfig()) { return next() }

    const check = await CurrentDbVersionCheck()
    if (!check || check.status === "ok") { return next() }

    return res.status(503).json({
        result: false,
        rows: [],
        position: "DB_VERSION_GATEWAY",
        reason: BLOCK_REASONS[check.status],
        // su_user_upgrade: outdated in a split setup (not upgraded at startup; an administrator upgrades with the --su-user CLI).
        // It only changes the guidance on screen and never exposes the role name.
        // system: the migrate line that did not match (v0, v1, ..., server). An outdated server line is only upgraded by an
        // administrator's kazamap-tile migrate --server (same flag as su_user_upgrade).
        // tenant_setup: the tenant's tile-server schema does not exist yet (an administrator runs kazamap-tile tenant setup <tenant>;
        // the default tenant uses the web UI setup)
        message: {
            db: check.db, api: check.api, system: check.system,
            ...(check.status === "outdated" && (OwnerModeRole() || check.system === SERVER_SYSTEM) ? { su_user_upgrade: true } : {}),
            ...(check.status === "uninitialized" && CurrentTenant() !== DEFAULT_TENANT ? { tenant_setup: true } : {}),
        },
    })
}

export default DbVersionGateway
