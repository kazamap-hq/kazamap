// Remote MCP (POST /mcp; /api/mcp from the web UI; MCP Streamable HTTP).
//
// - SECURITY (authentication): accepts only API keys (`Authorization: Bearer kz_...`) and OAuth access tokens (`kzat_...`).
//   Checking the key or token, the disable setting and the owner's state is done by the usual AuthGateway and router.
//   This only checks that a key or token was used; otherwise it returns 401 with WWW-Authenticate
//   (with resource_metadata when OAuth is enabled). When changing: never accept cookie sessions or IdP JWTs here.
// - Tools and resources are shared/ai/mcp/server.ts, the same as stdio (mcp/). Tools call this API itself (127.0.0.1, same port)
//   over HTTP with the received key as is, so every call goes through the usual endpoints, gateway and permissions.
//   This stays inside the same kazamap (same resource), so it is not the token passthrough (to another API) the spec forbids.
// - The web UI URL put before open_url is public_url, or the request Host when unset (the link goes back to the caller only,
//   so a forged Host affects only the caller; nginx passes $http_host with the port)
// - SECURITY (Origin): Origin is not checked, unlike the spec's MUST. Without a key the request gets 401, so DNS rebinding
//   gains nothing, and browser clients in CORS-enabled setups keep working. When changing: keep the key check before anything else.
// - This endpoint itself writes nothing (readOnly). Write checks still apply at the endpoints the tools call

import { CreateKazamapMcpNodeHandler, type AuthInfo } from "kazamap-shared/ai/mcp/http"
import { CreateKazamapMcpServer } from "kazamap-shared/ai/mcp/server"
import { FetchApiCaller } from "kazamap-shared/ai/tools"
import { AI_RELAY_MAX_BODY_BYTES } from "kazamap-shared/types/ai"
import type { ServiceType, HandleResponseRequestParams } from "@src/router"
import type { RequestEvent } from "@src/app"
import { AppOrigin } from "@src/manager/public_url"
import { McpWwwAuthenticate, RequestOrigin } from "@src/manager/mcp_oauth/policy"
import { API_KEY_PREFIX } from "kazamap-shared/types/api_keys"
import { MCP_ACCESS_TOKEN_PREFIX } from "kazamap-shared/types/mcp_oauth"
import { LoadGuide } from "@src/manager/guides"

/** Body size limit (4 MB, same as the in-app chat relay; the /mcp bodyParser in app.ts uses the same value) */
export const MCP_MAX_BODY_BYTES = AI_RELAY_MAX_BODY_BYTES

/** What goes in req.auth.extra (the factory builds the tool context from it) */
interface McpAuthExtra {
    /** API the tools call (this API itself) */
    selfBase: string
    /** Web UI URL put before open_url */
    origin: string
}

/** SECURITY (secrets in logs): logs only the error name and code. The message can contain URLs and header values, i.e. the key */
const errorSummary = (e: Error) => {
    const code = (e as { code?: unknown }).code
    return typeof code === "string" || typeof code === "number" ? `${e.name} (${code})` : e.name
}

let handler: ReturnType<typeof CreateKazamapMcpNodeHandler> | null = null
const mcpHandler = () => handler ??= CreateKazamapMcpNodeHandler({
    factory: (authInfo: AuthInfo) => {
        const extra = authInfo.extra as unknown as McpAuthExtra
        return CreateKazamapMcpServer({
            ctx: { api: FetchApiCaller(extra.selfBase, { apiKey: authInfo.token }), origin: extra.origin },
            loadGuide: LoadGuide,
            version: process.env.KAZAMAP_BUILD_ID || "dev",
        })
    },
    maxRequestBodySize: MCP_MAX_BODY_BYTES,
    onerror: e => console.error("[MCP]", errorSummary(e)),
})

const firstHeader = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim() || undefined

const serve = async ({ response }: HandleResponseRequestParams, event: RequestEvent) => {
    const user = event.userInfo?.user
    const bearer = firstHeader(event.headers.authorization)
    const key = bearer?.startsWith("Bearer ") ? bearer.slice(7).trim() : ""
    // Only requests with an API key or OAuth token (cookie sessions and IdP JWTs are not accepted)
    if (!user?.isApi || ![API_KEY_PREFIX, MCP_ACCESS_TOKEN_PREFIX].some(p => key.startsWith(p))) {
        response.status(401).setHeader("WWW-Authenticate", McpWwwAuthenticate(event))
        response.json({ result: false, position: "MCP", reason: "api_key_required" })
        return
    }
    const extra: McpAuthExtra = {
        selfBase: `http://127.0.0.1:${event.socket.localPort}`,
        origin: AppOrigin() ?? RequestOrigin(event),
    }
    const req = event as RequestEvent & { auth?: AuthInfo }
    req.auth = { token: key, clientId: user.mcpGrantUid ? `mcp_oauth:${user.mcpGrantUid}` : `api_key:${user.apiKeyUid ?? ""}`, scopes: [], extra: extra as unknown as Record<string, unknown> }
    // Passes the body read by bodyParser (if unread, the SDK reads it and checks Content-Type)
    await mcpHandler()(req, response, req.body)
}

const McpService = (): ServiceType => ({
    // The SDK returns 405 for GET and DELETE (session operations of the 2025 specs). They share this endpoint so the key check runs first
    post_index: [serve, { allowGuest: true, readOnly: true, handleResponse: true }],
    get_index: [serve, { allowGuest: true, handleResponse: true }],
    delete_index: [serve, { allowGuest: true, readOnly: true, handleResponse: true }],
})

export default McpService
