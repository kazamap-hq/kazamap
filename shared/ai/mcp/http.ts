// Node handler for the API's /mcp (MCP Streamable HTTP).
//
// Wraps SDK v2's createMcpHandler (stateless in the 2026-07-28 spec version; 2025-era clients are accepted with the default
// legacy: "stateless") with toNodeHandler for express's (req, res).
// SECURITY (authentication): the caller (the API's AuthGateway and service/mcp.ts) authenticates and puts the verified result in
// req.auth (the SDK's AuthInfo). The SDK only passes req.auth on as McpRequestContext.authInfo and verifies nothing itself.
// When changing: never mount this handler on a route that has not authenticated first.

import { createMcpHandler, type AuthInfo, type McpRequestContext, type Server } from "@modelcontextprotocol/server"
import { toNodeHandler } from "@modelcontextprotocol/node"
import type { IncomingMessage, ServerResponse } from "node:http"

export type { AuthInfo } from "@modelcontextprotocol/server"

export interface KazamapMcpHttpOptions {
    /** Creates a server per request (authInfo is what the caller put in req.auth) */
    factory: (authInfo: AuthInfo) => Server
    /** Body size limit (bytes). It does not apply to bodies already read by express's bodyParser, so pass the same value to bodyParser */
    maxRequestBodySize: number
    onerror?: (error: Error) => void
}

export type KazamapMcpNodeHandler = (req: IncomingMessage & { auth?: AuthInfo }, res: ServerResponse, parsedBody?: unknown) => Promise<void>

/** Creates the handler called with express's (req, res, req.body) (one per process) */
export const CreateKazamapMcpNodeHandler = ({ factory, maxRequestBodySize, onerror }: KazamapMcpHttpOptions): KazamapMcpNodeHandler => {
    const handler = createMcpHandler((ctx: McpRequestContext) => {
        // SECURITY (authentication, fail closed): no server without authInfo. Tools could not call the API without a key anyway, but fail closed
        if (!ctx.authInfo) { throw new Error("MCP request without authInfo") }
        return factory(ctx.authInfo)
    }, {
        maxRequestBodySize,
        onerror,
        // responseMode stays the default auto (no progress notifications, so the result comes back as a single JSON)
    })
    return toNodeHandler(handler, { onerror, maxRequestBodySize }) as KazamapMcpNodeHandler
}
