import type pg from "pg"
import { AdvisoryLockArgs, Client, Query, RollbackAndRelease } from "kazamap-shared/helpers/db"

/**
 * Serializes, per uid, the work that copies the previous version of users (append-only) and adds a new one.
 * Versions are copied from the table's latest version within the same statement, but when two statements run at the same moment both
 * read the same old version, and the later writer silently reverts the earlier change (disabling, roles, grants and so on). Taking the
 * lock before the statement starts lets it read the earlier transaction's version (READ COMMITTED).
 * SECURITY (authorization): every path that copies the previous version and adds one (manager/users.ts, export_access.ts,
 * password_reset.ts, local_admin.ts, first_admin.ts) must go through this. INSERTs that create a row for a new uid (invitations,
 * automatic creation from the IdP) copy nothing and do not need it.
 */
export const LockUserVersion = async (uid: string, client: pg.PoolClient): Promise<void> => {
    const lock = AdvisoryLockArgs(`users:version:${uid}`)
    await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
}

/** Runs fn in a transaction holding LockUserVersion (COMMIT when fn returns; same shape as WithLocalAdminVersionLock in local_admin_mfa.ts) */
export const WithUserVersionLock = async <T>(uid: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
    const client: pg.PoolClient = await Client(true)
    try {
        await LockUserVersion(uid, client)
        const result = await fn(client)
        await Query({ text: "COMMIT" }, client)
        return result
    } finally {
        await RollbackAndRelease(client)
    }
}
