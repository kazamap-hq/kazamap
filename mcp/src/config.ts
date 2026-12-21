// Bridge settings (from env).
//
//   KAZAMAP_URL       URL of the web UI (e.g. https://kazamap.example.jp). The bridge connects to <URL>/api/mcp (the web UI nginx serves /api/)
//   KAZAMAP_API_KEY   The user's own API key (kz_...; created in My account). Sent only to /mcp as Authorization: Bearer, never anywhere else
//   KAZAMAP_API_URL   Optional. Used to call the api directly (e.g. http://localhost:3000 in dev). The bridge connects to <API_URL>/mcp
//
// open_url returned by tools is built by the kazamap api from its own public_url (or the request Host); the bridge is not involved.
// The key value is never written to stderr either (same treatment as redact in provider.ts). A key that does not have the expected shape
// (kz_ plus base64url characters only) stops the bridge without echoing the value: a newline or NUL inside it makes the fetch Headers exception include the whole key.

/** Shape of an API key (api CreateApiKey: kz_ + base64url). */
const API_KEY_RE = /^kz_[A-Za-z0-9_-]+$/

export interface McpConfig {
    /** Where to connect (<api>/mcp). */
    endpoint: URL
    apiKey: string
    /** Warnings to write to stderr at startup (e.g. the key would travel over plain http). */
    warnings: string[]
}

/** Hosts where the key is not considered to leak over plain http (only a warning is shown otherwise, never a stop). */
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"]
const isLocal = (u: URL) => LOCAL_HOSTS.includes(u.hostname) || u.hostname.endsWith(".localhost")

const parseUrl = (name: string, value: string): URL => {
    let u: URL
    try {
        u = new URL(value)
    } catch {
        throw new Error(`${name} is not a URL.`)
    }
    if (!["http:", "https:"].includes(u.protocol)) { throw new Error(`${name} must be http(s).`) }
    return u
}

/** Keeps the path (kazamap may live under a path), drops the query and #, and strips the trailing /. */
const base = (u: URL) => `${u.origin}${u.pathname}`.replace(/\/+$/, "")

/** Reads env. Throws when something is missing (the message never contains the key value). */
export const ReadMcpConfig = (env: NodeJS.ProcessEnv): McpConfig => {
    const site = env.KAZAMAP_URL?.trim()
    const apiKey = env.KAZAMAP_API_KEY?.trim()
    if (!site) { throw new Error("KAZAMAP_URL is not set (the kazamap URL, e.g. https://kazamap.example.jp).") }
    if (!apiKey) { throw new Error("KAZAMAP_API_KEY is not set (create an API key in kazamap: My page > API keys).") }
    if (!API_KEY_RE.test(apiKey)) { throw new Error("KAZAMAP_API_KEY is not a kazamap API key (it starts with kz_; check for stray characters or line breaks).") }
    const siteUrl = parseUrl("KAZAMAP_URL", site)
    const apiUrl = env.KAZAMAP_API_URL?.trim() ? parseUrl("KAZAMAP_API_URL", env.KAZAMAP_API_URL.trim()) : null
    const endpoint = new URL(apiUrl ? `${base(apiUrl)}/mcp` : `${base(siteUrl)}/api/mcp`)
    const warnings: string[] = []
    if (endpoint.protocol === "http:" && !isLocal(endpoint)) {
        warnings.push(`The kazamap API is reached over plain http (${endpoint.host}): the API key and the data travel unencrypted. Use https if the network is not trusted.`)
    }
    return { endpoint, apiKey, warnings }
}
