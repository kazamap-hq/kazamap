// Entry of @kazamap/mcp-server: a bridge between stdio and the kazamap /mcp endpoint.
// For clients such as Claude Desktop config files that can only declare stdio servers. Clients that accept a URL connect to /api/mcp directly.
//
//   KAZAMAP_URL=https://kazamap.example.jp KAZAMAP_API_KEY=kz_... node dist/kazamap-mcp.js
//
// stdout carries the MCP traffic, so logs and warnings go to stderr only. Settings are in config.ts; usage is in docs/guide/mcp.md.

import { RunMcpBridge } from "./bridge"
import { ReadMcpConfig } from "./config"

let config: ReturnType<typeof ReadMcpConfig>
try {
    config = ReadMcpConfig(process.env)
} catch (e) {
    console.error(`[kazamap-mcp] ${(e as Error).message}`)
    process.exit(1)
}
for (const w of config.warnings) { console.error(`[kazamap-mcp] warning: ${w}`) }

await RunMcpBridge({ endpoint: config.endpoint, apiKey: config.apiKey })
process.exit(0)
