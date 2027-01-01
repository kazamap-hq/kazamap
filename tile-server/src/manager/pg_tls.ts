import { X509Certificate } from "node:crypto"
import { connect as netConnect, isIP, type Socket } from "node:net"
import { connect as tlsConnect, type ConnectionOptions, type PeerCertificate, type TLSSocket } from "node:tls"

/**
 * Fetches a PostgreSQL server's certificate and checks whether given ssl settings verify it (for `kazamap-tile tenant move`).
 * Does not rely on a local openssl (macOS LibreSSL does not know `-starttls postgres`).
 * Sends SSLRequest (length 8, code 80877103) and, when the server answers 'S', starts TLS on the same socket (the same steps as pg).
 */

const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f])
const DEFAULT_TIMEOUT_MS = 10_000

/** Sends SSLRequest and waits for the server's answer ('S' or 'N'). Returns the socket and whether SSL was accepted */
const negotiate = (host: string, port: number, timeoutMs: number): Promise<{ socket: Socket, accepted: boolean }> => new Promise((resolve, reject) => {
    const socket = netConnect({ host, port })
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`no answer from ${host}:${port} within ${timeoutMs / 1000} s`)) }, timeoutMs)
    socket.once("error", e => { clearTimeout(timer); reject(e) })
    socket.once("connect", () => socket.write(SSL_REQUEST))
    socket.once("data", (b: Buffer) => {
        clearTimeout(timer)
        socket.removeAllListeners("error")
        // Later errors are caught on the TLS side (handshake). This keeps a socket error from crashing the process
        socket.on("error", () => {})
        const code = String.fromCharCode(b[0])
        if (b.length !== 1 || !["S", "N"].includes(code)) {
            socket.destroy()
            reject(new Error(`${host}:${port} did not answer like PostgreSQL (unexpected reply to SSLRequest)`))
            return
        }
        resolve({ socket, accepted: code === "S" })
    })
})

/** Starts TLS and waits until the handshake succeeds or fails */
const handshake = (socket: Socket, options: ConnectionOptions, timeoutMs: number): Promise<TLSSocket> => new Promise((resolve, reject) => {
    const secure = tlsConnect({ ...options, socket })
    const timer = setTimeout(() => { secure.destroy(); reject(new Error(`TLS handshake did not finish within ${timeoutMs / 1000} s`)) }, timeoutMs)
    secure.once("secureConnect", () => { clearTimeout(timer); resolve(secure) })
    secure.once("error", e => { clearTimeout(timer); secure.destroy(); reject(e) })
})

/** The certificate chain the server presented (server certificate first). Follows issuerCertificate up to a self-signed one (which points to itself) */
const chainOf = (peer: PeerCertificate & { issuerCertificate?: PeerCertificate }): X509Certificate[] => {
    const chain: X509Certificate[] = []
    const seen = new Set<string>()
    let cur: (PeerCertificate & { issuerCertificate?: PeerCertificate }) | undefined = peer
    while (cur?.raw && !seen.has(cur.fingerprint256)) {
        seen.add(cur.fingerprint256)
        chain.push(new X509Certificate(cur.raw))
        cur = cur.issuerCertificate as typeof cur
    }
    return chain
}

export type PgServerCertificate = { ssl: false } | { ssl: true, chain: X509Certificate[] }

/**
 * Fetches the server's certificate without verifying it, so it can be shown to the operator who decides whether to trust it.
 * Nothing is sent on this connection; it is closed right after the handshake.
 * Returns { ssl: false } when the server does not accept SSL ('N').
 */
export const FetchPgCertificate = async (host: string, port: number, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<PgServerCertificate> => {
    const { socket, accepted } = await negotiate(host, port, timeoutMs)
    if (!accepted) {
        socket.destroy()
        return { ssl: false }
    }
    // SECURITY (TLS): not verified because it is only fetched. The certificate is shown, the operator is asked to trust it, and it is
    // used only after VerifyPgTls succeeds. When changing: never send credentials or queries on this connection.
    const secure = await handshake(socket, { rejectUnauthorized: false, ...(isIP(host) === 0 ? { servername: host } : {}) }, timeoutMs)
    try {
        const chain = chainOf(secure.getPeerCertificate(true))
        if (chain.length === 0) { throw new Error(`${host}:${port} sent no certificate`) }
        return { ssl: true, chain }
    } finally {
        secure.destroy()
    }
}

/** The parts of the ssl passed to pg (db.ssl of servers.yaml, expanded) that affect TLS verification */
export interface PgSslOptions { ca?: string, servername?: string, cert?: string, key?: string }

/**
 * Whether a connection verified the same way as pg succeeds with these ssl settings.
 * SECURITY (TLS): never falls back to rejectUnauthorized: false.
 * As in pg (lib/connection.js), when host is a name the servername is host; ssl.servername only applies when connecting by IP.
 * When connecting by IP without ssl.servername, the certificate must name that IP.
 * Returns null on success, otherwise the reason.
 */
export const VerifyPgTls = async (host: string, port: number, ssl: PgSslOptions, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string | null> => {
    let socket: Socket
    try {
        const r = await negotiate(host, port, timeoutMs)
        if (!r.accepted) {
            r.socket.destroy()
            return "the server does not accept SSL"
        }
        socket = r.socket
    } catch (e) {
        return (e as Error).message
    }
    try {
        const secure = await handshake(socket, {
            ...(ssl.ca ? { ca: ssl.ca } : {}), ...(ssl.cert ? { cert: ssl.cert } : {}), ...(ssl.key ? { key: ssl.key } : {}),
            rejectUnauthorized: true,
            // The name checked is servername, then host. Without host, Node.js checks "localhost" when connecting by IP
            host,
            ...(isIP(host) === 0 ? { servername: host } : ssl.servername ? { servername: ssl.servername } : {}),
        }, timeoutMs)
        secure.destroy()
        return null
    } catch (e) {
        socket.destroy()
        return (e as Error).message
    }
}

/** SHA-256 fingerprint of a certificate (lowercase hex, no colons) */
export const CertFingerprint = (cert: X509Certificate): string => cert.fingerprint256.replaceAll(":", "").toLowerCase()

/** Normalizes a fingerprint (accepts colon separators and uppercase) */
export const NormalizeFingerprint = (v: string): string => v.replace(/[:\s]/g, "").toLowerCase()

/** Whether the certificate is self-signed (issuer equals subject and it verifies with its own key) */
export const IsSelfSigned = (cert: X509Certificate): boolean => {
    if (cert.issuer !== cert.subject) { return false }
    try { return cert.verify(cert.publicKey) } catch { return false }
}

/** The certificate's CN (CN= in subject) */
export const CommonNameOf = (cert: X509Certificate): string | undefined =>
    cert.subject.split("\n").find(l => l.startsWith("CN="))?.slice(3)

/** The certificate's DNS alternative names (DNS: in subjectAltName) */
export const DnsNamesOf = (cert: X509Certificate): string[] =>
    (cert.subjectAltName ?? "").split(",").map(s => s.trim()).filter(s => s.startsWith("DNS:")).map(s => s.slice(4))

/** Lines for display (subject, SAN, issuer, validity, self-signed or not, fingerprint) */
export const DescribeCertificate = (cert: X509Certificate): string[] => [
    `subject:     ${cert.subject.replaceAll("\n", ", ")}`,
    ...(cert.subjectAltName ? [`alt names:   ${cert.subjectAltName}`] : []),
    `issuer:      ${cert.issuer.replaceAll("\n", ", ")}${IsSelfSigned(cert) ? " (self-signed)" : ""}`,
    `valid:       ${new Date(cert.validFrom).toISOString()} – ${new Date(cert.validTo).toISOString()}${new Date(cert.validTo).getTime() < Date.now() ? " (EXPIRED)" : ""}`,
    `sha256:      ${cert.fingerprint256}`,
]
