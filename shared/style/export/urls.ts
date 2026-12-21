// Export URLs: making relative URLs absolute, telling custom protocols (pmtiles:// / cog://) apart, and telling URLs that are not reachable from outside apart

/** Custom protocols used by kazamap's map (registered in the web UI's map_view.tsx; they come before a tile URL such as {z}) */
export const CUSTOM_PROTOCOLS = ["pmtiles", "cog"] as const
export type CustomProtocol = typeof CUSTOM_PROTOCOLS[number]

const PROTOCOL_RE = new RegExp(`^(${CUSTOM_PROTOCOLS.join("|")})://(.*)$`)
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

/** Splits `pmtiles://<URL>` / `cog://<URL>` (protocol is null if it is not a custom protocol) */
export const SplitProtocol = (url: string): { protocol: CustomProtocol | null, inner: string } => {
    const m = PROTOCOL_RE.exec(url)
    return m ? { protocol: m[1] as CustomProtocol, inner: m[2] } : { protocol: null, inner: url }
}

/**
 * Makes a relative URL absolute from base (the origin, or the URL of a basemap style). A custom protocol has its inner URL made absolute.
 * URLs with a scheme (https:, mapbox: and so on) are left as is. URL turns {z} and {fontstack} into %7B...%7D, so they are swapped for markers before and restored afterwards
 * (restoring %7B...%7D afterwards would also turn %7B...%7D that were in the original URL into {...})
 */
export const ResolveUrl = (url: string, base: string): string => {
    const { protocol, inner } = SplitProtocol(url)
    if (protocol) { return `${protocol}://${ResolveUrl(inner, base)}` }
    if (SCHEME_RE.test(url)) { return url }
    try {
        const tokens: string[] = []
        const marked = url.replace(/\{[^{}/?#]*\}/g, t => `__kz${tokens.push(t) - 1}__`)
        return new URL(marked, base).href.replace(/__kz(\d+)__/g, (m, i: string) => tokens[Number(i)] ?? m)
    } catch {
        return url
    }
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/
/** An IPv6 that wraps an IPv4 (::ffff:127.0.0.1; URL turns it into ::ffff:7f00:1) */
const MAPPED_V4_RE = /^::ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/

/**
 * Whether a host is not reachable from outside: localhost, *.localhost, *.local, *.internal, loopback, private and link-local addresses,
 * CGNAT IPs, and names without a dot (such as compose service names)
 */
export const IsUnreachableHost = (hostname: string): boolean => {
    // A trailing dot (localhost.) is the same host
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "")
    const mapped = MAPPED_V4_RE.exec(h)
    if (mapped) {
        const [hi, lo] = [parseInt(mapped[2] ?? "0", 16), parseInt(mapped[3] ?? "0", 16)]
        return IsUnreachableHost(mapped[1] ?? [hi >> 8, hi & 255, lo >> 8, lo & 255].join("."))
    }
    if (h === "" || h === "localhost" || [".localhost", ".local", ".internal"].some(s => h.endsWith(s))) { return true }
    const v4 = IPV4_RE.exec(h)
    if (v4) {
        const [a, b] = [Number(v4[1]), Number(v4[2])]
        return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    }
    if (h.includes(":")) {
        return h === "::" || h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h)
    }
    return !h.includes(".")
}

/** The origin if the URL is not reachable from outside (null for non-http(s) or unparsable URLs: not checked) */
export const UnreachableOrigin = (url: string): string | null => {
    const { inner } = SplitProtocol(url)
    let parsed: URL
    try {
        parsed = new URL(inner)
    } catch {
        return null
    }
    if (!["http:", "https:"].includes(parsed.protocol)) { return null }
    return IsUnreachableHost(parsed.hostname) ? parsed.origin : null
}
