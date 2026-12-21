// Bridge between stdio and the kazamap /mcp endpoint (remote MCP, Streamable HTTP).
//
// Holds no tool or resource definitions: it POSTs each JSON-RPC message from stdin to /mcp as is and writes the replies to stdout.
// Tools always come from the server, so the tool list does not drift when the bridge and kazamap versions differ.
//
// - Transport is the SDK v2 StreamableHTTPClientTransport: requests of the 2026-07-28 version (the version is in _meta) get MCP-Protocol-Version, Mcp-Method and
//   Mcp-Name headers from the body; 2025-style requests (starting with initialize) do not. For 2025-style, the version from the initialize result is put on later request headers.
// - Redirects follow the SDK default (same origin only). A redirect to another origin is not followed, so the key and body are never sent to the target.
// - If one request fails over HTTP, a JSON-RPC error is returned for that request id (the key value is never put in the message). A failed notification is only logged to stderr.
// - stdout carries only MCP traffic; logs go to stderr.

import { ReadBuffer, serializeMessage, StreamableHTTPClientTransport, type JSONRPCMessage } from "@modelcontextprotocol/client"

export interface McpBridgeOptions {
    /** Where to connect (<api>/mcp). */
    endpoint: URL
    /** Put into Authorization: Bearer (kz_...). */
    apiKey: string
    stdin?: NodeJS.ReadableStream
    stdout?: NodeJS.WritableStream
    log?: (message: string) => void
}

/** JSON-RPC "server error" (-32000 to -32099 is left to the implementation). */
const BRIDGE_ERROR = -32000

const isRequest = (m: JSONRPCMessage): m is JSONRPCMessage & { id: string | number, method: string } =>
    "method" in m && "id" in m && m.id !== undefined
const isResponse = (m: JSONRPCMessage): m is JSONRPCMessage & { id: string | number } =>
    !("method" in m) && "id" in m

/** Turns an HTTP failure into wording the user can act on. The key value never appears: the SDK message has only the response body and status. */
const describe = (endpoint: URL, error: unknown) => {
    const status = (error as { status?: number })?.status
    const text = (error as Error)?.message ?? String(error)
    if (status === 401) { return `kazamap did not accept the API key (401) at ${endpoint.href}. Check KAZAMAP_API_KEY: it may be revoked, expired, or for another kazamap.` }
    if (status === 403) { return `kazamap refused the request (403) at ${endpoint.href}: ${text}` }
    if (/redirect/i.test(text)) { return `${endpoint.href} answered with a redirect, which kazamap-mcp does not follow. Set KAZAMAP_URL (or KAZAMAP_API_URL) to the address that serves the API directly. (${text})` }
    if (status === 404 || status === 405) { return `${endpoint.href} is not a kazamap MCP endpoint (${status}). Check KAZAMAP_URL (or KAZAMAP_API_URL); the kazamap may also be older than the remote MCP endpoint. (${text})` }
    return `Could not reach kazamap at ${endpoint.href}: ${text}`
}

/** Runs the bridge. Ends when stdin closes. */
export const RunMcpBridge = async ({ endpoint, apiKey, stdin = process.stdin, stdout = process.stdout, log = m => console.error(`[kazamap-mcp] ${m}`) }: McpBridgeOptions) => {
    const http = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { authorization: `Bearer ${apiKey}` } } })
    /** Id of the 2025-style initialize request (its result version goes on later headers). */
    const initializeIds = new Set<string | number>()

    const write = (m: JSONRPCMessage) => { stdout.write(serializeMessage(m)) }

    http.onmessage = (m: JSONRPCMessage) => {
        if (isResponse(m) && initializeIds.delete(m.id)) {
            const version = (m as { result?: { protocolVersion?: unknown } }).result?.protocolVersion
            if (typeof version === "string") { http.setProtocolVersion(version) }
        }
        write(m)
    }
    // A failed request is answered in the send catch. What reaches here is e.g. the GET SSE (after a 2025-style initialized; kazamap answers 405), which does not affect the flow.
    http.onerror = () => undefined
    await http.start()

    const forward = async (m: JSONRPCMessage) => {
        if (isRequest(m) && m.method === "initialize") { initializeIds.add(m.id) }
        try {
            await http.send(m)
        } catch (e) {
            const message = describe(endpoint, e)
            if (isRequest(m)) {
                initializeIds.delete(m.id)
                write({ jsonrpc: "2.0", id: m.id, error: { code: BRIDGE_ERROR, message } } as JSONRPCMessage)
            }
            log(message)
        }
    }

    const buffer = new ReadBuffer()
    await new Promise<void>(resolve => {
        stdin.on("data", (chunk: Buffer) => {
            try {
                buffer.append(chunk)
            } catch (e) {
                // A line exceeded the limit (SDK default). The buffered part has been dropped.
                log((e as Error).message)
                return
            }
            for (;;) {
                let m: JSONRPCMessage | null
                try {
                    m = buffer.readMessage()
                } catch (e) {
                    // A line that is not JSON-RPC is dropped alone (it cannot be answered because the peer id is unknown).
                    log(`ignored a line from the client that is not JSON-RPC: ${(e as Error).message}`)
                    continue
                }
                if (!m) { break }
                void forward(m)
            }
        })
        stdin.on("end", resolve)
        stdin.on("close", resolve)
    })
    await http.close()
}
