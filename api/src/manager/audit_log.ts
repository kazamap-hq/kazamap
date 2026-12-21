import _ from "ansuko"
import { RequestEvent } from "@src/app"
import { AnyObject } from "kazamap-shared/types"

// Audit log lines for operations that write versions: who did it, with which key or grant, and as which role.
/** Who performed an operation (sign-in or API key) and the role at that time (which role the operation ran as) */
export interface AuditActor {
    uid: string | null
    /** The key's uid for API key requests (null for cookies) */
    apiKeyUid?: string | null
    /** The grant's uid for MCP OAuth token requests (absent otherwise) */
    mcpGrantUid?: string | null
    /** The current role (for background work that runs as the role recorded on what it made, that role) */
    pgRole: string | null
}

/** Builds the AuditActor of a request from its signed-in user */
export const AuditActorOf = (event: RequestEvent): AuditActor => {
    const user = event.userInfo?.user
    return { uid: user?.uid ?? null, apiKeyUid: user?.apiKeyUid ?? null, ...(user?.mcpGrantUid ? { mcpGrantUid: user.mcpGrantUid } : {}), pgRole: user?.pgRole ?? null }
}

/**
 * Records an operation that writes a version: one line in the api log (`[<position>_AUDIT]`) with who did what, with which key and as which role.
 * Not stored in a table (no immutable log table, no extra columns in user tables). Same shape as `[QUERIES_AUDIT]` of the query tab.
 * SECURITY (audit log): never put values, SQL text or secrets in detail.
 */
export const AuditLog = (position: string, kind: string, actor: AuditActor, detail: AnyObject = {}): void => {
    console.info(`[${position}_AUDIT]`, _.jsonStringify({
        kind, user_uid: actor.uid, api_key_uid: actor.apiKeyUid ?? null, ...(actor.mcpGrantUid ? { mcp_grant_uid: actor.mcpGrantUid } : {}), pg_role: actor.pgRole, ...detail,
    }))
}
