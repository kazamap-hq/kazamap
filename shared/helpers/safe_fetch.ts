import { LookupAddress, lookup as dnsLookup } from "node:dns"
import { createWriteStream } from "node:fs"
import http, { IncomingMessage } from "node:http"
import https from "node:https"
import net, { BlockList, LookupFunction } from "node:net"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

// Outbound HTTP with SSRF protection, in one place. Used by the API's URL import and by tile-server's font and sprite fetches.
// Depends on Node APIs (net, dns, http), so the web UI must not import it. The API wraps it thinly to rethrow as IngestError
// (manager/ingest/safe_fetch.ts).
//
// SECURITY (SSRF):
// - The URL is checked before fetching (CheckFetchUrl): http / https only, no userinfo, host allow list / deny list.
//   A literal IP (10.0.0.1, [::1], or decimal forms like "2130706433", which the WHATWG URL parser normalizes) is judged on the spot.
// - A host name is judged inside the DNS lookup used for the connection (the lookup of http.request). It connects only when
//   **every** resolved address is allowed, and connects to the address that was judged. DNS is not queried again between the
//   check and the connection, so DNS rebinding cannot swap the address afterwards.
// - Blocked addresses (BLOCKED_*): loopback, private, CGNAT, link-local, multicast, reserved, documentation, 6to4 / NAT64 and so on.
//   IPv4-mapped IPv6 (::ffff:127.0.0.1) is judged by BlockList with the IPv4 rules (covered by a golden test).
// - Internal servers can be opened with allow_private_cidrs, but NEVER_* (link-local, i.e. 169.254.169.254 cloud metadata,
//   fe80::/10, 0.0.0.0/8) stays closed even if listed.
// - Redirects are followed here (at most REDIRECT_MAX times), and each target goes through the same checks (URL check + DNS check).
// - Size limits (both Content-Length and bytes received) and a time limit (the caller's AbortSignal).
// - No proxy (HTTPS_PROXY): the same check cannot be done beyond a proxy, so using one needs a separate design.
// - Only User-Agent and Accept are sent (no Cookie, Authorization or user information).
// - Error messages (returned to the user) never contain addresses returned by DNS or the target address and port, so they cannot be
//   used to probe internal DNS or ports. Details go only to the log.
// - Ports are not restricted (public GeoServers run on 8080 and the like). A range opened with allow_private_cidrs is reachable
//   on every port, so list only the hosts that are needed.
// When changing: keep the check inside the lookup used for the connection, and keep redirects going through the full check.

const REDIRECT_MAX = 5
const USER_AGENT = "kazamap-ingest"

/** Blocked by the SSRF check (url_not_allowed) or failed to fetch (fetch_failed). The API rethrows it as IngestError with the same reason */
export class SafeFetchError extends Error {
    constructor(public code: "url_not_allowed" | "fetch_failed", message: string) {
        super(message)
    }
}

/**
 * Addresses that are always blocked, even if listed in allow_private_cidrs. Makes sure cloud metadata (169.254.169.254, fd00:ec2::254) is closed.
 * fd00:ec2::/32 is reserved by AWS (metadata, DNS, EKS Pod Identity credentials at fd00:ec2::23 and so on).
 */
const NEVER_V4 = ["0.0.0.0/8", "169.254.0.0/16"]
const NEVER_V6 = ["::/128", "fe80::/10", "fd00:ec2::/32"]

/** Blocked addresses (each can be opened with allow_private_cidrs) */
const BLOCKED_V4 = [
    "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24",
    "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
]
const BLOCKED_V6 = [
    "::/96", "::1/128", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/23", "2001:db8::/32", "2002::/16",
    "fc00::/7", "fec0::/10", "ff00::/8",
]

const addCidr = (list: BlockList, cidr: string) => {
    const [ip, prefix] = cidr.split("/")
    const family = net.isIP(ip)
    if (!family) { throw new Error(`invalid CIDR: ${cidr}`) }
    const type = family === 6 ? "ipv6" : "ipv4"
    if (prefix === undefined) {
        list.addAddress(ip, type)
        return
    }
    const n = Number(prefix)
    if (!Number.isInteger(n) || n < 0 || n > (family === 6 ? 128 : 32)) { throw new Error(`invalid CIDR: ${cidr}`) }
    list.addSubnet(ip, n, type)
}

const blockListOf = (cidrs: string[]) => {
    const list = new BlockList()
    for (const c of cidrs) { addCidr(list, c) }
    return list
}

const NEVER = blockListOf([...NEVER_V4, ...NEVER_V6])
const BLOCKED = blockListOf([...BLOCKED_V4, ...BLOCKED_V6])

/** Rules for what may be fetched (built from import.url in app.yaml, GetImportConfig().url) */
export interface FetchPolicy {
    allowHosts: string[]
    denyHosts: string[]
    allowPrivate: BlockList | null
    allowHttp: boolean
    /** An extra, narrower check (such as only the hosts a scenario allows). false blocks the URL */
    extraCheck?: (url: URL) => boolean
}

/** Builds the rules from app.yaml. A mistake in allow_private_cidrs throws here, so a configuration error is never silently ignored */
export const FetchPolicyOf = (config: { allow_hosts: string[], deny_hosts: string[], allow_private_cidrs: string[], allow_http: boolean }): FetchPolicy => ({
    allowHosts: config.allow_hosts.map(h => h.toLowerCase()),
    denyHosts: config.deny_hosts.map(h => h.toLowerCase()),
    allowPrivate: config.allow_private_cidrs.length ? blockListOf(config.allow_private_cidrs) : null,
    allowHttp: config.allow_http,
})

/** Whether connecting to the address is allowed */
export const IsAllowedAddress = (address: string, policy: Pick<FetchPolicy, "allowPrivate">): boolean => {
    const family = net.isIP(address)
    if (!family) { return false }
    const type = family === 6 ? "ipv6" : "ipv4"
    if (NEVER.check(address, type)) { return false }
    if (!BLOCKED.check(address, type)) { return true }
    return !!policy.allowPrivate?.check(address, type)
}

/** "example.jp" (that host), "*.example.jp" (hosts below it and example.jp itself) */
const hostMatches = (host: string, pattern: string) =>
    pattern.startsWith("*.") ? host === pattern.slice(2) || host.endsWith(pattern.slice(1)) : host === pattern

/** URL.hostname (IPv6 in [], may end with .) -> the form used for comparison */
const bareHost = (u: URL) => u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase()

/**
 * Why the URL may not be fetched, for what is known before any DNS lookup. null means go on
 * (a host name is then judged by the DNS check at connection time).
 */
export const CheckFetchUrl = (raw: string | URL, policy: FetchPolicy): string | null => {
    let u: URL
    try {
        u = typeof raw === "string" ? new URL(raw) : raw
    } catch {
        return "invalid url"
    }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && policy.allowHttp)) { return `protocol not allowed: ${u.protocol}` }
    if (u.username || u.password) { return "credentials in url" }
    const host = bareHost(u)
    if (!host) { return "no host" }
    if (policy.denyHosts.some(p => hostMatches(host, p))) { return `host denied: ${host}` }
    if (policy.allowHosts.length && !policy.allowHosts.some(p => hostMatches(host, p))) { return `host not in allow list: ${host}` }
    if (net.isIP(host) && !IsAllowedAddress(host, policy)) { return `address not allowed: ${host}` }
    if (policy.extraCheck && !policy.extraCheck(u)) { return `not allowed: ${host}` }
    return null
}

/** Reports a block by the DNS check as a lookup error */
class BlockedAddressError extends Error {
    code = "EKAZAMAP_BLOCKED"
}

/**
 * DNS lookup used for the connection. Returns only when every resolved address is allowed. If any address is blocked, there is
 * no connection, so a name that resolves to both public and internal addresses can never reach the internal one.
 */
const guardedLookup = (policy: FetchPolicy): LookupFunction => (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
        if (err) { return callback(err, "", 0) }
        const bad = addresses.find(a => !IsAllowedAddress(a.address, policy))
        if (bad || addresses.length === 0) {
            console.warn("[Ingest]", "blocked address", hostname, bad?.address ?? "(none)")
            return callback(new BlockedAddressError(`address not allowed: ${hostname}`), "", 0)
        }
        if (options.all) {
            (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses)
        } else {
            callback(null, addresses[0].address, addresses[0].family)
        }
    })
}

/** One request (redirects are not followed). Golden tests replace it with SetFetchTransport, so they never go outside */
export type FetchTransport = (url: URL, init: { signal: AbortSignal, headers: Record<string, string>, policy: FetchPolicy }) => Promise<Response>

const NULL_BODY_STATUSES = [101, 204, 205, 304]

const nodeTransport: FetchTransport = (url, { signal, headers, policy }) => new Promise<Response>((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http
    const req = mod.request(url, {
        method: "GET",
        headers,
        // A new socket per connection, so a keep-alive socket is never reused under another host's check
        agent: false,
        lookup: guardedLookup(policy),
        signal,
    }, (msg: IncomingMessage) => {
        const h = new Headers()
        for (const [k, v] of Object.entries(msg.headers)) {
            if (v !== undefined) { h.set(k, Array.isArray(v) ? v.join(", ") : v) }
        }
        const status = msg.statusCode ?? 502
        const body = NULL_BODY_STATUSES.includes(status) ? null : Readable.toWeb(msg) as ReadableStream
        if (!body) { msg.resume() }
        resolve(new Response(body, { status, headers: h }))
    })
    req.on("error", reject)
    req.end()
})

let transport: FetchTransport = nodeTransport

/** For golden tests: replaces the request (null restores the original) */
export const SetFetchTransport = (t: FetchTransport | null) => { transport = t ?? nodeTransport }

const fetchFailed = (e: unknown, signal: AbortSignal): SafeFetchError => {
    if (e instanceof SafeFetchError) { return e }
    if (signal.aborted) {
        // A timeout (AbortSignal.timeout) is a failure; a cancel is rethrown as is (the worker marks it canceled)
        if ((signal.reason as Error)?.name === "TimeoutError") { return new SafeFetchError("fetch_failed", "timeout") }
        throw signal.reason
    }
    const err = e as Error & { code?: string, cause?: { code?: string } }
    if (err?.code === "EKAZAMAP_BLOCKED" || err?.cause?.code === "EKAZAMAP_BLOCKED") {
        return new SafeFetchError("url_not_allowed", err.message)
    }
    if (err?.name === "TimeoutError") { return new SafeFetchError("fetch_failed", "timeout") }
    // Connection errors (connect ECONNREFUSED 10.0.0.5:8080 and the like) contain the address and port, so the user gets only the code
    const code = err?.code ?? err?.cause?.code
    if (code) {
        console.warn("[Ingest]", "fetch failed", err?.message ?? String(e))
        return new SafeFetchError("fetch_failed", code)
    }
    return new SafeFetchError("fetch_failed", err?.message ?? String(e))
}

export interface SafeResponse {
    res: Response
    /** URL after following redirects (used to resolve relative links) */
    url: string
}

/**
 * Fetches a URL, following redirects here and checking every target. Not 2xx gives fetch_failed; a block gives url_not_allowed.
 * The caller must read or cancel the body.
 * range resumes a download (Range: bytes=<start>- and If-Range: <validator>). The server answers 206 if it agrees, or 200 with
 * the whole body if the contents changed; the caller tells which from status and Content-Range.
 */
export const SafeFetch = async (url: string, options: { policy: FetchPolicy, signal: AbortSignal, accept?: string, range?: { start: number, validator: string } }): Promise<SafeResponse> => {
    const { policy, signal } = options
    let current = url
    for (let i = 0; i <= REDIRECT_MAX; i++) {
        const reason = CheckFetchUrl(current, policy)
        if (reason) { throw new SafeFetchError("url_not_allowed", reason) }
        let res: Response
        try {
            res = await transport(new URL(current), {
                signal,
                policy,
                headers: {
                    "User-Agent": USER_AGENT,
                    Accept: options.accept ?? "*/*",
                    ...options.range ? { Range: `bytes=${options.range.start}-`, "If-Range": options.range.validator } : {},
                },
            })
        } catch (e) {
            throw fetchFailed(e, signal)
        }
        if ([301, 302, 303, 307, 308].includes(res.status)) {
            const location = res.headers.get("location")
            await res.body?.cancel()
            if (!location) { throw new SafeFetchError("fetch_failed", `redirect without location (${res.status})`) }
            try {
                current = new URL(location, current).toString()
            } catch {
                throw new SafeFetchError("fetch_failed", `invalid redirect location (${res.status})`)
            }
            continue
        }
        if (res.status < 200 || res.status > 299 || !res.body) {
            await res.body?.cancel()
            // Only the host name goes into the message: the path and query may hold keys, and the message appears in import records
            // and schedule notifications
            throw new SafeFetchError("fetch_failed", `HTTP ${res.status} ${new URL(current).host}`)
        }
        return { res, url: current }
    }
    throw new SafeFetchError("fetch_failed", "too many redirects")
}

/** Content-Length (null if missing or unreadable) */
export const ContentLengthOf = (res: Response): number | null => {
    const n = Number(res.headers.get("content-length"))
    return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * Reads the body up to maxBytes. Beyond that, with truncate it stops and sets truncated; otherwise fetch_failed (too large).
 * Used for service responses (JSON, XML) and preview samples. The whole body is held in memory, so keep the limit small.
 */
export const ReadBody = async (res: Response, maxBytes: number, signal: AbortSignal, truncate = false): Promise<{ data: Buffer, truncated: boolean }> => {
    const length = ContentLengthOf(res)
    if (!truncate && length !== null && length > maxBytes) {
        await res.body?.cancel()
        throw new SafeFetchError("fetch_failed", `too large: ${length} bytes > ${maxBytes} bytes`)
    }
    const chunks: Buffer[] = []
    let size = 0
    const reader = res.body!.getReader()
    try {
        for (;;) {
            signal.throwIfAborted()
            const { done, value } = await reader.read()
            if (done) { break }
            if (size + value.length > maxBytes) {
                if (!truncate) { throw new SafeFetchError("fetch_failed", `too large: > ${maxBytes} bytes`) }
                chunks.push(Buffer.from(value.subarray(0, maxBytes - size)))
                size = maxBytes
                await reader.cancel()
                return { data: Buffer.concat(chunks), truncated: true }
            }
            chunks.push(Buffer.from(value))
            size += value.length
        }
    } catch (e) {
        await reader.cancel().catch(() => undefined)
        throw fetchFailed(e, signal)
    }
    return { data: Buffer.concat(chunks), truncated: false }
}

/** Fetches a JSON response (service metadata, one page of features) */
export const FetchJson = async <T = unknown>(url: string, options: { policy: FetchPolicy, signal: AbortSignal, maxBytes: number, accept?: string }): Promise<{ json: T, url: string, bytes: number }> => {
    const { res, url: finalUrl } = await SafeFetch(url, { ...options, accept: options.accept ?? "application/json" })
    const { data } = await ReadBody(res, options.maxBytes, options.signal)
    const text = data.toString("utf-8")
    try {
        return { json: JSON.parse(text) as T, url: finalUrl, bytes: data.length }
    } catch {
        // OGC services report failures as XML exceptions (ows:ExceptionText, ServiceException). Their text is attached so the cause is clear
        const exception = /<(?:\w+:)?(?:ExceptionText|ServiceException)\b[^>]*>([^<]{1,300})</.exec(text)?.[1]?.trim()
        throw new SafeFetchError("fetch_failed", `not JSON: ${new URL(finalUrl).host}${exception ? ` (${exception})` : ""}`)
    }
}

/**
 * Writes the body to a file without holding it in memory. Adds the bytes received to counter.received, and fails with fetch_failed
 * once the total exceeds counter.maxBytes (before reading, if Content-Length already tells). append adds the rest of a resumed download (206).
 */
export const WriteBodyToFile = async (
    res: Response,
    dest: string,
    counter: { received: number, maxBytes: number, onBytes?: () => void },
    signal: AbortSignal,
    append = false,
) => {
    const length = ContentLengthOf(res)
    if (length !== null && counter.received + length > counter.maxBytes) {
        await res.body?.cancel()
        throw new SafeFetchError("fetch_failed", `too large: ${counter.received + length} bytes > ${counter.maxBytes} bytes`)
    }
    const counting = new Transform({
        transform(chunk: Buffer, _enc, done) {
            counter.received += chunk.length
            if (counter.received > counter.maxBytes) {
                done(new SafeFetchError("fetch_failed", `too large: > ${counter.maxBytes} bytes`))
                return
            }
            counter.onBytes?.()
            done(null, chunk)
        },
    })
    try {
        await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), counting, createWriteStream(dest, { flags: append ? "a" : "w" }), { signal })
    } catch (e) {
        throw fetchFailed(e, signal)
    }
}
