import "./dotenv_quiet"
import { parseArgs } from "node:util"
import type pg from "pg"
import { createInterface } from "node:readline/promises"
import { Job } from "bullmq"
import _ from "ansuko"
import clc from "cli-color"
import { Close as DBClose, DEFAULT_TENANT, GetClient, GetSystemRole, HasRenderConnection, RegisterTenant, RenderClient, RenderConnectionUser, RunInTenant } from "kazamap-shared/helpers/db"
import type { DBOptions } from "kazamap-shared/types"
import { SuPassword } from "kazamap-shared/helpers/su_password"
import { Client as RedisClient, Close as RedisClose, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createHash, randomBytes, X509Certificate } from "node:crypto"
import { isIP } from "node:net"
import path from "node:path"
import { CleanUpOldConfigKeys, ConfigSecretEncryption, DumpYaml, EncryptConfigFile, type EncryptConfigFileResult, Get as ConfigGet, ParseYaml, Peek as ConfigPeek, ReadYamlFile, RekeyConfigSecrets } from "kazamap-shared/helpers/config"
import { ConfigKeyringInfo, ConfigSecretError } from "kazamap-shared/helpers/config_secret"
import { BootstrapConfig } from "./manager/bootstrap_config"
import { ExpandDeep, LoadServers, LoginPasswordConflicts, PlanServersReload, ServedTenants, Tenant, TENANT_NAME_RE, TenantOf } from "./manager/servers"
import { CheckDbVersion, CheckDbVersionAt, DbVersionCheck, DbVersionFixCommand, GrantCurrentTenant, MigrateTenants, SetupCurrentTenant } from "./migrate"
import { CopySystemLedger, DbIdentityOf, ExecuteDropOld, LedgerRowCount, PlanDropOld, ReadSystemLedger, SameCluster, SameDatabase, type DbIdentity, type DropOldPlan, type OldRoleCandidate, type SystemLedger } from "./manager/move_old"
import { CloseQueue, JobQueues, TenantOfJob } from "./manager/queue"
import { CollectStatus, FormatPool, QueueReport, StatusReport, SystemReport, TaskReport, TaskReports } from "./manager/status"
import { GcBacklog } from "./manager/gc"
import { ClearControlRequest, ControlKind, ControlRequestDone, ControlRequest, ControlResult, ControlResults, DEFAULT_CONTROL_TIMEOUT_SEC, GetControlRequest, GetControlRequests, PutControlRequest, RESTART_LOCK_EXTRA_SEC, RestartLock, RestartProgress, ServersDigest } from "./manager/control"
import { TaskId } from "./manager/task"
import { ComposeServersYaml, PullServersYaml, PutSsmParameter, ServersSsmParameter, SsmParameterMetaOf, type SsmServers, type SsmServersParameter } from "./manager/servers_source"
import { CertFingerprint, CommonNameOf, DescribeCertificate, DnsNamesOf, FetchPgCertificate, IsSelfSigned, NormalizeFingerprint, type PgServerCertificate, VerifyPgTls } from "./manager/pg_tls"

/**
 * Admin CLI `kazamap-tile` of tile-server. Run it inside the container (docker exec, ECS Exec). It opens no HTTP endpoint.
 * It can also be called as kazamap tile ... from the kazamap command.
 *
 *   kazamap-tile config check [--file <servers.yaml>]   Checks servers.yaml and, per tenant, the connection, version, render user and Redis (changes nothing)
 *   kazamap-tile config rekey [--resume] [--yes]        Replaces the key of config secrets (the key file), rewrites db.yaml and redis.yaml with the new key, and deletes the old key that is no longer used.
 *                                                       --resume does not create a new key; it only encrypts plaintext secrets and ciphertexts of the old key with the current key, and cleans up the old key (to retry after a mid-way failure).
 *                                                       If there is no key yet, it creates one (e.g. after the key was lost and db.yaml was rewritten in plaintext).
 *                                                       When the key is passed through the env (KZ_CONFIG_KEY), only --resume can run (it rewrites ciphertexts of KZ_CONFIG_KEY_PREVIOUS with the current key).
 *   kazamap-tile tenant list                            Lists tenants and their status
 *   kazamap-tile tenant add <name> --host <host> --database <DB> --user <user> (--password <password> | --password-env <KZ_ENV_...>)
 *                    --system-schema <schema> [--port <number>] [--system-role <owner role>] [--auth key|none] [--role-mode switch|ignore] [--yes]
 *                                                       Appends a tenant to servers.yaml (the file). With auth: key it creates an api_key, shows it only once, and writes only its hash.
 *   kazamap-tile tenant setup <name> [--su-user <admin user>] [--su-password <password>]
 *                                                       Server migrate (schema, owner role, extensions) and version migrate. Creates the connection user and render user if missing,
 *                                                       with the passwords in servers.yaml, and grants the render user its privileges (cache schema, render_select).
 *   kazamap-tile tenant grant <name> --su-user <admin user> [--su-password <password>]
 *                                                       Only re-grants the render user's privileges (when users recreated tables or views and the GRANTs were lost).
 *   kazamap-tile tenant move <name> [--host <host>] [--port <number>] [--database <DB>] [--system-role <owner role>] [--ca <PEM file> | --ca-fingerprint <sha256>] [--servername <name>]
 *                    [--su-user <admin user>] [--su-password <password>] [--allow-missing-select] [--copy-system]
 *                    [--drop-old [--old-su-user <admin user of the old server>] [--old-su-password <password>]] [--no-reload] [--yes]
 *                                                       Changes the connection target. Fetches and shows the certificate and asks whether to trust it (no question with --ca or --ca-fingerprint),
 *                                                       prepares the new DB the same way as tenant setup, rewrites the block in servers.yaml, and runs reload.
 *                                                       With SSM, it rewrites the parameter holding that tenant (it does not write if it changed since it was read).
 *                                                       --copy-system copies the old DB's layer definitions and map styles (same version, and only when the destination is empty).
 *                                                       The old destination is left alone by default. --drop-old, after reload succeeds, drops the old DB's tile-server schemas
 *                                                       and this tenant's roles (you type the tenant name to confirm; --yes does not skip it).
 *   kazamap-tile migrate [--tenant <name> | --all] [--server] [--su-user <admin user>] [--su-password <password>]
 *                                                       Version upgrade (default is the default tenant = db.yaml. --server also does the server track, which needs an admin user).
 *   kazamap-tile status [--json]                        Runs the detailed status check once on the spot and shows it as a table. Each task's pool and the tiles being built come from the latest result stored in Redis.
 *   kazamap-tile queue list [<queue> [--tenant <name>] [--state <state>] [--limit <n>]]
 *                                                       Counts per queue. With a queue, lists its jobs (id, state, tenant, time, failure reason).
 *   kazamap-tile queue retry <queue> [<job id>] [--tenant <name>] [--yes]
 *                                                       Reruns failed jobs.
 *   kazamap-tile queue clean <queue> (--failed | --completed | --waiting | --all | --active) [--tenant <name>] [--yes]
 *                                                       Deletes jobs (even --all does not delete running ones; only --active does. The next run of a periodic task is never deleted).
 *   kazamap-tile reload [--at <time>] [--timeout <seconds>] [--force] | --cancel
 *                                                       Re-reads servers.yaml (processes are not replaced; tenants that did not change are not stopped). First runs the same check as config check,
 *                                                       and only if it passes, tells each task (through Redis). Waits for running jobs of tenants being removed or moved (default 600 seconds; --force does not wait).
 *   kazamap-tile restart [--at <time>] [--timeout <seconds>] [--force] | --cancel
 *                                                       Ends each task one at a time (docker or ECS brings it back). Waits for running jobs, and after the timeout (immediately with --force) returns them to the queue.
 *                                                       The task that ran the CLI goes last (it restarts after the other tasks' results are shown). One reservation per kind.
 *   kazamap-tile servers pull                           Writes the value of the SSM parameter (TILE_SERVER_SERVERS_SSM) to CONFIG_DIR/servers.yaml (docker-entrypoint.sh runs it before starting).
 *                                                       If the name ends with /, the parameters directly under it are joined in name order.
 *                                                       With SSM, commands that read servers.yaml (except queue and tenant add; tenant move fetches it by itself) fetch it again first.
 *
 * In development: npx tsx src/cli.ts ... (in tile-server/). The admin user's password comes from --su-password, PGPASSWORD, .pgpass, then a prompt, in that order (same as --su-user of migrate.ts).
 */

const USAGE = `Usage:
  kazamap-tile config check [--file <servers.yaml>]
  kazamap-tile config rekey [--resume] [--yes]
  kazamap-tile tenant list
  kazamap-tile tenant add <name> --host <host> --database <db> --user <user> (--password <password> | --password-env <KZ_ENV_…>)
                   --system-schema <schema> [--port <port>] [--system-role <owner role>] [--auth key|none] [--role-mode switch|ignore] [--yes]
  kazamap-tile tenant setup <name> [--su-user <admin user>] [--su-password <password>]
  kazamap-tile tenant grant <name> --su-user <admin user> [--su-password <password>]
  kazamap-tile tenant move <name> [--host <host>] [--port <port>] [--database <db>] [--system-role <owner role>] [--ca <PEM file> | --ca-fingerprint <sha256>] [--servername <name>]
                   [--su-user <admin user>] [--su-password <password>] [--allow-missing-select] [--copy-system]
                   [--drop-old [--old-su-user <admin user of the old server>] [--old-su-password <password>]] [--no-reload] [--yes]
  kazamap-tile migrate [--tenant <name> | --all] [--server] [--su-user <admin user>] [--su-password <password>]
  kazamap-tile status [--json]
  kazamap-tile queue list [<queue> [--tenant <name>] [--state <state>] [--limit <n>]]
  kazamap-tile queue retry <queue> [<job id>] [--tenant <name>] [--yes]
  kazamap-tile queue clean <queue> (--failed | --completed | --waiting | --all | --active) [--tenant <name>] [--yes]
  kazamap-tile reload [--at <time>] [--timeout <seconds>] [--force]
  kazamap-tile reload --cancel
  kazamap-tile restart [--at <time>] [--timeout <seconds>] [--force]
  kazamap-tile restart --cancel
  kazamap-tile servers pull

Guide: https://docs.kazamap.com/tile-server-multi-db/ (add a tenant: §5, move a tenant to another database: §7.6)`

class UsageError extends Error {}

const fail = (message: string): never => { throw new UsageError(message) }

/** Check result for one target (default or a tenant). */
interface TargetReport {
    name: string
    tenant?: Tenant
    /** A config error (servers.yaml), a failed connection, etc. If present there is a problem. */
    error?: string
    version?: DbVersionCheck
    fix?: string | null
    /** Render user: ok, the reason it cannot connect, or none (null). */
    render?: string | null
}

const errorText = (e: unknown): string => {
    const message = e instanceof Error ? e.message : String(e)
    try {
        const parsed = JSON.parse(message)
        return [parsed.reason, parsed.message].filter(Boolean).join(": ") || message
    } catch {
        return message
    }
}

/** Checks the connection, version and render user in the current tenant context (read-only). */
const inspectCurrent = async (name: string, tenant?: Tenant): Promise<TargetReport> => {
    const report: TargetReport = { name, tenant }
    try {
        report.version = await CheckDbVersion()
        report.fix = report.version.status === "ok" ? null : DbVersionFixCommand(report.version)
    } catch (e) {
        report.error = `cannot connect to the DB or read the version (${errorText(e)})`
        return report
    }
    if (HasRenderConnection()) {
        if (!RenderConnectionUser()) {
            report.render = "render has no user"
        } else {
            try {
                const c = await RenderClient()
                c.release()
                report.render = "ok"
            } catch (e) {
                report.render = `cannot connect (${errorText(e)})`
            }
        }
    } else {
        report.render = null
    }
    return report
}

/** Checks default (if db.yaml exists) and each tenant of servers.yaml. A tenant with a config error is not connected to. */
const inspectAll = async (): Promise<TargetReport[]> => {
    const reports: TargetReport[] = []
    if (ConfigGet("db")) { reports.push(await RunInTenant(DEFAULT_TENANT, () => inspectCurrent(DEFAULT_TENANT))) }
    for (const tenant of LoadServers().values()) {
        reports.push(tenant.error
            ? { name: tenant.name, tenant, error: `error in servers.yaml (${tenant.error})` }
            : await RunInTenant(tenant.name, () => inspectCurrent(tenant.name, tenant)))
    }
    return reports
}

const hasProblem = (r: TargetReport): boolean =>
    !!r.error || (!!r.version && r.version.status !== "ok") || (!!r.render && r.render !== "ok")

const describe = (r: TargetReport): string[] => {
    const head = r.name === DEFAULT_TENANT ? "default (db.yaml, v0 URLs)" : `${r.name} (/v1/${r.name}/)`
    const lines = [`${hasProblem(r) ? clc.red("NG") : clc.green("OK")} ${head}`]
    if (r.tenant && !r.tenant.error) {
        lines.push(`   target ${r.tenant.target}, auth=${r.tenant.auth}, role_mode=${r.tenant.roleMode}${r.tenant.apiKeySha256 ? ", api_key set" : ""}`)
    }
    if (r.error) { lines.push(`   ${r.error}`) }
    if (r.version) {
        const v = r.version
        lines.push(`   version ${v.status === "ok" ? "ok" : `${v.status} (system ${v.system ?? "-"}, DB ${v.db ?? "none"}, tile-server ${v.api ?? "none"})`}`)
        if (r.fix) { lines.push(`   to run: ${r.fix}`) }
    }
    if (r.render !== undefined) { lines.push(`   render user ${r.render ?? "none (user SQL runs as the connection user / pg_role)"}`) }
    return lines
}

/** PINGs Redis (gives up after 5 seconds). Null if there is no redis.yaml. */
const checkRedis = async (): Promise<string | null> => {
    if (!RedisValidConfig()) { return null }
    try {
        const client = await RedisClient()
        const pong = await Promise.race([
            client.ping(),
            new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("timeout (5s)")), 5000).unref()),
        ])
        return pong === "PONG" ? "ok" : `PING returned ${pong}`
    } catch (e) {
        return `cannot connect (${errorText(e)})`
    }
}

const configCheck = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({ args, options: { file: { type: "string" } }, strict: true, allowPositionals: true })
    if (!_.isEmpty(positionals)) { fail(`unknown arguments: ${positionals.join(" ")}`) }
    let raw: unknown
    if (values.file) {
        raw = ReadYamlFile(values.file, "servers")
        if (raw === false) {
            console.error(clc.red("[CONFIG]"), `cannot read ${values.file} (missing, empty, or invalid YAML)`)
            return 1
        }
    }
    // The check logs ([SERVERS], [SECURITY]) are printed as is (the same as at startup)
    LoadServers(values.file ? { raw } : {})
    const reports = await inspectAll()
    if (_.isEmpty(reports)) { console.log(clc.yellow("neither db.yaml nor any servers.yaml tenant exists")) }
    for (const r of reports) { console.log(describe(r).join("\n")) }
    // Tenants that wrote the same role of the same cluster with different passwords (tenant setup stops on this). It only warns and does not change the exit code
    for (const name of ServedTenants()) {
        for (const c of LoginPasswordConflicts(name)) {
            console.log(`${clc.yellow("!!")} ${name}: ${c.role} is also used by ${c.tenants.join(", ")} with a different password (tenant setup stops; use a different user per tenant)`)
        }
    }
    const redis = await checkRedis()
    console.log(`${redis === null ? clc.yellow("--") : redis === "ok" ? clc.green("OK") : clc.red("NG")} Redis ${redis ?? "no redis.yaml (tile-server creates it from REDIS_URL at startup)"}`)
    return reports.some(hasProblem) || (redis !== null && redis !== "ok") ? 1 : 0
}

const tenantList = async (args: string[]): Promise<number> => {
    if (!_.isEmpty(args)) { fail(`unknown arguments: ${args.join(" ")}`) }
    LoadServers({ quiet: true })
    const reports = await inspectAll()
    if (_.isEmpty(reports)) { console.log(clc.yellow("neither db.yaml nor any servers.yaml tenant exists")) }
    for (const r of reports) { console.log(describe(r).join("\n")) }
    return 0
}

const suOptions = { "su-user": { type: "string" }, "su-password": { type: "string" } } as const

/**
 * Writes servers.yaml (the file) for tenant add and tenant move. It writes only after taking the lock (creating servers.yaml.lock with wx). If the file was changed by another command
 * or a manual edit after it was read (including while waiting for confirmation input or tenant move preparation), it does not write. The previous file goes to .bak.
 * read is the contents when it was read; notDone is how to say it was not written (e.g. "not adding the tenant"). Returns true if written.
 */
const writeServersYaml = (yamlPath: string, read: string, next: string, label: string, notDone: string): boolean => {
    const tmpPath = `${yamlPath}.${process.pid}.tmp`
    const lockPath = `${yamlPath}.lock`
    let locked = false
    try {
        writeFileSync(lockPath, String(process.pid), { flag: "wx", mode: 0o600 })
        locked = true
        const now = existsSync(yamlPath) ? readFileSync(yamlPath, "utf-8") : ""
        if (now !== read) {
            console.error(clc.red(label), `servers.yaml was changed after it was read; ${notDone}. Run it again`)
            return false
        }
        if (existsSync(yamlPath)) { copyFileSync(yamlPath, `${yamlPath}.bak`) }
        writeFileSync(tmpPath, next, { encoding: "utf-8", mode: 0o600 })
        renameSync(tmpPath, yamlPath)
        return true
    } catch (e) {
        if (!locked && (e as NodeJS.ErrnoException)?.code === "EEXIST") {
            console.error(clc.red(label), `another tenant add or tenant move is writing servers.yaml (${lockPath} exists); ${notDone}. If none is running, remove that file and run it again`)
            return false
        }
        rmSync(tmpPath, { force: true })
        console.error(clc.red(`${label} failed`), errorText(e))
        return false
    } finally {
        if (locked) { rmSync(lockPath, { force: true }) }
    }
}

/**
 * SECURITY (key issuance): `tenant add` appends a tenant to CONFIG_DIR/servers.yaml (the file). It runs the same check as startup before writing and does not write if there is an error.
 * It appends at the end (keeping the other tenants' formatting and comments). The previous file goes to .bak. With auth: key it creates an api_key (32 random bytes), shows it only once,
 * and writes only its SHA-256. The DB password is plaintext or ${KZ_ENV_...}. The connection and version are not checked (the following tenant setup and reload check them).
 */
const tenantAdd = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({
        args,
        options: {
            host: { type: "string" }, port: { type: "string" }, database: { type: "string" }, user: { type: "string" },
            password: { type: "string" }, "password-env": { type: "string" }, "system-schema": { type: "string" }, "system-role": { type: "string" },
            auth: { type: "string" }, "role-mode": { type: "string" }, yes: { type: "boolean" },
        },
        strict: true, allowPositionals: true,
    })
    if (positionals.length !== 1) { fail("specify exactly one tenant name") }
    const name = positionals[0]
    if (name === DEFAULT_TENANT || !TENANT_NAME_RE.test(name)) { fail(`tenant name must match ${TENANT_NAME_RE} and must not be default`) }
    for (const k of ["host", "database", "user", "system-schema"] as const) {
        if (!_.trim(values[k])) { fail(`--${k} is required`) }
    }
    if ((values.password === undefined) === (values["password-env"] === undefined)) { fail("specify exactly one of --password or --password-env") }
    if (values["password-env"] !== undefined && !/^KZ_ENV_[A-Za-z0-9_]+$/.test(values["password-env"])) { fail("--password-env must be an environment variable name starting with KZ_ENV_") }
    const port = values.port === undefined ? undefined : Number(values.port)
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) { fail("--port must be an integer between 1 and 65535") }
    const auth = values.auth ?? "key"
    if (!["key", "none"].includes(auth)) { fail("--auth must be key or none") }
    if (values["role-mode"] !== undefined && !["switch", "ignore"].includes(values["role-mode"])) { fail("--role-mode must be switch or ignore") }

    // With SSM the file is only a copy, so an appended tenant disappears at the next fetch (whoever owns the SSM value changes it with aws ssm put-parameter or similar)
    if (ServersSsmParameter()) { fail(`servers.yaml is read from SSM parameter ${ServersSsmParameter()}. tenant add works only with a file (update the SSM value and run reload)`) }
    const yamlPath = path.resolve(process.env.CONFIG_DIR ?? "", "servers.yaml")
    const text = existsSync(yamlPath) ? readFileSync(yamlPath, "utf-8") : ""
    const current = text.trim() ? ParseYaml(text) : {}
    // A file of only comments means "no tenants" (ParseYaml returns false). Anything else that cannot be parsed is an error
    if (current === false && !text.split("\n").every(l => /^\s*(#.*)?$/.test(l))) {
        console.error(clc.red("[tenant add]"), "cannot read servers.yaml (invalid YAML); not adding the tenant")
        return 1
    }
    const existing = (current || {}) as Record<string, unknown>
    if (!_.isPlainObject(existing)) { fail("servers.yaml is not a mapping of tenant names") }
    if (_.has(existing, name)) { fail(`tenant ${name} already exists in servers.yaml`) }

    const apiKey = auth === "key" ? randomBytes(32).toString("base64url") : null
    const entry: Record<string, unknown> = {
        db: _.omitBy({
            host: values.host, port, database: values.database, user: values.user,
            password: values["password-env"] !== undefined ? `\${${values["password-env"]}}` : values.password,
            system_schema: values["system-schema"], system_role: values["system-role"],
        }, _.isUndefined),
        ...(auth === "none" ? { auth: "none" } : {}),
        ...(values["role-mode"] !== undefined ? { role_mode: values["role-mode"] } : {}),
        ...(apiKey ? { api_key_sha256: createHash("sha256").update(apiKey).digest("hex") } : {}),
    }
    // The same check as startup (only the added tenant's errors are looked at; errors of other tenants belong to the current file)
    const plan = PlanServersReload({ ...existing, [name]: entry })
    const problems = plan.errors.filter(e => e.startsWith(`tenant "${name}"`))
    if (!_.isEmpty(problems)) {
        for (const p of problems) { console.error(clc.red("[tenant add]"), p) }
        console.error(clc.red("[tenant add]"), "not adding the tenant")
        return 1
    }

    // Append at the end (rewrite the file when there are no tenants: empty, {} or only comments)
    const block = DumpYaml({ [name]: entry })
    const next = _.isEmpty(existing) ? block : `${text}${text.endsWith("\n") ? "" : "\n"}${block}`
    if (!_.isEqual(ParseYaml(next), { ...existing, [name]: entry })) {
        console.error(clc.red("[tenant add]"), "servers.yaml cannot be appended to (flow style, etc.); not adding the tenant. Edit it by hand")
        return 1
    }
    const shown = _.cloneDeep(entry) as { db: Record<string, unknown> }
    if (values.password !== undefined) { shown.db.password = "(as entered)" }
    if (!await confirm(`Adding to servers.yaml:\n${DumpYaml({ [name]: shown }).trimEnd()}`, values.yes)) {
        console.log("[tenant add] cancelled")
        return 1
    }
    if (!writeServersYaml(yamlPath, text, next, "[tenant add]", "not adding the tenant")) { return 1 }
    audit({ command: "tenant add", tenant: name, auth, role_mode: values["role-mode"] ?? "switch" })
    console.log(clc.green("[tenant add] done"), `added tenant ${name} to servers.yaml${existsSync(`${yamlPath}.bak`) ? " (previous file saved as servers.yaml.bak)" : ""}`)
    if (apiKey) { console.log(`api_key (shown only this once; servers.yaml stores only its hash): ${apiKey}`) }
    console.log(`Next: kazamap-tile tenant setup ${name} --su-user <admin user>  →  kazamap-tile reload`)
    return 0
}

const tenantSetup = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({ args, options: suOptions, strict: true, allowPositionals: true })
    if (positionals.length !== 1) { fail("specify exactly one tenant name") }
    const name = positionals[0]
    if (values["su-password"] !== undefined && values["su-user"] === undefined) { fail("--su-password requires --su-user") }
    if (values["su-user"] !== undefined && !values["su-user"].trim()) { fail("--su-user needs an admin user name") }
    if (name === DEFAULT_TENANT) { fail("default (db.yaml) is set up via the webui setup (POST /setup) or node migrate.js --su-user") }
    BootstrapConfig({ redis: false })
    LoadServers({ quiet: true })
    const tenant = TenantOf(name)
    if (!tenant) { fail(`tenant ${name} not found in servers.yaml`) }
    if (tenant!.error) {
        console.error(clc.red("[Setup] failed"), `tenant ${name} in servers.yaml has an error: ${tenant!.error}`)
        return 1
    }
    try {
        const after = await RunInTenant(name, () => SetupCurrentTenant({ suUser: values["su-user"], suPassword: values["su-password"] }))
        if (after.status !== "ok") {
            console.error(clc.red("[Setup]"), `version mismatch (${after.status}, system ${after.system ?? "-"})`)
            return 1
        }
        console.log(clc.green("[Setup] done"), `tenant ${name} is ready to serve (running tile-servers recheck the version within 10 s)`)
        return 0
    } catch (e) {
        console.error(clc.red("[Setup] failed"), `${name}: ${e instanceof Error ? e.message : String(e)}`)
        return 1
    }
}

const tenantGrant = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({ args, options: suOptions, strict: true, allowPositionals: true })
    if (positionals.length !== 1) { fail("specify exactly one tenant name") }
    const name = positionals[0]
    if (!values["su-user"]?.trim()) { fail("--su-user <admin user> is required") }
    if (name === DEFAULT_TENANT) { fail("tenant grant is for servers.yaml tenants") }
    BootstrapConfig({ redis: false })
    LoadServers({ quiet: true })
    const tenant = TenantOf(name)
    if (!tenant) { fail(`tenant ${name} not found in servers.yaml`) }
    if (tenant!.error) {
        console.error(clc.red("[Grant] failed"), `tenant ${name} in servers.yaml has an error: ${tenant!.error}`)
        return 1
    }
    try {
        await RunInTenant(name, () => GrantCurrentTenant({ suUser: values["su-user"]!, suPassword: values["su-password"] }))
        console.log(clc.green("[Grant] done"), `tenant ${name}`)
        return 0
    } catch (e) {
        console.error(clc.red("[Grant] failed"), `${name}: ${e instanceof Error ? e.message : String(e)}`)
        return 1
    }
}

const migrate = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({
        args,
        options: { ...suOptions, tenant: { type: "string" }, all: { type: "boolean" }, server: { type: "boolean" } },
        strict: true, allowPositionals: true,
    })
    if (!_.isEmpty(positionals)) { fail(`unknown arguments: ${positionals.join(" ")}`) }
    if (values.tenant !== undefined && values.all) { fail("--tenant and --all cannot be used together") }
    if (values["su-password"] !== undefined && values["su-user"] === undefined) { fail("--su-password requires --su-user") }
    if (values["su-user"] !== undefined && !values["su-user"].trim()) { fail("--su-user needs an admin user name") }
    BootstrapConfig({ redis: false })
    LoadServers({ quiet: true })
    const hasDefault = !!ConfigGet("db")
    let targets: string[]
    if (values.all) {
        targets = [...(hasDefault ? [DEFAULT_TENANT] : []), ...ServedTenants()]
    } else if (values.tenant !== undefined && values.tenant !== DEFAULT_TENANT) {
        const tenant = TenantOf(values.tenant)
        if (!tenant) { fail(`tenant ${values.tenant} not found in servers.yaml`) }
        if (tenant!.error) {
            console.error(clc.red("[Migrate] failed"), `tenant ${values.tenant} in servers.yaml has an error: ${tenant!.error}`)
            return 1
        }
        targets = [values.tenant]
    } else {
        targets = hasDefault ? [DEFAULT_TENANT] : []
    }
    if (_.isEmpty(targets)) {
        console.error(clc.red("[Migrate] failed"), "nothing to migrate (neither db.yaml nor any servers.yaml tenant exists)")
        return 1
    }
    // SECURITY (credentials): with --all, one password (--su-password, PGPASSWORD) is not used (if tenants have different DB owners, one admin user's
    // password would reach another tenant's server). Regardless of the number of hosts, only .pgpass or a prompt (both per host) are used.
    if (values.all && values["su-user"] !== undefined && (values["su-password"] !== undefined || process.env.PGPASSWORD !== undefined)) {
        fail("--su-password and PGPASSWORD cannot be used with --all (the same password would be sent to every tenant's host). Put it in ~/.pgpass or enter it at the prompt")
    }
    return await MigrateTenants(targets, { suUser: values["su-user"], suPassword: values["su-password"], server: values.server }) ? 0 : 1
}

// ---- status ----

/** Display width (full-width characters count as 2, to align the table columns). */
const widthOf = (s: string): number => [...s].reduce((n, c) => n + (c.codePointAt(0)! > 0xff ? 2 : 1), 0)
const pad = (v: unknown, n: number): string => { const s = String(v ?? "-"); return s + " ".repeat(Math.max(0, n - widthOf(s))) }
const padL = (v: unknown, n: number): string => { const s = String(v ?? "-"); return " ".repeat(Math.max(0, n - widthOf(s))) + s }
const ago = (iso: string | null | undefined): string => iso ? `${Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))} s ago` : "-"

const QUEUE_COLUMNS: [keyof QueueReport, string][] = [
    ["waiting", "waiting"], ["active", "active"], ["delayed", "delayed"], ["prioritized", "prioritized"], ["paused", "paused"], ["failed", "failed"], ["completed", "completed"],
]

const describeQueues = (queues: Record<string, QueueReport> | null): string[] => {
    if (!queues) { return [clc.yellow("queues: cannot reach Redis (cannot read counts)")] }
    const lines = [`${pad("queue", 16)}${QUEUE_COLUMNS.map(([, h]) => padL(h, 11)).join("")}  oldest waiting`]
    for (const [name, q] of Object.entries(queues)) {
        const oldest = q.oldest_waiting_sec === null ? "-" : `${q.oldest_waiting_sec} s${q.stalled ? clc.red(" (stalled)") : ""}`
        lines.push(`${pad(name, 16)}${QUEUE_COLUMNS.map(([k]) => padL(q[k], 11)).join("")}  ${oldest}`)
    }
    return lines
}

/** Reservations and lock of reload and restart (null if Redis cannot be reached). */
interface ControlView { requests: ControlRequest[], lock: Awaited<ReturnType<typeof RestartLock>> }

const describeResult = (r: ControlResult | null): string => {
    if (!r) { return "none" }
    const label: Record<ControlResult["result"], string> = {
        applied: "applied", unchanged: "unchanged", check_failed: clc.red("check failed (not applied)"), failed: clc.red("failed"),
        cancelled: "cancelled", restarting: "restarting",
    }
    const changes = r.changes ? _.compact(([["added", "add"], ["removed", "remove"], ["retargeted", "retarget"], ["reconnected", "reconnect"], ["retagged", "change auth"]] as const)
        .map(([k, l]) => _.isEmpty(r.changes![k]) ? "" : `${l} ${r.changes![k].join(",")}`)).join("; ") : ""
    return `${r.kind} ${r.id.slice(0, 8)} ${label[r.result]} ${r.at}${changes ? ` (${changes})` : ""}${r.detail ? `: ${r.detail}` : ""}`
        + `${r.timed_out ? ", wait limit exceeded" : ""}${r.released_jobs ? `, released jobs ${r.released_jobs}` : ""}`
}

const mib = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MiB`

/** One line about the process and the host. */
const describeSystem = (sys: SystemReport): string => {
    const m = sys.memory
    const loop = sys.event_loop ? `, event loop p99 ${sys.event_loop.p99_ms} ms max ${sys.event_loop.max_ms} ms` : ""
    const c = sys.tile_cache
    const cache = c.files === null || c.bytes === null ? "scanning" : `${c.files} files ${mib(c.bytes)} / ${mib(c.max_bytes)}`
    return `cpu ${sys.cpu.process_pct}% of a core (${sys.cpu.cores} cores, load ${sys.cpu.load_avg.join(" ")}), rss ${mib(m.rss_bytes)}${m.limit_bytes ? ` / limit ${mib(m.limit_bytes)}` : ""}, heap ${mib(m.heap_used_bytes)}/${mib(m.heap_total_bytes)}${loop}, tile cache ${cache}`
}

/** One line about the GC backlog (due means left over past the time it may be deleted). */
const describeGc = (g: GcBacklog): string => {
    const l = g.layers, q = g.generations, d = g.drops
    return `gc counted ${ago(g.checked_at)}: layers ${l.active} (auto ${l.auto}, idle ${l.auto_idle}), deleted ${l.deleted} (due ${l.deleted_due}), `
        + `generations active ${q.active} building ${q.building} stale ${q.stale} (due ${q.stale_due}), drops ${d.pending} (due ${d.due}), `
        + `cache schema ${g.cache_schema.tables} tables ${mib(g.cache_schema.bytes)}`
}

const describeStatus = (r: StatusReport, tasks: TaskReport[] | null, control: ControlView | null = null): string[] => {
    const color = r.status === "ok" ? clc.green : r.status === "down" ? clc.red : clc.yellow
    const lines = [`overall ${color(r.status)}`, ...r.problems.map(p => `  - ${p}`)]
    lines.push(`${r.redis === null ? clc.yellow("--") : r.redis.ok ? clc.green("OK") : clc.red("NG")} Redis ${r.redis === null ? "no redis.yaml" : r.redis.ok ? `${r.redis.latency_ms} ms` : `unreachable (${r.redis.error})`}`)
    for (const [name, t] of Object.entries(r.tenants)) {
        const head = name === DEFAULT_TENANT ? "default (db.yaml, v0 URLs)" : `${name} (/v1/${name}/)`
        const mark = t.state === "setup_required" ? clc.yellow("--") : t.ok ? clc.green("OK") : clc.red("NG")
        const db = t.db ? t.db.ok ? `DB ${t.db.latency_ms} ms` : `DB unreachable (${t.db.error})` : ""
        const version = t.version ? `version ${t.version.status === "ok" ? "ok" : `${t.version.status} (system ${t.version.system ?? "-"}, DB ${t.version.db ?? "none"}, tile-server ${t.version.api ?? "none"})`}` : ""
        lines.push(`${mark} ${head} ${_.compact([`auth=${t.auth}`, t.state === "ok" ? "" : t.state, db, version]).join(", ")}`)
        if (t.gc) { lines.push(`    ${describeGc(t.gc)}`) }
    }
    lines.push(...describeQueues(r.queues))
    for (const q of control?.requests ?? []) {
        lines.push(`scheduled ${q.kind} ${q.id.slice(0, 8)}: ${q.at}, wait limit ${q.timeout_sec} s${q.force ? ", --force" : ""}${q.last_task ? `, last: ${q.last_task}` : ""} (to cancel: kazamap-tile ${q.kind} --cancel)`)
    }
    if (control?.lock) { lines.push(`restarting ${control.lock.task} (since ${control.lock.at}; cleared when it is back up)`) }
    if (tasks === null) {
        lines.push(clc.yellow("tasks: cannot reach Redis (cannot read the latest result of each task)"))
    } else if (_.isEmpty(tasks)) {
        lines.push(clc.yellow("tasks: no tile-server has posted results to Redis (stopped, or not checked yet)"))
    } else {
        lines.push("tasks (latest check of each tile-server; pools are total/max, idle, wait)")
        for (const t of tasks) {
            lines.push(`  ${t.task} mode=${t.mode} version ${t.server_version ?? "-"} started ${t.started_at} checked ${ago(t.checked_at)} ${t.status}`)
            if (t.control) {
                const now = t.control.state === "idle" ? "" : `now ${t.control.state} (${t.control.request?.kind} ${t.control.request?.id.slice(0, 8)}), `
                const waiting = (t.control.scheduled ?? []).filter(q => q.id !== t.control.request?.id).map(q => `${q.kind} ${q.id.slice(0, 8)} ${q.at}`)
                lines.push(`    reload/restart: ${now}${_.isEmpty(waiting) ? "" : `next ${waiting.join(", ")}, `}last ${describeResult(t.control.last)}`)
            }
            if (t.system) { lines.push(`    ${describeSystem(t.system)}`) }
            for (const [name, l] of Object.entries(t.tenants)) {
                const f = l.periodic_failure
                const recovered = f?.last_success_at && f.last_success_at > f.at ? `, succeeded later at ${f.last_success_at}` : ", no success since"
                const failure = f ? `, periodic task failed ${f.task} ${f.at} (${f.error})${recovered}` : ""
                lines.push(`    ${pad(name, 12)} main ${FormatPool(l.pools.main)}, render ${FormatPool(l.pools.render)}, tiles in flight ${l.in_flight}, active jobs ${l.jobs.active}, failed on version mismatch ${l.jobs.failed_for_version}${failure}`)
            }
        }
    }
    return lines
}

const status = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({ args, options: { json: { type: "boolean" } }, strict: true, allowPositionals: true })
    if (!_.isEmpty(positionals)) { fail(`unknown arguments: ${positionals.join(" ")}`) }
    LoadServers({ quiet: true })
    const report = await CollectStatus({ inProcess: false })
    const tasks = report.redis?.ok ? await TaskReports().catch(() => null) : null
    const control = report.redis?.ok ? await Promise.all([GetControlRequests(), RestartLock()]).then(([requests, lock]) => ({ requests, lock }), () => null) : null
    if (values.json) {
        console.log(JSON.stringify({ ...report, tasks, control }, null, 2))
    } else {
        console.log(describeStatus(report, tasks, control).join("\n"))
    }
    return report.status === "ok" ? 0 : 1
}

// ---- queue (queues live in Redis, so running it from any task affects all of them) ----

/** States for list, retry and clean (active jobs are not rerun; they are removed only with --active). */
const LIST_STATES = ["active", "waiting", "prioritized", "delayed", "paused", "waiting-children", "failed", "completed"] as const
const CLEAN_STATES = {
    failed: ["failed"],
    completed: ["completed"],
    waiting: ["waiting", "prioritized", "delayed", "paused", "waiting-children"],
    all: ["waiting", "prioritized", "delayed", "paused", "waiting-children", "failed", "completed"],
    active: ["active"],
} as const
const PAGE = 1000

/** Looks up a queue by name (fails if there is no Redis config, or the queue name is wrong). */
const queueOf = (name: string | undefined) => {
    if (!RedisValidConfig()) { fail("no redis.yaml (tile-server creates it from REDIS_URL at startup)") }
    const queues = JobQueues()
    if (!name || !queues[name]) { fail(`specify a queue name: ${Object.keys(queues).join(" | ")}`) }
    return queues[name!]
}

/** Collects jobs in those states page by page (filtered by tenant; stops at limit). */
const collectJobs = async (name: string, states: readonly string[], tenant: string | undefined, limit = Infinity): Promise<{ job: Job, state: string }[]> => {
    const q = queueOf(name)
    const out: { job: Job, state: string }[] = []
    for (const state of states) {
        for (let start = 0; out.length < limit; start += PAGE) {
            const jobs = await q.getJobs([state as never], start, start + PAGE - 1, true)
            for (const job of jobs as Job[]) {
                if (job?.id && (tenant === undefined || TenantOfJob(job) === tenant)) { out.push({ job, state }) }
                if (out.length >= limit) { break }
            }
            if (jobs.length < PAGE) { break }
        }
    }
    return out
}

/** Config files tile-server writes (those holding secrets; servers.yaml is not written). */
const TILE_SECRET_CONFIG_KEYS = ["db", "redis"] as const

/**
 * config rekey: replaces tile-server's key file, rewrites db.yaml and redis.yaml with the new key, and deletes old key files that are no longer used.
 * --resume does not replace the key; it only encrypts plaintext secrets and ciphertexts of the old key with the current key, and cleans up old keys. servers.yaml is not rewritten, but a key is kept if ciphertext written by hand uses it.
 * --resume with no key yet creates a key and encrypts the plaintext secrets (the way back after the key was lost and secrets were rewritten in plaintext; with KZ_CONFIG_KEY_AUTOGEN=off it stops without creating one).
 * A running tile-server re-reads the key file the next time it encrypts, and re-reads when it meets ciphertext of the new key, so no restart is needed.
 * When the key is passed through the env (KZ_CONFIG_KEY) it does nothing (it prints the KZ_CONFIG_KEY_PREVIOUS procedure). Key values are never printed.
 */
const configRekey = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({ args, options: { resume: { type: "boolean" }, yes: { type: "boolean" } }, strict: true, allowPositionals: true })
    if (!_.isEmpty(positionals)) { fail(`unknown arguments: ${positionals.join(" ")}`) }
    if (!ConfigSecretEncryption()) {
        console.error(clc.red("[config rekey]"), "config secrets are not encrypted (db.yaml has neither sql_mode: strict nor encrypt_secrets: true). Nothing to rekey.")
        return 1
    }
    const info = ConfigKeyringInfo()
    // When the key is passed through the env, only key replacement (without --resume) is stopped. --resume is used in the procedure that rewrites ciphertexts of KZ_CONFIG_KEY_PREVIOUS with the current key
    const fromEnv = info.source === "env"
    if (fromEnv && !values.resume) {
        console.error(clc.red("[config rekey]"), "the config key is given by KZ_CONFIG_KEY. To rotate it: set the new key to KZ_CONFIG_KEY and the old one to KZ_CONFIG_KEY_PREVIOUS, restart, run `kazamap-tile config rekey --resume`, then remove KZ_CONFIG_KEY_PREVIOUS.")
        return 1
    }
    // No key yet: with --resume, create a key and encrypt the plaintext (EncryptConfigFile creates it). A setup that does not create keys (KZ_CONFIG_KEY_AUTOGEN=off) stops
    if (!info.currentKeyId && (!values.resume || process.env.KZ_CONFIG_KEY_AUTOGEN === "off")) {
        console.error(clc.red("[config rekey]"), values.resume
            ? `there is no config key, and KZ_CONFIG_KEY_AUTOGEN=off does not create one. Set KZ_CONFIG_KEY (32-byte base64, e.g. openssl rand -base64 32) or put the key in ${info.file}, then run this again.`
            : "there is no config key yet. Nothing to rotate. To encrypt plain-text secrets (this creates the key), run `kazamap-tile config rekey --resume`.")
        return 1
    }
    const fileNames = TILE_SECRET_CONFIG_KEYS.map(k => `${k}.yaml`).join(", ")
    const plan = values.resume
        ? fromEnv
            ? `Encrypting plain-text secrets and rewriting secrets encrypted with old keys (KZ_CONFIG_KEY_PREVIOUS) in ${fileNames} with the current key ${info.currentKeyId} (KZ_CONFIG_KEY).`
            : info.currentKeyId
            ? `Encrypting plain-text secrets and rewriting secrets encrypted with old keys in ${fileNames} with the current key ${info.currentKeyId}, and removing old key files no longer used.`
            : `Creating a config key (there is none yet) and encrypting plain-text secrets in ${fileNames} with it. Secrets that cannot be read (encrypted with a lost key) are left as they are.\nBack up the key directory afterwards.`
        : `Creating a new config key, keeping the current key ${info.currentKeyId} as an old key, rewriting ${fileNames} with the new key, and removing old key files no longer used.\nBack up the key directory again afterwards; a backup of CONFIG_DIR taken before this needs the old key file.`
    // Say up front that while the key lock is held, saving in tile-server processes using the same key volume waits synchronously (up to 10 seconds)
    const stall = "\nWhile this runs (usually an instant), saving the config in other processes that use the same key volume (the tile-server) waits for it and stops for up to 10 seconds."
    if (!await confirm(fromEnv ? plan : `${plan}${stall}`, values.yes)) {
        console.log("[config rekey] cancelled")
        return 1
    }
    const usedKeys = [...TILE_SECRET_CONFIG_KEYS, "servers"]
    let files: EncryptConfigFileResult[]
    let removed: string[]
    let kept: string[]
    let rotated: { oldKeyId: string, newKeyId: string } | undefined
    let stopped: string | undefined
    try {
        if (values.resume) {
            files = TILE_SECRET_CONFIG_KEYS.map(EncryptConfigFile)
            const cleaned = CleanUpOldConfigKeys(usedKeys)
            removed = cleaned?.removed ?? []
            kept = cleaned?.kept ?? []
        } else {
            const r = RekeyConfigSecrets(TILE_SECRET_CONFIG_KEYS, usedKeys)
            rotated = { oldKeyId: r.oldKeyId, newKeyId: r.newKeyId }
            files = r.files
            removed = r.removedKeyIds
            kept = r.keptKeyIds
            stopped = r.stopped
        }
    } catch (e) {
        console.error(clc.red("[config rekey] failed"), e instanceof ConfigSecretError ? e.message : (e as NodeJS.ErrnoException)?.code ?? e)
        return 1
    }
    for (const f of files) {
        console.log(`  ${f.key}.yaml: ${f.status}${f.removedBackup ? " (removed .bak with plain-text secrets)" : ""}${f.rewrittenBackup ? " (rewrote .bak)" : ""}`)
    }
    if (rotated) { console.log(clc.green("[config rekey]"), `the current key is now ${rotated.newKeyId} (was ${rotated.oldKeyId})`) }
    if (stopped) { console.log(clc.yellow("[config rekey]"), `rewriting stopped after rotating the key: ${stopped}. The old key is kept. Fix it and run \`kazamap-tile config rekey --resume\`.`) }
    if (removed.length) { console.log("[config rekey]", `removed old key(s): ${removed.join(", ")}`) }
    const notWritable = files.filter(f => f.status === "not_writable")
    if (kept.length || notWritable.length) {
        console.log(clc.yellow("[config rekey]"), `old key(s) still used and kept: ${kept.join(", ") || "-"}.${notWritable.length ? ` Not writable: ${notWritable.map(f => `${f.key}.yaml`).join(", ")}.` : ""} Fix it and run \`kazamap-tile config rekey --resume\`.`)
    }
    if (fromEnv && !notWritable.length) {
        console.log("[config rekey]", "When KZ_CONFIG_KEY_PREVIOUS is set, remove it and recreate the tile-server (this command does not change environment variables).")
    }
    audit({ command: values.resume ? "config rekey --resume" : "config rekey", old_key_id: rotated?.oldKeyId, new_key_id: rotated?.newKeyId, files: files.map(f => ({ file: `${f.key}.yaml`, status: f.status })), removed_key_ids: removed, kept_key_ids: kept, ...(stopped ? { stopped } : {}) })
    return notWritable.length || kept.length || stopped ? 1 : 0
}

/** Prints what is about to be rewritten or deleted and makes the user type yes (skipped with --yes; without a TTY, --yes is required). */
const confirm = async (message: string, yes: boolean | undefined): Promise<boolean> => {
    console.log(message)
    if (yes) { return true }
    if (!process.stdin.isTTY) { fail("add --yes when confirmation cannot be entered (not a TTY)") }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
        return (await rl.question("Type yes to proceed: ")).trim() === "yes"
    } finally {
        rl.close()
    }
}

/** Operation record (one line in the same shape as the api's [*_AUDIT]). */
const audit = (fields: Record<string, unknown>) => { console.info("[CLI_AUDIT]", _.jsonStringify({ cli: "kazamap-tile", ...fields })) }

const tenantOption = { tenant: { type: "string" } } as const

const queueList = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({
        args, options: { ...tenantOption, state: { type: "string" }, limit: { type: "string" } }, strict: true, allowPositionals: true,
    })
    if (positionals.length > 1) { fail(`unknown arguments: ${positionals.slice(1).join(" ")}`) }
    const [name] = positionals
    if (!name) {
        if (values.tenant !== undefined || values.state !== undefined || values.limit !== undefined) { fail("--tenant, --state and --limit require a queue name") }
        if (!RedisValidConfig()) { fail("no redis.yaml (tile-server creates it from REDIS_URL at startup)") }
        LoadServers({ quiet: true })
        const report = await CollectStatus({ inProcess: false })
        console.log(describeQueues(report.queues).join("\n"))
        return report.queues ? 0 : 1
    }
    if (values.state !== undefined && !(LIST_STATES as readonly string[]).includes(values.state)) { fail(`--state must be one of ${LIST_STATES.join(" | ")}`) }
    const limit = values.limit === undefined ? 50 : _.toNumber(values.limit)
    if (!limit || limit < 1 || !Number.isInteger(limit)) { fail("--limit must be an integer of 1 or more") }
    const states = values.state ? [values.state] : LIST_STATES.filter(s => s !== "completed")
    const jobs = await collectJobs(name, states, values.tenant, limit!)
    if (_.isEmpty(jobs)) { console.log(clc.yellow("no jobs")) }
    for (const { job, state } of jobs) {
        const reason = job.failedReason ? `  ${job.failedReason.replace(/\s+/g, " ").slice(0, 160)}` : ""
        console.log(`${pad(job.id, 40)} ${pad(state, 12)} ${pad(TenantOfJob(job), 12)} ${pad(job.name, 20)} ${new Date(job.timestamp).toISOString()} attempts ${job.attemptsMade}${reason}`)
    }
    if (jobs.length >= limit!) { console.log(clc.yellow(`(up to ${limit} jobs; raise with --limit)`)) }
    return 0
}

const queueRetry = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({ args, options: { ...tenantOption, yes: { type: "boolean" } }, strict: true, allowPositionals: true })
    if (positionals.length < 1 || positionals.length > 2) { fail("specify a queue name (and optionally a single job id)") }
    const [name, jobId] = positionals
    let jobs: Job[]
    if (jobId !== undefined) {
        const job = await queueOf(name).getJob(jobId)
        if (!job || !await job.isFailed()) { fail(`no failed job ${jobId} in queue ${name}`) }
        if (values.tenant !== undefined && TenantOfJob(job!) !== values.tenant) { fail(`job ${jobId} does not belong to tenant ${values.tenant}`) }
        jobs = [job!]
    } else {
        jobs = (await collectJobs(name, ["failed"], values.tenant)).map(j => j.job)
    }
    if (_.isEmpty(jobs)) {
        console.log(clc.yellow("no failed jobs to retry"))
        return 0
    }
    const scope = values.tenant === undefined ? "all tenants" : `tenant ${values.tenant}`
    if (!await confirm(`Retrying ${jobs.length} failed jobs in queue ${name} (${scope}).`, values.yes)) {
        console.log("cancelled")
        return 1
    }
    let retried = 0
    for (const job of jobs) {
        try {
            await job.retry("failed")
            retried++
        } catch (e) {
            console.warn(clc.yellow("[Queue]"), `cannot retry job ${job.id}: ${errorText(e)}`)
        }
    }
    audit({ command: "queue retry", queue: name, tenant: values.tenant ?? null, job_id: jobId ?? null, count: retried })
    console.log(clc.green("[Queue]"), `retried ${retried} jobs`)
    return retried === jobs.length ? 0 : 1
}

const queueClean = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({
        args,
        options: {
            ...tenantOption, yes: { type: "boolean" }, failed: { type: "boolean" }, completed: { type: "boolean" }, waiting: { type: "boolean" }, all: { type: "boolean" }, active: { type: "boolean" },
        },
        strict: true, allowPositionals: true,
    })
    if (positionals.length !== 1) { fail("specify exactly one queue name") }
    const [name] = positionals
    const kinds = (Object.keys(CLEAN_STATES) as (keyof typeof CLEAN_STATES)[]).filter(k => values[k])
    if (kinds.length !== 1) { fail("specify exactly one of: --failed | --completed | --waiting | --all | --active (active jobs are removed only with --active)") }
    const states = CLEAN_STATES[kinds[0]]
    const active = kinds[0] === "active"
    // Do not delete the next run of a periodic task (the delayed job of a repeatable job): deleting it stops the periodic task until tile-server is restarted
    const jobs = (await collectJobs(name, states, values.tenant)).filter(({ job }) => !job.repeatJobKey)
    if (_.isEmpty(jobs)) {
        console.log(clc.yellow("no jobs to remove"))
        return 0
    }
    const scope = values.tenant === undefined ? "all tenants" : `tenant ${values.tenant}`
    const note = active
        ? "\nRemoving active jobs does not stop the running work (it runs to the end; only its completion record is lost). The tile-server running it logs one warning about the lost lock."
            + "\nLayers, PMTiles and seeds being rebuilt may be marked as errors by GC before the work finishes."
        : kinds[0] === "failed" || kinds[0] === "completed" ? ""
        : "\nRemoving waiting jobs means layers, PMTiles and seeds being rebuilt will not run (GC marks them as errors; restart the rebuild from the UI or API)."
    const head = `Removing ${jobs.length} jobs in queue ${name} (${states.join(", ")}, ${scope}).${active ? "" : " Active jobs are not removed."}`
    if (!await confirm(`${head}${note}`, values.yes)) {
        console.log("cancelled")
        return 1
    }
    const q = queueOf(name)
    const redis = active ? await q.client : null
    let removed = 0
    for (const { job } of jobs) {
        try {
            // SECURITY (removing running jobs): a job holding a lock cannot be removed, so the lock is deleted first.
            // The worker running it loses the lock at its next extension (lostJobs in queue.ts turns this into one warning line), and recording the end of its processing also fails.
            if (redis) { await redis.del(q.toKey(`${job.id}:lock`)) }
            await job.remove()
            removed++
        } catch (e) {
            // A job that started running after the confirmation (holding a lock) cannot be removed (unless --active)
            console.warn(clc.yellow("[Queue]"), `cannot remove job ${job.id}: ${errorText(e)}`)
        }
    }
    audit({ command: "queue clean", queue: name, states, tenant: values.tenant ?? null, count: removed })
    console.log(clc.green("[Queue]"), `removed ${removed} jobs`)
    return removed === jobs.length ? 0 : 1
}

// ---- reload and restart ----

/** The --at time: ISO 8601 or HH:MM (the next time it comes around). A past time or one more than 7 days ahead is rejected. */
const AT_MAX_MS = 7 * 24 * 3600 * 1000
const parseAt = (v: string): Date => {
    const hm = v.match(/^(\d{1,2}):(\d{2})$/)
    let at: Date
    if (hm) {
        at = new Date()
        at.setHours(Number(hm[1]), Number(hm[2]), 0, 0)
        if (Number(hm[1]) > 23 || Number(hm[2]) > 59) { fail(`invalid --at time: ${v}`) }
        if (at.getTime() <= Date.now()) { at.setDate(at.getDate() + 1) }
    } else {
        at = new Date(v)
        if (Number.isNaN(at.getTime())) { fail(`--at must be ISO 8601 (2026-10-19T03:00:00+09:00) or HH:MM: ${v}`) }
    }
    if (at.getTime() <= Date.now()) { fail(`--at is in the past: ${at.toISOString()}`) }
    if (at.getTime() - Date.now() > AT_MAX_MS) { fail("--at cannot be more than 7 days ahead") }
    return at
}

const RESULT_POLL_MS = 1_000
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const controlCommand = async (kind: ControlKind, args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({
        args,
        options: { at: { type: "string" }, timeout: { type: "string" }, force: { type: "boolean" }, cancel: { type: "boolean" } },
        strict: true, allowPositionals: true,
    })
    if (!_.isEmpty(positionals)) { fail(`unknown arguments: ${positionals.join(" ")}`) }
    if (!RedisValidConfig()) { fail(`no redis.yaml (${kind} is delivered to each task via Redis; tile-server creates it from REDIS_URL at startup)`) }

    if (values.cancel) {
        if (values.at !== undefined || values.timeout !== undefined || values.force) { fail("--cancel cannot be combined with other options") }
        const req = await GetControlRequest(kind)
        if (!req) {
            console.error(clc.yellow(`[${kind}]`), `no scheduled ${kind} request to cancel`)
            return 1
        }
        await ClearControlRequest(req, { cancel: true })
        audit({ command: `${kind} --cancel`, id: req.id })
        console.log(clc.green(`[${kind}]`), `cancelled scheduled request ${req.id.slice(0, 8)} (tasks that already started switching run to completion)`)
        return 0
    }

    const timeoutSec = values.timeout === undefined ? DEFAULT_CONTROL_TIMEOUT_SEC : Number(values.timeout)
    if (!Number.isInteger(timeoutSec) || timeoutSec < 0 || timeoutSec > 86400) { fail("--timeout must be an integer between 0 and 86400 (seconds)") }
    const at = values.at === undefined ? new Date() : parseAt(values.at)

    // Check first (same as config check; changes nothing). If it fails, nothing is sent to the tasks
    const yamlPath = path.resolve(process.env.CONFIG_DIR ?? "", "servers.yaml")
    if (ConfigPeek("servers") === false && (existsSync(yamlPath) || kind === "reload")) {
        console.error(clc.red(`[${kind}]`), existsSync(yamlPath) ? "cannot read servers.yaml (empty or invalid YAML); nothing changed"
            : "servers.yaml not found (write {} to remove all tenants)")
        return 1
    }
    console.log(`[${kind}] check (same as config check)`)
    if (await configCheck([]) !== 0) {
        console.error(clc.red(`[${kind}]`), "check failed; nothing changed (not sent to the tasks)")
        return 1
    }

    // One reservation per kind
    const existing = await GetControlRequest(kind)
    if (existing) {
        if (!await ControlRequestDone(existing)) {
            console.error(clc.red(`[${kind}]`), `a scheduled request exists: ${existing.kind} ${existing.id.slice(0, 8)} (${existing.at}). To cancel: kazamap-tile ${existing.kind} --cancel`)
            return 1
        }
        await ClearControlRequest(existing)
    }
    const tasks = (await TaskReports()).map(t => t.task)
    // restart puts the task that ran the CLI (when run inside a container) last, so the CLI does not die while waiting for results
    const own = await TaskId()
    const lastTask = kind === "restart" && values.at === undefined && tasks.includes(own) ? own : undefined
    // Digest of the servers.yaml contents that were checked (a task does not apply it if what it re-read differs). For restart, a missing servers.yaml is the same as {}
    const checkedServers = ConfigPeek("servers")
    const req = await PutControlRequest({
        kind, at: at.toISOString(), timeout_sec: timeoutSec, force: !!values.force, tasks, ...(lastTask ? { last_task: lastTask } : {}),
        servers_sha256: ServersDigest(checkedServers === false ? {} : checkedServers),
    })
    if (!req) {
        console.error(clc.red(`[${kind}]`), "another scheduled request was placed first (see kazamap-tile status)")
        return 1
    }
    audit({ command: kind, id: req.id, at: req.at, timeout_sec: timeoutSec, force: req.force })
    if (_.isEmpty(tasks)) { console.warn(clc.yellow(`[${kind}]`), "no tile-server has posted results to Redis (stopped, or just started). The scheduled request was placed") }
    if (values.at !== undefined) {
        console.log(clc.green(`[${kind}]`), `scheduled: ${req.id.slice(0, 8)} (${req.at}). See progress with kazamap-tile status`)
        return 0
    }
    if (kind === "restart") { return waitRestart(req, tasks) }

    // reload: wait for each task's result (wait limit plus 60 seconds)
    const deadline = Date.now() + (timeoutSec + 60) * 1000
    let results: Record<string, ControlResult> = {}
    while (Date.now() < deadline) {
        results = await ControlResults()
        if (tasks.every(t => results[t]?.id === req.id)) { break }
        await sleep(RESULT_POLL_MS)
    }
    let ok = !_.isEmpty(tasks)
    for (const t of tasks) {
        const r = results[t]?.id === req.id ? results[t] : null
        if (!r || !["applied", "unchanged"].includes(r.result)) { ok = false }
        console.log(`  ${r && ["applied", "unchanged"].includes(r.result) ? clc.green("OK") : clc.red("NG")} ${t} ${r ? describeResult(r) : "no result (wait limit exceeded)"}`)
    }
    if (tasks.every(t => results[t]?.id === req.id)) { await ClearControlRequest(req) }
    return ok ? 0 : 1
}

/**
 * restart: waits for the other tasks to be brought back one at a time and prints the results. The task that ran the CLI (last_task) restarts after the others are done,
 * so it is not waited for. The wait limit is (wait limit + 300 seconds) x the number of tasks + 60 seconds.
 */
const waitRestart = async (req: ControlRequest, tasks: string[]): Promise<number> => {
    const others = tasks.filter(t => t !== req.last_task)
    console.log(`[restart] ${req.id.slice(0, 8)}: restarting ${others.length} tasks one at a time${req.last_task ? ` (this task ${req.last_task} goes last)` : ""}`)
    const deadline = Date.now() + ((req.timeout_sec + RESTART_LOCK_EXTRA_SEC) * Math.max(1, others.length) + 60) * 1000
    let progress = await RestartProgress(req, req.last_task)
    while (!progress.done && Date.now() < deadline) {
        await sleep(RESULT_POLL_MS)
        progress = await RestartProgress(req, req.last_task)
    }
    let ok = progress.done
    for (const t of others) {
        const r = progress.results[t]
        if (r?.result !== "restarting") { ok = false }
        console.log(`  ${r?.result === "restarting" ? clc.green("OK") : clc.red("NG")} ${t} ${r ? describeResult(r) : progress.done ? "no result (stopped or replaced)" : "no result (wait limit exceeded)"}`)
    }
    if (req.last_task) {
        console.log(clc.green("[restart]"), `this task (${req.last_task}) restarts next (the CLI exits too). Once it is back up, check with kazamap-tile status`)
    }
    return ok ? 0 : 1
}

// ---- tenant move ----

/**
 * In the servers.yaml text, replaces the block whose top-level key is name with block (keeping the other tenants' formatting and comments).
 * The block runs up to the next top-level key (comments in column 1 and blank lines just before it are kept as belonging to the next tenant). Returns null if the key is not unique.
 */
const replaceTenantBlock = (text: string, name: string, block: string): string | null => {
    const lines = text.split("\n")
    // The name matches TENANT_NAME_RE ([a-z0-9_-]), so it can go into the regular expression as is
    const keyRe = new RegExp(`^(?:${name}|"${name}"|'${name}')\\s*:`)
    const starts = lines.flatMap((l, i) => keyRe.test(l) ? [i] : [])
    if (starts.length !== 1) { return null }
    const start = starts[0]
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
        if (/^[^\s#]/.test(lines[i])) { end = i; break }
    }
    while (end > start + 1 && /^(\s*|#.*)$/.test(lines[end - 1])) { end-- }
    return [...lines.slice(0, start), ...block.replace(/\n$/, "").split("\n"), ...lines.slice(end)].join("\n")
}

/** Asks y/N on the terminal (a question --yes does not skip: whether to trust the certificate, missing render_select). Without a terminal it prints guidance and returns false. */
const askYesNo = async (question: string, notTty: string): Promise<boolean> => {
    if (!process.stdin.isTTY) {
        console.error(clc.red("[tenant move]"), notTty)
        return false
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
        return ["y", "yes"].includes((await rl.question(`${question} [y/N]: `)).trim().toLowerCase())
    } finally {
        rl.close()
    }
}

/** The block in the form shown to the user (passwords are not shown; a PEM is shown as a fingerprint). */
const shownEntry = (entry: Record<string, unknown>, caFingerprint: string | null): unknown => {
    const shown = _.cloneDeep(entry) as { db: Record<string, unknown> & { render?: Record<string, unknown>, ssl?: unknown } }
    if (!_.isNil(shown.db.password)) { shown.db.password = "(unchanged)" }
    if (_.isPlainObject(shown.db.render) && !_.isNil(shown.db.render!.password)) { shown.db.render!.password = "(unchanged)" }
    if (_.isPlainObject(shown.db.ssl) && typeof (shown.db.ssl as Record<string, unknown>).ca === "string") {
        // A long value makes the YAML wrap, so only the start of the fingerprint is shown (the full one is the certificate's sha256 above)
        (shown.db.ssl as Record<string, unknown>).ca = caFingerprint ? `(PEM, sha256 ${caFingerprint.slice(0, 16)}…)` : "(unchanged)"
    }
    return shown
}

type MoveSsl = { raw: unknown, how: string, caFingerprint: string | null }

/**
 * SECURITY (certificate trust): decides the ssl of the new destination. It fetches and shows the server certificate. If it verifies with --ca, the current ssl.ca or this environment's CAs,
 * that is used; otherwise the top of the chain (self-signed) becomes the ca candidate, and trust is established if --ca-fingerprint matches or by asking on the terminal
 * (trust on first use; --yes does not skip it). It confirms that a connection with the decided settings verifies (it never falls back to rejectUnauthorized: false).
 * When connecting by IP, servername is --servername or the current ssl.servername. A name from the certificate is chosen only when a self-signed certificate is trusted as is (TOFU, --ca-fingerprint).
 * ca and servername are written directly into the block. Returns null to stop (the reason is already printed).
 */
const planMoveSsl = async (
    host: string, port: number, oldSslRaw: unknown,
    opts: { ca?: string, caFingerprint?: string, servername?: string },
): Promise<MoveSsl | null> => {
    const oldSslExp = ExpandDeep(oldSslRaw)
    const oldObj = _.isPlainObject(oldSslExp) ? oldSslExp as Record<string, string> : {}
    let fetched: PgServerCertificate
    try {
        fetched = await FetchPgCertificate(host, port)
    } catch (e) {
        console.error(clc.red("[tenant move]"), `cannot reach ${host}:${port} (${errorText(e)}); nothing changed`)
        return null
    }
    if (!fetched.ssl) {
        if (opts.ca || opts.caFingerprint || opts.servername || oldSslExp) {
            console.error(clc.red("[tenant move]"), `${host}:${port} does not accept SSL, but ${oldSslExp ? "the current block uses db.ssl" : "--ca, --ca-fingerprint or --servername was given"}; nothing changed`)
            return null
        }
        console.log(clc.yellow("[tenant move]"), `${host}:${port} does not accept SSL; connecting without TLS as before`)
        return { raw: undefined, how: "no TLS", caFingerprint: null }
    }
    const chain = fetched.chain
    const leaf = chain[0]
    const top = chain.at(-1)!
    console.log("[tenant move] server certificate")
    for (const l of DescribeCertificate(leaf)) { console.log(`  ${l}`) }
    if (chain.length > 1) {
        console.log(`  top of the chain sent by the server${IsSelfSigned(top) ? "" : " (not a root: its issuer was not sent)"}`)
        for (const l of DescribeCertificate(top)) { console.log(`    ${l}`) }
    }
    const pinned = opts.caFingerprint === undefined ? undefined : NormalizeFingerprint(opts.caFingerprint)
    if (pinned !== undefined && !chain.some(c => CertFingerprint(c) === pinned)) {
        console.error(clc.red("[tenant move]"), "--ca-fingerprint matches none of the certificates the server sent; nothing changed")
        return null
    }

    // servername: pg uses the host when it is a name, and ssl.servername only takes effect when connecting by IP
    const byIp = isIP(host) !== 0
    if (opts.servername !== undefined && !byIp) {
        console.error(clc.red("[tenant move]"), "--servername applies only when the host is an IP address (pg checks the certificate against the host name); nothing changed")
        return null
    }
    // SECURITY (certificate trust): a servername may be chosen from the certificate's names only when that (self-signed) certificate itself is trusted (TOFU, --ca-fingerprint).
    // The environment's CAs, --ca and the current ssl.ca also sign certificates of other names (the shared RDS CA, public CAs), so using the name the certificate claims
    // would remove the name check (any certificate under that CA would pass). In that case use --servername or the current ssl.servername.
    const namedByIp = !byIp || leaf.checkIP(host) !== undefined
    const given = namedByIp ? undefined : opts.servername ?? oldObj.servername
    const certNames = _.uniq(_.compact([...DnsNamesOf(leaf), CommonNameOf(leaf)])).filter(n => !!leaf.checkHost(n))
    const needName = () => console.error(clc.red("[tenant move]"), `the certificate does not name ${host}. Pass --servername <name in the certificate>`
        + `${_.isEmpty(certNames) ? "" : ` (it names ${certNames.join(", ")}; check that this is the DB you mean)`}; nothing changed`)
    if (!namedByIp && given === undefined && !IsSelfSigned(top)) {
        needName()
        return null
    }
    let servername = given
    // What affects verification (the client certificate) stays as it is
    const verifyBase = { ...(oldObj.cert ? { cert: oldObj.cert } : {}), ...(oldObj.key ? { key: oldObj.key } : {}) }

    let caRaw: string | undefined
    let caPem: string | undefined
    let how: string
    if (opts.ca !== undefined) {
        caRaw = caPem = opts.ca
        how = "--ca"
    } else if (oldObj.ca && (namedByIp || given !== undefined) && !await VerifyPgTls(host, port, { ...verifyBase, servername, ca: oldObj.ca })) {
        caRaw = (oldSslRaw as Record<string, string>).ca
        caPem = oldObj.ca
        how = "the current ssl.ca"
    } else if ((namedByIp || given !== undefined) && !await VerifyPgTls(host, port, { ...verifyBase, servername })) {
        how = "CAs trusted by this environment"
    } else {
        // It cannot be verified with a trusted CA. If the top of the chain the server sent is self-signed, decide whether to trust it (TOFU)
        if (!IsSelfSigned(top)) {
            console.error(clc.red("[tenant move]"), "the certificate is not signed by a CA this environment trusts, and the server did not send its root CA. Pass the CA with --ca <PEM file>; nothing changed")
            return null
        }
        const fp = CertFingerprint(top)
        if (pinned === fp) {
            how = "--ca-fingerprint"
        } else {
            // What to compare against: the server certificate when the chain has only one certificate, otherwise the top of the chain (the root CA; PostgreSQL's ssl_ca_file, root.crt, etc.)
            const against = chain.length > 1 ? "the root CA certificate on the DB server (e.g. its ssl_ca_file / root.crt)" : "the server certificate on the DB server (its ssl_cert_file / server.crt)"
            console.log(clc.yellow("[tenant move]"), `the certificate above${chain.length > 1 ? " (top of the chain)" : ""} is not signed by a CA this environment trusts.`
                + ` Compare its sha256 with ${against}: openssl x509 -noout -fingerprint -sha256 -in <that file>`)
            if (!await askYesNo("Trust this certificate for this tenant?",
                `the certificate needs your confirmation and this is not a TTY; pass --ca-fingerprint ${fp} (after comparing it with the DB server) or --ca <PEM file>. Nothing changed`)) {
                console.log("[tenant move] cancelled (certificate not trusted); nothing changed")
                return null
            }
            how = "trusted on first use"
        }
        caRaw = caPem = top.toString()
        // What was trusted is this certificate itself (even if it signs certificates of other names, this tenant trusts it on its own), so the name may be taken from the certificate
        if (!namedByIp && servername === undefined) { servername = certNames[0] }
    }
    if (!namedByIp && servername === undefined) {
        needName()
        return null
    }
    const problem = await VerifyPgTls(host, port, { ...verifyBase, servername, ca: caPem })
    if (problem) {
        console.error(clc.red("[tenant move]"), `cannot verify ${host}:${port} with these settings (${problem}); nothing changed`)
        return null
    }
    console.log(clc.green("[tenant move]"), `TLS verified (${how}${servername ? `, servername ${servername}` : ""})`)
    // ca and servername go directly into the block. rejectUnauthorized is dropped (the verified settings are used). Other keys (cert, key, etc.) stay as they are
    const base = _.isPlainObject(oldSslRaw) ? _.omit(oldSslRaw as Record<string, unknown>, ["ca", "servername", "rejectUnauthorized"]) : {}
    const next = { ...base, ...(servername ? { servername } : {}), ...(caRaw !== undefined ? { ca: caRaw } : {}) }
    const caFingerprint = caPem === undefined ? null : (() => { try { return CertFingerprint(new X509Certificate(caPem)) } catch { return null } })()
    return { raw: _.isEmpty(next) ? true : next, how, caFingerprint }
}

/** Plan for writing back to SSM (the parameter holding the tenant, the replaced value, the joined servers.yaml, and the version and settings read before writing). */
type MoveSsmPlan = { parameter: SsmServersParameter, value: string, nextText: string | null, meta: Awaited<ReturnType<typeof SsmParameterMetaOf>> }

/**
 * SECURITY (config writes): plans the SSM write-back of tenant move. text is the file fetched again (the SSM values joined).
 * For a hierarchy, it is the single parameter that has the tenant as a top-level key; for a single parameter, that one. The block is replaced inside that value (other parameters and other tenants' rows are untouched).
 * It reads the way of writing (type, key, tier) and the current version here, and stops if the version differs from the one at fetch time. Types other than SecureString and String are not written. On stopping it prints the reason and returns null.
 */
const moveSsmPlan = async (ssm: SsmServers, text: string, name: string, block: string): Promise<MoveSsmPlan | null> => {
    const stop = (why: string): null => { console.error(clc.red("[tenant move]"), `${why}; nothing changed`); return null }
    if (ComposeServersYaml(ssm) !== text) { return stop("servers.yaml differs from the SSM value just read") }
    const holders = ssm.parameters.filter(p => {
        const v = p.value.trim() ? ParseYaml(p.value) : null
        return _.isPlainObject(v) && Object.hasOwn(v as object, name)
    })
    if (holders.length !== 1) { return stop(`tenant ${name} is in ${holders.length} SSM parameters (${_.map(holders, "name").join(", ") || "none"}), not one`) }
    const parameter = holders[0]
    let meta: MoveSsmPlan["meta"]
    try {
        meta = await SsmParameterMetaOf(parameter.name)
    } catch (e) {
        return stop(errorText(e))
    }
    if (meta.version !== parameter.version) { return stop(`SSM parameter ${parameter.name} changed while it was read (version ${parameter.version} → ${meta.version}). Run it again`) }
    if (!["SecureString", "String"].includes(meta.type)) { return stop(`SSM parameter ${parameter.name} is a ${meta.type}; tenant move writes only SecureString or String`) }
    const value = replaceTenantBlock(parameter.value, name, block)
    const nextText = value === null ? null : ComposeServersYaml({ ...ssm, parameters: ssm.parameters.map(p => p === parameter ? { ...p, value } : p) })
    return { parameter, value: value ?? "", nextText, meta }
}

/**
 * SECURITY (config writes): writes back to SSM. It re-reads the version just before writing and does not write if it changed since it was read (same as tenant add not writing a file that changed after it was read).
 * Type, key, tier and description stay as re-read. Returns the new version when written (the caller checks whether it is +1). If not written, it prints the reason and returns null.
 */
const writeMovedSsm = async (plan: MoveSsmPlan, prepared: string): Promise<{ version: number } | null> => {
    const { name, version } = plan.parameter
    try {
        const meta = await SsmParameterMetaOf(name)
        if (meta.version !== version) {
            console.error(clc.red("[tenant move]"), `SSM parameter ${name} was changed after it was read (version ${version} → ${meta.version}); not written (${prepared})`)
            return null
        }
        return { version: await PutSsmParameter(meta, plan.value) }
    } catch (e) {
        console.error(clc.red("[tenant move] failed"), `${errorText(e)}; not written (${prepared})`)
        return null
    }
}

/**
 * SECURITY (config writes): the reading side of --copy-system: reads the old DB as the current connection user. It stops unless the old DB's version equals this tile-server's (ok)
 * (the new DB is prepared to this version, so copying is done only between the same version). Returns null to stop (the reason is already printed).
 */
const readOldLedger = async (
    { oldAlias, name, from, schema, prefix, tail = "nothing changed" }: { oldAlias: string, name: string, from: string, schema: string, prefix: string, tail?: string },
): Promise<(SystemLedger & { version: string }) | null> => {
    try {
        return await RunInTenant(oldAlias, async () => {
            const client = await GetClient()
            try {
                const check = await CheckDbVersionAt(client, schema, prefix)
                if (check.status !== "ok" || !check.db) {
                    console.error(clc.red("[tenant move]"), `--copy-system: the tile-server schema in ${from} is ${check.status} (version ${check.db ?? "none"}, this tile-server ${check.api ?? "-"}); `
                        + `copy only between the same version. Run kazamap-tile migrate --tenant ${name} before moving; ${tail}`)
                    return null
                }
                return { ...await ReadSystemLedger(client, schema, prefix), version: check.db }
            } finally {
                await client.end()
            }
        })
    } catch (e) {
        console.error(clc.red("[tenant move]"), `--copy-system: cannot read the tile-server schema in ${from} (${errorText(e)}); ${tail}`)
        return null
    }
}

/**
 * SECURITY (config writes): the writing side of --copy-system: inserts into the new DB as the owner role (with system_role, connect as the admin user and SET ROLE;
 * otherwise the connection user = the schema owner). It does not insert if the destination is not empty. One transaction; on failure nothing is left behind. Returns false if it could not insert.
 */
const copySystemFromOld = async (
    { name, from, to, schema, prefix, ledger, suUser, suPassword, where }:
    { name: string, from: string, to: string, schema: string, prefix: string, ledger: SystemLedger, suUser?: string, suPassword?: string, where: string },
): Promise<boolean> => {
    try {
        const copied = await RunInTenant(name, async () => {
            const role = GetSystemRole()
            const client = await GetClient(role ?? undefined, false, role ? { connection: { user: suUser, password: SuPassword(suPassword) } } : {})
            try { return await CopySystemLedger(client, schema, prefix, ledger) } finally { await client.end() }
        })
        console.log(clc.green("[tenant move]"), `--copy-system: copied ${copied.map_configs} layer definitions and ${copied.map_styles} map styles from ${from} to ${to}`)
        return true
    } catch (e) {
        const message = errorText(e)
        if (message.startsWith("system_ledger_not_empty")) {
            console.error(clc.red("[tenant move]"), `--copy-system: the tile-server schema in ${to} already has ${message.replace(/^system_ledger_not_empty: /, "")}; not copied `
                + `(restored with the data?). Run again without --copy-system; ${where} not changed`)
        } else {
            console.error(clc.red("[tenant move]"), `--copy-system failed (${message}); nothing was copied; ${where} not changed (${to} is already prepared)`)
        }
        return false
    }
}

/** Asks for one line on the terminal (typing the tenant name for --drop-old). Null without a terminal. */
const askLine = async (question: string): Promise<string | null> => {
    if (!process.stdin.isTTY) { return null }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
        return await rl.question(question)
    } finally {
        rl.close()
    }
}

/** Login and owner roles written in the block (the connection user, render user, system_role and each user in roles). */
const rolesOfDb = (db: Record<string, unknown>): string[] => _.uniq(_.compact([
    db.user, (db.render as Record<string, unknown> | undefined)?.user, db.system_role,
    ...Object.values((_.isPlainObject(db.roles) ? db.roles : {}) as Record<string, Record<string, unknown> | null>).map(r => r?.user),
].map(v => _.trim(String(v ?? "")))))

/**
 * SECURITY (irreversible delete): --drop-old. After reload has been applied to all tasks, it drops the old destination's tile-server schemas
 * (ledger and cache) and this tenant's roles (connection, render, owner). User tables and schemas are never touched.
 * - If another tenant (another block of servers.yaml, or db.yaml) uses a role of the same name, it is not dropped (on any server; erring on the side of keeping).
 * - If old and new are the same cluster and the new block uses the same role, the role is not dropped; only CONNECT on the old database is revoked.
 * - It lists what will be dropped and makes the user type the tenant name (--yes does not skip it). If there is a reason it cannot drop (e.g. something outside the schemas depends on what is inside), nothing is dropped.
 * - On failure the switch is not rolled back; what could not be dropped is listed.
 */
const dropOldTarget = async (
    { name, oldAlias, from, to, schema, prefix, oldDb, nextServers, connect }:
    { name: string, oldAlias: string, from: string, to: string, schema: string, prefix: string, oldDb: Record<string, unknown>, nextServers: Record<string, unknown>, connect: () => Promise<pg.Client> },
): Promise<number> => {
    const label = clc.yellow("[tenant move]")
    let client: pg.Client
    try {
        client = await connect()
    } catch (e) {
        console.error(clc.red("[tenant move]"), `--drop-old: cannot connect to ${from} (${errorText(e)}); nothing was removed`)
        return 1
    }
    // Re-read whether it is the same database right before dropping (it was also checked before writing, but if the old server restarts in between its start time changes and the same database would look different)
    let sameCluster: boolean
    try {
        const oldNow = await DbIdentityOf(client)
        const newNow = await RunInTenant(name, async () => {
            const c = await GetClient()
            try { return await DbIdentityOf(c) } finally { await c.end() }
        })
        if (SameDatabase(oldNow, newNow)) {
            console.error(clc.red("[tenant move]"), `--drop-old: ${from} and ${to} are the same database (${newNow.database} on the same server); nothing was removed (the move is done)`)
            await client.end()
            return 1
        }
        sameCluster = SameCluster(oldNow, newNow)
    } catch (e) {
        console.error(clc.red("[tenant move]"), `--drop-old: cannot compare ${from} with ${to} (${errorText(e)}); nothing was removed (the move is done)`)
        await client.end()
        return 1
    }

    const oldRoles = _.uniq(_.compact([oldDb.user, (oldDb.render as Record<string, unknown> | undefined)?.user, oldDb.system_role].map(v => _.trim(String(v ?? "")))))
    const newEntry = nextServers[name] as { db: Record<string, unknown> }
    const newRoles = rolesOfDb(ExpandDeep(newEntry.db) as Record<string, unknown>)
    const defaultDb = ConfigPeek<Record<string, unknown>>("db")
    const users = [
        ...Object.entries(nextServers).filter(([n, e]) => n !== name && _.isPlainObject((e as { db?: unknown })?.db))
            .flatMap(([n, e]) => rolesOfDb(ExpandDeep((e as { db: unknown }).db) as Record<string, unknown>).map(role => ({ role, by: n }))),
        ...(defaultDb && _.isPlainObject(defaultDb) ? rolesOfDb(ExpandDeep(defaultDb) as Record<string, unknown>).map(role => ({ role, by: "default (db.yaml)" })) : []),
    ]
    const candidates: OldRoleCandidate[] = oldRoles.map(role => {
        const by = _.uniq(users.filter(u => u.role === role).map(u => u.by))
        if (!_.isEmpty(by)) { return { role, action: "keep", reason: `used by ${by.join(", ")}` } }
        if (sameCluster && newRoles.includes(role)) { return { role, action: "revoke_connect", reason: "the new target uses it on the same server" } }
        return { role, action: "drop" }
    })

    try {
        const plan: DropOldPlan = await PlanDropOld(client, { schema, ownerRole: _.trim(String(oldDb.system_role ?? "")) || null, roles: candidates })
        // Do not drop if the ledger (layer definitions and map styles) has not arrived at the new destination (without --copy-system or a restore it would remain nowhere).
        // Both are counted as the tenant's connection user (the old server's admin user may not be able to read tile-server's tables).
        const countIn = (tenant: string) => RunInTenant(tenant, async () => {
            const c = await GetClient()
            try { return await LedgerRowCount(c, schema, prefix) } finally { await c.end() }
        })
        const oldRows = _.isEmpty(plan.schemas) ? 0 : await countIn(oldAlias)
        if (oldRows > 0 && await countIn(name) === 0) {
            plan.blockers.push(`${to} has no layer definitions or map styles while ${from} has ${oldRows} rows; removing ${from} would lose them (copy them to ${to} first)`)
        }
        console.log(label, `--drop-old: in ${from} (the move is done; user tables and schemas are not touched):`)
        for (const s of plan.schemas) { console.log(`  remove schema ${s} (DROP SCHEMA … CASCADE)`) }
        for (const r of plan.roles) {
            console.log(`  ${r.action === "drop" ? `remove role ${r.role} (DROP OWNED BY in ${plan.database}, then DROP ROLE)`
                : r.action === "revoke_connect" ? `revoke CONNECT on database ${plan.database} from ${r.role} (${r.reason})` : `keep role ${r.role} (${r.reason})`}`)
            // Sessions connected right now (a hint that an app outside kazamap uses the role; right after reload, old pool connections remain too)
            if (r.sessions) { console.log(`    connected now as ${r.role}: ${r.sessions}`) }
        }
        if (plan.publicConnect && plan.roles.some(r => r.action === "revoke_connect")) {
            console.log(`  note: PUBLIC also has CONNECT on database ${plan.database}, so the revoked roles can still connect through PUBLIC`)
        }
        if (!_.isEmpty(plan.blockers)) {
            for (const b of plan.blockers) { console.error(clc.red("[tenant move]"), `--drop-old: ${b}`) }
            console.error(clc.red("[tenant move]"), `--drop-old: nothing was removed (the move is done). Resolve the above, then remove the old target in ${from} by hand`)
            audit({ command: "tenant move --drop-old", tenant: name, from, removed: false, blockers: plan.blockers.length })
            return 1
        }
        if (_.isEmpty(plan.schemas) && !plan.roles.some(r => r.action !== "keep")) {
            console.log(label, "--drop-old: nothing to remove")
            return 0
        }
        const typed = await askLine(`This cannot be undone. Type the tenant name (${name}) to remove them: `)
        if (_.trim(typed ?? "") !== name) {
            console.error(clc.red("[tenant move]"), `--drop-old: the typed name did not match; nothing was removed (the move is done)`)
            return 1
        }
        const result = await ExecuteDropOld(client, plan)
        audit({
            command: "tenant move --drop-old", tenant: name, from, removed: true, dropped_schemas: result.droppedSchemas, dropped_roles: result.droppedRoles,
            revoked_connect: result.revoked, failed: result.failed.length,
        })
        for (const s of result.droppedSchemas) { console.log(clc.green("[tenant move]"), `removed schema ${s}`) }
        for (const r of result.droppedRoles) { console.log(clc.green("[tenant move]"), `removed role ${r}`) }
        for (const r of result.revoked) { console.log(clc.green("[tenant move]"), `revoked CONNECT on database ${plan.database} from ${r}`) }
        for (const f of result.failed) { console.error(clc.red("[tenant move]"), `--drop-old: could not remove ${f}`) }
        if (!_.isEmpty(result.failed)) {
            console.error(clc.red("[tenant move]"), `--drop-old: some of the old target was not removed (the move is done). Remove the rest in ${from} by hand`)
            return 1
        }
        return 0
    } catch (e) {
        console.error(clc.red("[tenant move]"), `--drop-old failed (${errorText(e)}); the move is done. Check ${from} by hand`)
        return 1
    } finally {
        await client.end()
    }
}

/**
 * SECURITY (certificate trust, granting privileges): `tenant move <name>` changes a tenant's connection target (host, port, database).
 * Steps: 1 show current and next -> 2 certificate (planMoveSsl) -> 3-4 the same preparation as tenant setup (as the admin user; gives the connection user and render user LOGIN and a password,
 * and asks about anything missing from render_select) -> 5 rewrites that tenant's block in servers.yaml (lock, .bak, not written if it changed after it was read) ->
 * 6 reload (skipped with --no-reload) -> 8 audit. The old destination is left alone by default.
 * --copy-system copies the old DB's ledger (layer definitions and map styles) after step 4 (copySystemFromOld).
 * --drop-old, after reload succeeds, drops the old DB's tile-server schemas and this tenant's roles (dropOldTarget).
 * When servers.yaml is in SSM (TILE_SERVER_SERVERS_SSM), step 5 rewrites the parameter holding that tenant (moveSsmPlan, writeMovedSsm).
 * User, password, system_schema, render, render_select, auth and api_key_sha256 are carried over. system_role can be changed with --system-role
 * (on a different database of the same server, the owner role also owns the schemas of the old database, so it stops at the check of whether it may become the owner).
 */
const tenantMove = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({
        args,
        options: {
            ...suOptions, host: { type: "string" }, port: { type: "string" }, database: { type: "string" }, "system-role": { type: "string" },
            ca: { type: "string" }, "ca-fingerprint": { type: "string" }, servername: { type: "string" },
            yes: { type: "boolean" }, "no-reload": { type: "boolean" }, "allow-missing-select": { type: "boolean" },
            "copy-system": { type: "boolean" }, "drop-old": { type: "boolean" }, "old-su-user": { type: "string" }, "old-su-password": { type: "string" },
        },
        strict: true, allowPositionals: true,
    })
    if (positionals.length !== 1) { fail("specify exactly one tenant name") }
    const name = positionals[0]
    if (name === DEFAULT_TENANT) { fail("tenant move is for servers.yaml tenants (default is db.yaml)") }
    if (values.host === undefined && values.port === undefined && values.database === undefined) { fail("specify at least one of --host, --port and --database") }
    for (const k of ["host", "database", "servername", "su-user", "system-role", "old-su-user"] as const) {
        if (values[k] !== undefined && !_.trim(values[k])) { fail(`--${k} needs a value`) }
    }
    if (values.ca !== undefined && values["ca-fingerprint"] !== undefined) { fail("--ca and --ca-fingerprint cannot be used together") }
    if (values["ca-fingerprint"] !== undefined && !/^[0-9a-f]{64}$/.test(NormalizeFingerprint(values["ca-fingerprint"]))) { fail("--ca-fingerprint must be a SHA-256 fingerprint (64 hex digits, colons allowed)") }
    if (values["su-password"] !== undefined && values["su-user"] === undefined) { fail("--su-password requires --su-user") }
    if (!values["drop-old"] && (values["old-su-user"] !== undefined || values["old-su-password"] !== undefined)) { fail("--old-su-user and --old-su-password are for --drop-old") }
    if (values["drop-old"]) {
        // The old target is dropped only after reload has been applied to all tasks
        if (values["no-reload"]) { fail("--drop-old removes the old target only after reload succeeds; it cannot be used with --no-reload") }
        if (values["old-su-user"] === undefined && values["su-user"] === undefined) { fail("--drop-old needs an admin user of the old server (--old-su-user, or --su-user for the same name)") }
        if (values["old-su-password"] !== undefined && values["old-su-user"] === undefined) { fail("--old-su-password requires --old-su-user") }
        // It cannot be undone, so the user types the tenant name (--yes does not skip it). Without a terminal, stop before changing anything
        if (!process.stdin.isTTY) { fail("--drop-old asks you to type the tenant name before removing anything; run it in a terminal (this is not a TTY)") }
    }
    const port = values.port === undefined ? undefined : Number(values.port)
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) { fail("--port must be an integer between 1 and 65535") }
    let caPem: string | undefined
    if (values.ca !== undefined) {
        try {
            caPem = readFileSync(values.ca, "utf-8")
            new X509Certificate(caPem)
        } catch (e) {
            fail(`--ca must be a PEM certificate file (${errorText(e)})`)
        }
    }
    // With SSM, fetch it again here and remember the version read (run does not fetch for tenant move, so what was read and what is written back come from the same source)
    const ssm = await PullServersYaml()

    const yamlPath = path.resolve(process.env.CONFIG_DIR ?? "", "servers.yaml")
    const text = existsSync(yamlPath) ? readFileSync(yamlPath, "utf-8") : ""
    const current = (text.trim() ? ParseYaml(text) : false) as Record<string, unknown> | false
    if (!current || !_.isPlainObject(current)) {
        console.error(clc.red("[tenant move]"), "cannot read servers.yaml (missing, empty or invalid YAML)")
        return 1
    }
    const rawEntry = current[name] as Record<string, unknown> | undefined
    if (!_.isPlainObject(rawEntry) || !_.isPlainObject(rawEntry!.db)) { fail(`tenant ${name} not found in servers.yaml (or it has no db)`) }
    BootstrapConfig({ redis: false })
    // With a servers.yaml whose secrets are encrypted, the decrypted values are used for connecting. What is written to the file is the value as read (ciphertext, ${KZ_ENV_...})
    const decrypted = ConfigPeek<Record<string, unknown>>("servers")
    const decEntry = decrypted && _.isPlainObject(decrypted[name]) ? decrypted[name] as Record<string, unknown> : rawEntry!
    const oldDb = ExpandDeep(decEntry.db) as Record<string, unknown>
    const oldPort = _.toNumber(oldDb.port) || 5432
    const host = values.host ?? String(oldDb.host ?? "")
    const newPort = port ?? oldPort
    const database = values.database ?? String(oldDb.database ?? "")
    const from = `${oldDb.host}:${oldPort}/${oldDb.database}`
    const to = `${host}:${newPort}/${database}`
    if (from === to) { fail(`the new target is the same as the current one (${from})`) }
    console.log(`[tenant move] ${name}: ${from} → ${to} (schema ${oldDb.system_schema})`)
    if (values["system-role"] !== undefined) { console.log(`[tenant move] system_role: ${oldDb.system_role ?? "(none)"} → ${values["system-role"]}`) }

    // The old destination (read by --copy-system, dropped by --drop-old). In this process's registry the tenant's name points to the new destination, so it is registered under another name (one that cannot be written in servers.yaml)
    const oldAlias = `${name}.old`
    const schema = String(oldDb.system_schema)
    const prefix = String(oldDb.system_prefix ?? "")
    if (values["copy-system"] || values["drop-old"]) { RegisterTenant(oldAlias, oldDb as unknown as DBOptions) }
    // --copy-system: read the old DB's version and ledger first (if it cannot be read or the version differs, stop before changing anything)
    const ledger = values["copy-system"] ? await readOldLedger({ oldAlias, name, from, schema, prefix }) : null
    if (values["copy-system"] && !ledger) { return 1 }
    // --drop-old: first check that the old server's admin user can connect (so a mistyped password is not noticed only after the switch).
    // Without --old-su-user, the same name as --su-user is used. --su-password is used only for the same host and port (it is never sent to another host).
    const oldSuUser = values["old-su-user"] ?? values["su-user"]
    const oldSuPassword = values["old-su-password"]
        ?? (values["old-su-user"] === undefined && `${host}:${newPort}` === `${oldDb.host}:${oldPort}` ? values["su-password"] : undefined)
    const connectOldAsSu = () => RunInTenant(oldAlias, () => GetClient(undefined, false, { connection: { user: oldSuUser, password: SuPassword(oldSuPassword) } }))
    let oldIdentity: DbIdentity | null = null
    if (values["drop-old"]) {
        try {
            const c = await connectOldAsSu()
            try { oldIdentity = await DbIdentityOf(c) } finally { await c.end() }
        } catch (e) {
            console.error(clc.red("[tenant move]"), `--drop-old: cannot connect to ${from} as ${oldSuUser} (${errorText(e)}); nothing changed`)
            return 1
        }
    }

    // 2 certificate
    const ssl = await planMoveSsl(host, newPort, (rawEntry!.db as Record<string, unknown>).ssl, { ca: caPem, caFingerprint: values["ca-fingerprint"], servername: values.servername })
    if (!ssl) { return 1 }

    // The new block (only host, port, database and ssl change; omitted ones keep the values as read)
    const moved = (entry: Record<string, unknown>): Record<string, unknown> => {
        const next = _.cloneDeep(entry) as { db: Record<string, unknown> }
        if (values.host !== undefined) { next.db.host = values.host }
        if (port !== undefined) { next.db.port = port }
        if (values.database !== undefined) { next.db.database = values.database }
        if (values["system-role"] !== undefined) { next.db.system_role = values["system-role"] }
        if (ssl.raw === undefined) { delete next.db.ssl } else { next.db.ssl = ssl.raw }
        return next
    }
    const nextEntry = moved(rawEntry!)
    const nextDecrypted = { ...(decrypted || current), [name]: moved(decEntry) }
    // The following preparation and the reload check use the new destination (this process's registry is built from the new block)
    LoadServers({ quiet: true, raw: nextDecrypted })
    const problems = PlanServersReload(nextDecrypted).errors.filter(e => e.startsWith(`tenant "${name}"`))
    if (!_.isEmpty(problems)) {
        for (const p of problems) { console.error(clc.red("[tenant move]"), p) }
        console.error(clc.red("[tenant move]"), "nothing changed")
        return 1
    }
    const block = DumpYaml({ [name]: nextEntry })
    // With SSM, replace inside the value of the parameter holding that tenant (other parameters and other tenants' rows are untouched)
    const ssmPlan = ssm ? await moveSsmPlan(ssm, text, name, block) : null
    if (ssm && !ssmPlan) { return 1 }
    const nextText = ssmPlan ? ssmPlan.nextText : replaceTenantBlock(text, name, block)
    if (nextText === null || !_.isEqual(ParseYaml(nextText), { ...current, [name]: nextEntry })) {
        console.error(clc.red("[tenant move]"), `the block of this tenant in ${ssmPlan ? `SSM parameter ${ssmPlan.parameter.name}` : "servers.yaml"} cannot be replaced automatically (flow style, anchors, a duplicated key, etc.); nothing changed. Edit it by hand`)
        return 1
    }
    if (ssmPlan && Buffer.byteLength(ssmPlan.value) > ssmPlan.meta.limit) {
        console.error(clc.red("[tenant move]"), `the new value of SSM parameter ${ssmPlan.parameter.name} would be ${Buffer.byteLength(ssmPlan.value)} bytes, over the ${ssmPlan.meta.limit} bytes of a ${ssmPlan.meta.tier} parameter; nothing changed. Move some tenants to other parameters (TILE_SERVER_SERVERS_SSM ending with /)`)
        return 1
    }
    const where = ssmPlan ? `SSM parameter ${ssmPlan.parameter.name}` : "servers.yaml"
    const extras = _.compact([
        ledger ? `--copy-system: then copy ${ledger.counts.map_configs} layer definitions and ${ledger.counts.map_styles} map styles from ${from} (only if ${to} has none)` : null,
        values["drop-old"] ? `--drop-old: after reload succeeds, list what to remove in ${from} and ask you to type ${name}` : null,
    ]).map(l => `\n${l}`).join("")
    if (!await confirm(`New block in ${where} (then prepare the new DB as tenant setup does):\n${DumpYaml({ [name]: shownEntry(nextEntry, ssl.caFingerprint) as Record<string, unknown> }).trimEnd()}${extras}`, values.yes)) {
        console.log("[tenant move] cancelled; nothing changed")
        return 1
    }

    // 3-4 preparation (the same as tenant setup; it asks about anything missing from render_select, and --yes does not continue past it)
    const onMissingSelect = async (missing: string[]): Promise<boolean> => {
        console.log(clc.yellow("[tenant move]"), `render_select has relations that do not exist in ${to}: ${missing.join(", ")}`)
        console.log(clc.yellow("[tenant move]"), "if you continue, layers that read them will fail to render until they exist (then run kazamap-tile tenant grant)")
        if (values["allow-missing-select"]) { return true }
        return askYesNo("Continue without them?", "add --allow-missing-select to continue without them (this is not a TTY); nothing changed")
    }
    try {
        const after = await RunInTenant(name, () => SetupCurrentTenant({ suUser: values["su-user"], suPassword: values["su-password"], onMissingSelect }))
        if (after.status !== "ok") {
            console.error(clc.red("[tenant move]"), `version mismatch in ${to} (${after.status}, system ${after.system ?? "-"}); ${where} not changed`)
            return 1
        }
        if (ledger && after.db !== ledger.version) {
            console.error(clc.red("[tenant move]"), `--copy-system: ${to} is version ${after.db ?? "none"} but ${from} is ${ledger.version}; copy only between the same version. Run kazamap-tile migrate --tenant ${name} on the old target first; ${where} not changed`)
            return 1
        }
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        console.error(clc.red("[tenant move] failed"), `${name}: ${message}; ${where} not changed`)
        // On the same server (roles are server-wide), the owner role also owns the schemas of the old database, so it stops at the check of whether it may become the owner
        if (message.startsWith("db_owner_role_not_allowed") && values["system-role"] === undefined && `${host}:${newPort}` === `${oldDb.host}:${oldPort}`) {
            console.error(clc.yellow("[tenant move]"), `on the same server, the owner role ${oldDb.system_role} also owns the schemas in ${oldDb.database}. Pass --system-role <new owner role> (tenant move creates it)`)
        }
        return 1
    }

    // --drop-old: if the old and new destinations are the same database (host name or IP aliases), dropping the old one would drop the new one. Stop before writing
    // (dropOldTarget checks again right before dropping).
    if (values["drop-old"]) {
        try {
            const newIdentity = await RunInTenant(name, async () => {
                const c = await GetClient()
                try { return await DbIdentityOf(c) } finally { await c.end() }
            })
            if (SameDatabase(newIdentity, oldIdentity!)) {
                console.error(clc.red("[tenant move]"), `--drop-old: ${from} and ${to} are the same database (${newIdentity.database} on the same server); removing the old target would remove the new one. Run again without --drop-old; ${where} not changed`)
                return 1
            }
        } catch (e) {
            console.error(clc.red("[tenant move]"), `--drop-old: cannot compare ${from} with ${to} (${errorText(e)}); ${where} not changed`)
            return 1
        }
    }
    // --copy-system: after preparation and before writing. The rows are re-read just before copying (so what the api saved while waiting for confirmation input or during preparation is copied too)
    if (ledger) {
        const fresh = await readOldLedger({ oldAlias, name, from, schema, prefix, tail: `${where} not changed (${to} is already prepared)` })
        if (!fresh || !await copySystemFromOld({ name, from, to, schema, prefix, ledger: fresh, suUser: values["su-user"], suPassword: values["su-password"], where })) { return 1 }
    }

    // 5 write the block
    const prepared = `${to} is already prepared${ledger ? " (with the copied layer definitions; run again without --copy-system)" : ""}; running tenant move again is safe`
    let goBack = "put servers.yaml.bak back"
    if (ssmPlan) {
        const written = await writeMovedSsm(ssmPlan, prepared)
        if (!written) { return 1 }
        const { name: param, version } = ssmPlan.parameter
        goBack = `put version ${version} of SSM parameter ${param} back (aws ssm get-parameter --name '${param}:${version}' --with-decryption)`
        audit({ command: "tenant move", tenant: name, from, to, tls: ssl.how, ca_sha256: ssl.caFingerprint, ssm_parameter: param, ssm_version_from: version, ssm_version_to: written.version })
        if (written.version !== version + 1) {
            // The version matched when re-read but the written version is not +1: someone else wrote between the re-read and the write. We cannot tell which one remains, so reload is not run
            console.error(clc.red("[tenant move]"), `SSM parameter ${param} is now version ${written.version}, not ${version + 1}: someone else wrote it at the same time. `
                + `Compare versions ${version + 1}..${written.version} (aws ssm get-parameter-history --name '${param}' --with-decryption), fix the value, then run kazamap-tile reload`)
            return 1
        }
        console.log(clc.green("[tenant move] done"), `SSM parameter ${param} now points ${name} to ${to} (version ${written.version}; to go back, ${goBack})`)
        // The next reload and tenant list read this task's file, so fetch it again (even on failure SSM has already been written; reload fetches again)
        await PullServersYaml().catch(e => console.error(clc.yellow("[tenant move]"), (e as Error).message))
    } else {
        if (!writeServersYaml(yamlPath, text, nextText, "[tenant move]", `servers.yaml not changed (${prepared})`)) { return 1 }
        audit({ command: "tenant move", tenant: name, from, to, tls: ssl.how, ca_sha256: ssl.caFingerprint })
        console.log(clc.green("[tenant move] done"), `servers.yaml now points ${name} to ${to} (previous file saved as servers.yaml.bak)`)
    }
    if (!values["drop-old"]) {
        console.log(`[tenant move] the old target ${from} was left as it is (its tile-server schema and roles). Remove them by hand when they are no longer needed`)
    }

    // 6 reload
    if (values["no-reload"]) {
        console.log("Next: kazamap-tile reload")
        return 0
    }
    let code: number
    try {
        code = await controlCommand("reload", [])
    } catch (e) {
        if (!(e instanceof UsageError)) { throw e }
        console.error(clc.red("[reload]"), e.message)
        code = 1
    }
    if (code !== 0) {
        console.error(clc.yellow("[tenant move]"), `${where} already points to ${to}, but running tile-servers may still use ${from}. `
            + `Fix the problem and run kazamap-tile reload, or ${goBack}`)
        if (values["drop-old"]) { console.error(clc.yellow("[tenant move]"), `--drop-old: the old target ${from} was not removed (reload did not succeed on every task)`) }
        return code
    }
    // 7 drop the old destination (only after reload has been applied to all tasks)
    if (values["drop-old"]) {
        return dropOldTarget({ name, oldAlias, from, to, schema, prefix, oldDb, nextServers: nextDecrypted, connect: connectOldAsSu })
    }
    return code
}

/** Commands that do not fetch servers.yaml from SSM (TILE_SERVER_SERVERS_SSM) again (they do not read servers.yaml, or they write to the file). */
const NO_PULL_COMMANDS = ["queue", "servers", "help", "--help", "-h"]

const run = async (argv: string[]): Promise<number> => {
    const [command, sub, ...rest] = argv
    if (command === "servers" && sub === "pull") {
        if (!_.isEmpty(rest)) { fail(`unknown arguments: ${rest.join(" ")}`) }
        if (!ServersSsmParameter()) { fail("TILE_SERVER_SERVERS_SSM (name of the SSM parameter holding servers.yaml) is not set") }
        await PullServersYaml()
        console.log(clc.green("[servers pull]"), `wrote servers.yaml from SSM parameter ${ServersSsmParameter()}`)
        return 0
    }
    // With SSM, fetch before reading (so checks use the value its owner changed; if it cannot be fetched, nothing runs)
    // tenant move fetches it by itself (to remember the version it read and write back)
    if (ServersSsmParameter() && command !== undefined && !NO_PULL_COMMANDS.includes(command) && !(command === "tenant" && ["add", "move"].includes(sub))) {
        await PullServersYaml()
    }
    if (command === "config" && sub === "check") { return configCheck(rest) }
    if (command === "config" && sub === "rekey") { return configRekey(rest) }
    if (command === "tenant" && sub === "list") { return tenantList(rest) }
    if (command === "tenant" && sub === "add") { return tenantAdd(rest) }
    if (command === "tenant" && sub === "setup") { return tenantSetup(rest) }
    if (command === "tenant" && sub === "grant") { return tenantGrant(rest) }
    if (command === "tenant" && sub === "move") { return tenantMove(rest) }
    if (command === "migrate") { return migrate(argv.slice(1)) }
    if (command === "status") { return status(argv.slice(1)) }
    if (command === "queue" && sub === "list") { return queueList(rest) }
    if (command === "queue" && sub === "retry") { return queueRetry(rest) }
    if (command === "queue" && sub === "clean") { return queueClean(rest) }
    if (command === "reload" || command === "restart") { return controlCommand(command, argv.slice(1)) }
    if (["help", "--help", "-h", undefined].includes(command)) {
        console.log(USAGE)
        return command === undefined ? 1 : 0
    }
    return fail(`unknown command: ${argv.join(" ")}`)
}

const main = async (): Promise<void> => {
    let code = 1
    try {
        code = await run(process.argv.slice(2))
    } catch (e) {
        if (e instanceof UsageError || (e as { code?: string })?.code?.startsWith("ERR_PARSE_ARGS")) {
            console.error(clc.red("[kazamap-tile]"), (e as Error).message)
            console.error(USAGE)
        } else {
            console.error(clc.red("[kazamap-tile] failed"), e)
        }
        code = 1
    }
    await _.swallow(() => CloseQueue())
    await _.swallow(() => DBClose())
    await _.swallow(() => RedisClose())
    process.exit(code)
}

void main()
