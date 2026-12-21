import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import { Peek as PeekConfig } from "kazamap-shared/helpers/config"
import { Query } from "kazamap-shared/helpers/db"

// Audit records of config changes, written to both the API log and config_changes in kazamap's system schema.
// SECURITY (secrets, audit log): only who, when, which section and which keys changed are recorded. Values and secrets are never written
// (neither to the log nor to the table). When changing: never add values, passwords or role passwords to these records.
// Before and after are compared by file contents (if PUT /setup wrote only some sections, what was written is still recorded).

/** Files that are recorded (those PUT /setup can rewrite; mail is mail in app.yaml) */
export const AUDITED_CONFIG_KEYS = ["app", "auth", "redis"] as const
type AuditedKey = typeof AUDITED_CONFIG_KEYS[number]

export type ConfigSnapshot = Record<AuditedKey, AnyObject | false>

/** The current contents of the audited config files (false for a missing file) */
export const SnapshotConfigs = (): ConfigSnapshot =>
    Object.fromEntries(AUDITED_CONFIG_KEYS.map(key => [key, PeekConfig<AnyObject>(key)])) as ConfigSnapshot

/**
 * Keys that changed between before and after (dot-separated; objects are walked into, arrays and values count as one).
 * A file that did not exist or was removed counts as {}. When only one side is an object (cors: false -> { origin: [...] }), that path counts as one.
 */
export const ChangedKeys = (before: unknown, after: unknown, prefix = ""): string[] => {
    const b = prefix ? before : before || {}
    const a = prefix ? after : after || {}
    if (_.isPlainObject(b) && _.isPlainObject(a)) {
        return _.uniq([...Object.keys(b as AnyObject), ...Object.keys(a as AnyObject)])
            .sort()
            .flatMap(k => ChangedKeys((b as AnyObject)[k], (a as AnyObject)[k], prefix ? `${prefix}.${k}` : k))
    }
    return _.isEqual(b, a) ? [] : [prefix]
}

/**
 * After PUT /setup, records the sections that changed since the snapshot (SnapshotConfigs). Does nothing if nothing changed.
 * Failing to write the table does not undo the save (the log still has it).
 */
export const RecordSettingsChanges = async (userUid: string | null, before: ConfigSnapshot): Promise<void> => {
    const after = SnapshotConfigs()
    const changes = AUDITED_CONFIG_KEYS
        .map(section => ({ section, keys: ChangedKeys(before[section], after[section]) }))
        .filter(c => c.keys.length)
    if (!changes.length) { return }
    for (const { section, keys } of changes) {
        console.info("[CONFIG_AUDIT]", _.jsonStringify({ kind: "settings", user_uid: userUid, section, keys }))
    }
    try {
        await Query({
            text: `INSERT INTO $T{config_changes} (created_user_uid, kind, section, keys)
                   SELECT $1, 'settings', c.section, c.keys
                   FROM json_to_recordset($2::json) AS c(section text, keys text[])`,
            values: [userUid, _.jsonStringify(changes)],
        })
    } catch (e) {
        console.error("[CONFIG_AUDIT]", "failed to record config changes", e)
    }
}

/**
 * Records a change of the database connection. stage is started (to the old database, before the switch), done (to the new database,
 * after the switch) or failed (ended without switching; to the old database). Only the host, port, database and user before and after,
 * the case (same / outdated) and the names of the changed connection keys are written. Never passwords.
 * Failing to write does not stop the switch (the log still has it).
 */
export const RecordDbSwitch = async (stage: "started" | "done" | "failed", entry: {
    userUid: string | null
    dbCase: string | null
    keys: string[]
    before: AnyObject
    after: AnyObject
    reason?: string
}): Promise<void> => {
    console.info("[CONFIG_AUDIT]", _.jsonStringify({
        kind: "db_switch", stage, user_uid: entry.userUid, case: entry.dbCase, keys: entry.keys, before: entry.before, after: entry.after,
        ...(entry.reason ? { reason: entry.reason } : {}),
    }))
    try {
        await Query({
            text: `INSERT INTO $T{config_changes} (created_user_uid, kind, section, keys, db_case, db_stage, db_before, db_after)
                   VALUES ($1, 'db_switch', 'db', $2, $3, $4, $5::json, $6::json)`,
            values: [entry.userUid, entry.keys, entry.dbCase, stage, _.jsonStringify(entry.before), _.jsonStringify(entry.after)],
        })
    } catch (e) {
        console.error("[CONFIG_AUDIT]", "failed to record the db switch", stage, (e as Error)?.message)
    }
}

/**
 * Records a switch from simple to strict mode. kind is strict_switch and section is db. db_case is the database kind (builtin_unseparated /
 * builtin_separated / existing). stage is started (before the switch), done (after the switch) or failed (ended without switching).
 * keys are only the names of keys changed in db.yaml; before and after are only host, port, database and user. Never passwords or role passwords.
 * reason is the code of the failed step, and db_changed is set when the switch was rolled back while SQL already run on the database stayed;
 * both go to the log only. Failing to write does not stop the switch (the log still has it).
 */
export const RecordStrictSwitch = async (stage: "started" | "done" | "failed", entry: {
    userUid: string | null
    dbKind: string
    keys: string[]
    before: AnyObject
    after: AnyObject
    reason?: string
    dbChanged?: boolean
}): Promise<void> => {
    console.info("[CONFIG_AUDIT]", _.jsonStringify({
        kind: "strict_switch", stage, user_uid: entry.userUid, db_kind: entry.dbKind, keys: entry.keys, before: entry.before, after: entry.after,
        ...(entry.reason ? { reason: entry.reason } : {}), ...(entry.dbChanged ? { db_changed: true } : {}),
    }))
    try {
        await Query({
            text: `INSERT INTO $T{config_changes} (created_user_uid, kind, section, keys, db_case, db_stage, db_before, db_after)
                   VALUES ($1, 'strict_switch', 'db', $2, $3, $4, $5::json, $6::json)`,
            values: [entry.userUid, entry.keys, entry.dbKind, stage, _.jsonStringify(entry.before), _.jsonStringify(entry.after)],
        })
    } catch (e) {
        console.error("[CONFIG_AUDIT]", "failed to record the strict switch", stage, (e as Error)?.message)
    }
}
