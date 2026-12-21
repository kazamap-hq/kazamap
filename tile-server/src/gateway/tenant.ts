import { Request, Response, NextFunction } from "express"
import { RunInDbGeneration, RunInTenant } from "kazamap-shared/helpers/db"
import { TENANT_NAME_RE, Tenant, TenantOf } from "@src/manager/servers"

export type TenantRequest = Request & { tenant?: Tenant }

/**
 * SECURITY (tenant isolation): entry point of `/v1/:tenant/...`. Looks up the tenant in the path in servers.yaml and runs the rest
 * in its context (RunInTenant) and connection generation (RunInDbGeneration). Every DB and setting downstream uses this set
 * (shared/helpers/db.ts).
 * - A malformed tenant name or one not in servers.yaml returns 404, before touching the DB or Redis
 * - A tenant with invalid settings returns 503 invalid_config (the reason is in the startup log, never in the response)
 */
const TenantGateway = (req: Request, res: Response, next: NextFunction) => {
    const name = String(req.params.tenant ?? "")
    const tenant = TENANT_NAME_RE.test(name) ? TenantOf(name) : undefined
    if (!tenant) {
        return res.status(404).json({ result: false, rows: [], position: "TENANT_GATEWAY", reason: "tenant_not_found" })
    }
    if (tenant.error) {
        return res.status(503).json({ result: false, rows: [], position: "TENANT_GATEWAY", reason: "invalid_config" })
    }
    (req as TenantRequest).tenant = tenant
    return RunInTenant(name, () => RunInDbGeneration(next))
}

export default TenantGateway
