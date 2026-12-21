// Enforces the Content Security Policy (CSP) in strict mode.
//
// SECURITY (CSP):
// - By default nginx sends Content-Security-Policy-Report-Only (it blocks nothing; only eval is blocked by an enforcing header even by default).
//   In strict mode this code reads cspEnforce from GET /auth/me and adds the same policy as <meta http-equiv>, making it enforced
//   (nginx does not know whether the server is in strict mode).
// - Enforcement starts only after the meta is added (after the first GET /auth/me response at startup, before the sign-in screen is drawn,
//   so before any user data is drawn). Once added it is never removed (even if the server goes back to simple mode, it stays enforced until reload).
// - frame-ancestors has no effect in a meta (the console warns), so it is dropped. To block embedding, use WEBUI_CSP_MODE=enforce so nginx sends it as a header.
// - Not added on the vite dev server (HMR WebSocket and inline scripts would break).
// When changing: keep the policy identical to the nginx one, and never remove a meta once added.

/** The policy string: $kazamap_csp of nginx.conf.template (baked in by vite.config.ts) */
const POLICY = import.meta.env.VITE_KAZAMAP_CSP as string

/** Directives that have no effect in a meta */
const META_IGNORED = ["frame-ancestors", "report-uri", "report-to", "sandbox"]

let applied = false

/** Enforces the strict mode policy by adding it as a meta tag. Does nothing from the second call. */
export const ApplyStrictCsp = () => {
    if (applied || !POLICY) { return }
    applied = true
    if (import.meta.env.DEV) {
        console.info("[CSP]", "strict mode: not enforced on the vite dev server")
        return
    }
    const meta = document.createElement("meta")
    meta.httpEquiv = "Content-Security-Policy"
    meta.content = POLICY.split(";").map(d => d.trim()).filter(d => d && !META_IGNORED.includes(d.split(/\s+/)[0])).join("; ")
    document.head.prepend(meta)
}
