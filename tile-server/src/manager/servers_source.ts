import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import _ from "ansuko"
import { ParseYaml } from "kazamap-shared/helpers/config"

// Reads and writes servers.yaml in SSM Parameter Store when it is the source (TILE_SERVER_SERVERS_SSM).
// The SSM value is the original and CONFIG_DIR/servers.yaml is a copy pulled from it.
//
/**
 * Name of the SSM Parameter Store parameter holding servers.yaml (env `TILE_SERVER_SERVERS_SSM`).
 * A name ending in `/` is a path: its direct child parameters are joined in name order into one servers.yaml
 * (for when one parameter's 4 KB / 8 KB limit is too small).
 * null when not set (only the file CONFIG_DIR/servers.yaml is used).
 */
export const ServersSsmParameter = (): string | null => _.trim(process.env.TILE_SERVER_SERVERS_SSM) || null

/** Short error label (name or code). Never includes values or parameter contents */
const errorCode = (e: unknown): string => {
    const err = e as { name?: string, Code?: string, code?: string }
    return err?.Code ?? err?.code ?? err?.name ?? "error"
}

/** A servers.yaml parameter read from SSM, with its version (used on write-back to detect changes made after reading) */
export type SsmServersParameter = { name: string, value: string, version: number }
/** servers.yaml read from SSM (isPath: the name is a path ending in `/`; parameters are in name order) */
export type SsmServers = { isPath: boolean, parameters: SsmServersParameter[] }

/**
 * Builds the servers.yaml file contents from SSM parameters (what PullServersYaml writes; also used to check tenant move write-back).
 * For a path, parameters are joined in name order, each preceded by a `# <name>` line. Ends with exactly one newline.
 */
export const ComposeServersYaml = (ssm: SsmServers): string => {
    const value = ssm.isPath
        ? _.sortBy(ssm.parameters, "name").map(p => `# ${p.name}\n${p.value.endsWith("\n") ? p.value : `${p.value}\n`}`).join("")
        : ssm.parameters[0]?.value ?? ""
    return value.endsWith("\n") ? value : `${value}\n`
}

/**
 * SECURITY (config loading): only with SSM, writes the parameter value (SecureString decrypted) as is to CONFIG_DIR/servers.yaml
 * (written to a temp file, then renamed; mode 0600; comments kept as written in SSM). SSM is the source and the file is its copy:
 * it is pulled again before startup (`kazamap-tile servers pull` in docker-entrypoint.sh), before CLI config check, reload and restart,
 * and before each task's reload and restart check.
 * For a path (a name ending in `/`), the direct child parameters (deeper levels are not read) are joined in name order,
 * each preceded by a `# <name>` line. Each must be block-style YAML listing tenants (a tenant in two parameters is rejected as a
 * duplicate key when read). Before joining, each is parsed on its own; if one is not a tenant mapping (a non-empty mapping whose
 * first line is not indented; comment-only ones pass), its name is reported and this throws. Otherwise a parameter starting with
 * an indented line would silently be read as part of the previous parameter's last tenant. Contents are never shown (they hold secrets).
 * Throws when the path has no children, so a mistyped name cannot drop every tenant.
 * Without SSM it does nothing (null). On success returns the parameters read (with versions). On failure throws and the file is
 * left as it was. Messages carry only the parameter name and the error code.
 * When changing: keep the contents out of errors and logs, and keep the per-parameter shape check before joining.
 */
export const PullServersYaml = async (): Promise<SsmServers | null> => {
    const name = ServersSsmParameter()
    if (!name) { return null }
    const isPath = name.endsWith("/")
    const parameters: SsmServersParameter[] = []
    try {
        // Loaded only when used, so setups without SSM (and dev containers without the SDK) still start
        const { SSMClient, GetParameterCommand, GetParametersByPathCommand } = await import("@aws-sdk/client-ssm")
        const client = new SSMClient({})
        try {
            if (isPath) {
                let token: string | undefined
                do {
                    const page = await client.send(new GetParametersByPathCommand({ Path: name.replace(/\/+$/, ""), Recursive: false, WithDecryption: true, NextToken: token }))
                    for (const p of page.Parameters ?? []) { parameters.push({ name: p.Name ?? "", value: p.Value ?? "", version: p.Version ?? 0 }) }
                    token = page.NextToken
                } while (token)
            } else {
                const p = (await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }))).Parameter
                if (!_.isNil(p?.Value)) { parameters.push({ name: p.Name ?? name, value: p.Value, version: p.Version ?? 0 }) }
            }
        } finally {
            client.destroy()
        }
    } catch (e) {
        throw new Error(`could not read servers.yaml from SSM ${isPath ? "path" : "parameter"} ${name} (${errorCode(e)})`)
    }
    const malformed = !isPath ? [] : parameters.filter(p => {
        // Indented lines alone still parse as a mapping, so also check that the first line (skipping blanks and comments) is not indented.
        // Comment-only parameters pass (for example a header parameter that only holds a heading and keeps the path non-empty)
        const first = p.value.split("\n").find(l => l.trim() !== "" && !l.trimStart().startsWith("#"))
        if (first === undefined) { return false }
        const v = ParseYaml(p.value)
        return /^\s/.test(first) || !_.isPlainObject(v) || _.isEmpty(v)
    }).map(p => p.name)
    if (!_.isEmpty(malformed)) {
        throw new Error(`SSM path ${name} has parameters that are not a mapping of tenant names on their own: ${_.sortBy(malformed).join(", ")}`)
    }
    if (_.isEmpty(parameters)) { throw new Error(isPath ? `SSM path ${name} has no parameters` : `SSM parameter ${name} has no value`) }
    const ssm: SsmServers = { isPath, parameters: _.sortBy(parameters, "name") }
    const yamlPath = path.resolve(process.env.CONFIG_DIR ?? "", "servers.yaml")
    const tmpPath = `${yamlPath}.${process.pid}.tmp`
    try {
        // Creates the directory if missing (for example an empty per-task volume on ECS)
        mkdirSync(path.dirname(yamlPath), { recursive: true })
        writeFileSync(tmpPath, ComposeServersYaml(ssm), { mode: 0o600 })
        renameSync(tmpPath, yamlPath)
    } catch (e) {
        rmSync(tmpPath, { force: true })
        throw new Error(`could not write ${yamlPath} (${errorCode(e)})`)
    }
    return ssm
}

/** Maximum value size of one SSM parameter (bytes; Standard 4 KB, Advanced 8 KB) */
const SSM_VALUE_LIMIT: Record<string, number> = { Standard: 4096, Advanced: 8192 }

/** A parameter's current version and settings (type, KMS key, tier, description), checked before write-back. From the latest version in GetParameterHistory (the value is not read) */
export type SsmParameterMeta = { name: string, version: number, type: string, keyId?: string, tier: string, description?: string, limit: number }

/**
 * SECURITY (config writing): reads a parameter's current version and settings. GetParameter does not tell the KMS key or tier,
 * so the newest version in GetParameterHistory is used (the value is not decrypted). The task role needs only
 * ssm:GetParameterHistory on that parameter; permissions that cannot be limited to one parameter (like DescribeParameters) are not used.
 * Throws when it cannot read (with only the name and error code).
 */
export const SsmParameterMetaOf = async (name: string): Promise<SsmParameterMeta> => {
    try {
        const { SSMClient, GetParameterHistoryCommand } = await import("@aws-sdk/client-ssm")
        const client = new SSMClient({})
        try {
            const history: { Version?: number, Type?: string, KeyId?: string, Tier?: string, Description?: string }[] = []
            let token: string | undefined
            do {
                const page = await client.send(new GetParameterHistoryCommand({ Name: name, WithDecryption: false, MaxResults: 50, NextToken: token }))
                history.push(...(page.Parameters ?? []))
                token = page.NextToken
            } while (token)
            const last = _.maxBy(history, h => h.Version ?? 0)
            if (!last) { throw Object.assign(new Error("no history"), { name: "ParameterNotFound" }) }
            const tier = last.Tier ?? "Standard"
            return {
                name, version: last.Version ?? 0, type: last.Type ?? "", keyId: last.KeyId || undefined, tier,
                description: last.Description || undefined, limit: SSM_VALUE_LIMIT[tier] ?? SSM_VALUE_LIMIT.Standard,
            }
        } finally {
            client.destroy()
        }
    } catch (e) {
        throw new Error(`could not read the version of SSM parameter ${name} (${errorCode(e)})`)
    }
}

/**
 * SECURITY (config writing): overwrites a parameter (used only by tenant move). Type, KMS key, tier and description stay as in meta
 * (read just before writing); the key read is passed on because omitting it for a SecureString switches to the default aws/ssm key.
 * The value is written as is (no newline added). SSM has no conditional write, so the caller checks the version just before
 * and checks that the version after writing is the version read + 1. Returns the new version. Throws when it cannot write
 * (with only the name and error code).
 */
export const PutSsmParameter = async (meta: SsmParameterMeta, value: string): Promise<number> => {
    try {
        const { SSMClient, PutParameterCommand } = await import("@aws-sdk/client-ssm")
        const client = new SSMClient({})
        try {
            const res = await client.send(new PutParameterCommand({
                Name: meta.name, Value: value, Type: meta.type as "String" | "SecureString", Overwrite: true,
                Tier: meta.tier as "Standard" | "Advanced",
                ...(meta.type === "SecureString" && meta.keyId ? { KeyId: meta.keyId } : {}),
                ...(meta.description ? { Description: meta.description } : {}),
            }))
            return res.Version ?? 0
        } finally {
            client.destroy()
        }
    } catch (e) {
        throw new Error(`could not write SSM parameter ${meta.name} (${errorCode(e)})`)
    }
}
