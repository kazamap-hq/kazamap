import _ from "ansuko"
import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import path from "node:path"
import { AnyObject } from "kazamap-shared/types"
import { Peek as PeekConfig } from "kazamap-shared/helpers/config"
import { IsSecretMark, MaskSecrets, RestoreSecrets, SECRET_RULES, type SecretSection } from "kazamap-shared/setup/secrets"

// The current settings (GET /setup/current) and restoring secrets that come back as marks (PUT /setup, the check before saving).
// Values have the same shape as the setup values (the POST /setup body): redis.yaml's username and db become user and database,
// and app.yaml's mail, ai and error_report become their own sections. What is read is the file's current contents
// (PeekConfig; redis shows the written value even though it only takes effect after a restart).
// ${ENV} is not expanded (shown as written in the file).

/** Files whose revision is tracked (the ones GET /setup/current reads) */
const REVISION_KEYS = ["app", "auth", "redis", "db"]

/**
 * SECURITY (secrets): revision of the current config files (returned by GET /setup/current and sent back by a PUT /setup with marks).
 * Built from the files' mtime, size and ino, not their contents, so it gives no hint about secrets. Put replaces files by rename,
 * so any write changes it.
 * Marks point at the current value by their original path (webhooks by index). If another save reorders things after the read,
 * a mark would attach another destination's secret; the revision check rejects that case.
 * When changing: any write to these files must change the revision.
 */
export const ConfigRevision = (): string => {
    const stamps = REVISION_KEYS.map(key => {
        try {
            const s = statSync(path.resolve(process.env.CONFIG_DIR!, `${key}.yaml`))
            return [key, s.mtimeMs, s.size, s.ino]
        } catch {
            return [key, null]
        }
    })
    return createHash("sha256").update(JSON.stringify(stamps)).digest("hex").slice(0, 16)
}

/** Whether the body has a mark anywhere */
const hasMark = (v: unknown): boolean =>
    IsSecretMark(v) || (_.isObject(v) && Object.values(v as AnyObject).some(hasMark))

/** SECURITY (secrets): the current settings before masking. Only for use inside the API; responses use CurrentSetupValues. */
export const ReadSetupValues = (): Record<SecretSection, AnyObject> => {
    const app = PeekConfig<AnyObject>("app") || {}
    const redis = PeekConfig<AnyObject>("redis") || {}
    const { username, db, ...restRedis } = redis
    return {
        db: PeekConfig<AnyObject>("db") || {},
        redis: _.isEmpty(redis) ? {} : _.omitBy({ ...restRedis, user: username, database: db }, _.isUndefined),
        auth: PeekConfig<AnyObject>("auth") || {},
        app: _.omit(app, ["mail", "ai", "error_report"]),
        mail: (_.isPlainObject(app.mail) ? app.mail : {}) as AnyObject,
        ai: (_.isPlainObject(app.ai) ? app.ai : {}) as AnyObject,
        error_report: (_.isPlainObject(app.error_report) ? app.error_report : {}) as AnyObject,
    }
}

/** The values of GET /setup/current. Secrets are replaced with marks ({ $secret: path }). */
export const CurrentSetupValues = (): Record<SecretSection, AnyObject> =>
    _.mapValues(ReadSetupValues(), (value, section) => MaskSecrets(section as SecretSection, value))

const isSecretSection = (key: string): key is SecretSection => _.has(SECRET_RULES, key)

/**
 * SECURITY (secrets): restores the marks in each section of the body (same shape as POST /setup) to the current values.
 * A section with a mark that cannot be restored gets an error code (SECRET_REENTER_REQUIRED).
 * A body without marks passes as is (so bodies before setup pass too). The body is not modified (returns a copy).
 * When restorable is false, marks are not restored and are errors (before setup: the connection test is open to guests,
 * and must not become a way to try a partly written db.yaml's password with another user).
 * When changing: keep restorable false for every path a guest can reach.
 */
export const RestoreSetupSecrets = (config: AnyObject, restorable = true): { config: AnyObject, errors: AnyObject<string> } => {
    const current: Partial<Record<SecretSection, AnyObject>> = restorable ? ReadSetupValues() : {}
    const restored: AnyObject = { ...config }
    const errors: AnyObject<string> = {}
    for (const [key, value] of Object.entries(config)) {
        if (!isSecretSection(key) || _.isNil(value)) { continue }
        const result = RestoreSecrets(key, value, current[key])
        if (result.errors.length) {
            // Only the location goes to the log (never the value)
            console.warn("SETUP", "secret marks could not be restored", key, result.errors)
            errors[key] = "SECRET_REENTER_REQUIRED"
            continue
        }
        restored[key] = result.value
    }
    return { config: restored, errors }
}

/**
 * SECURITY (secrets): restores the marks in a PUT /setup body. With marks, revision (from GET /setup/current) must equal the current
 * revision, otherwise every marked section fails with CONFIG_CHANGED (the client must read again). Errors are per marked section.
 */
export const RestoreSetupSecretsAt = (config: AnyObject, revision: unknown): { config: AnyObject, errors: AnyObject<string> } => {
    const marked = Object.keys(config).filter(key => isSecretSection(key) && hasMark(config[key]))
    if (marked.length && revision !== ConfigRevision()) {
        console.warn("SETUP", "config files were changed after they were read; secret marks are refused", marked)
        return { config, errors: Object.fromEntries(marked.map(key => [key, "CONFIG_CHANGED"])) }
    }
    return RestoreSetupSecrets(config)
}

/** Restores the marks of one section (bodies such as POST /setup/valid_auth). SECRET_REENTER_REQUIRED if it cannot (restorable as in RestoreSetupSecrets). */
export const RestoreSectionSecrets = (section: SecretSection, value: AnyObject, restorable = true): AnyObject | "SECRET_REENTER_REQUIRED" => {
    const { config, errors } = RestoreSetupSecrets({ [section]: value }, restorable)
    return errors[section] ? "SECRET_REENTER_REQUIRED" : config[section]
}
