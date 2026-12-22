// Golden test for the CSRF check (gateway/csrf.ts) and the redirect target after sign-in (SafeReturnTo in service/auth.ts).
//
// - Methods that do not write pass; requests authenticated with Authorization pass (an API key, or when there is no session cookie.
//   If a JWT or a bogus value is sent together with a cookie, it is checked like the others)
// - Sec-Fetch-Site: same-origin and none pass; same-site and cross-site are rejected (checked before Origin)
// - Without Sec-Fetch-Site: compare Origin and Host (nginx's $host has no port). Without Origin it passes. An unreadable Origin is rejected
// - An API key is only Authorization (Bearer kz_...); the api_key in the query or body is no longer accepted. It passes even with a cookie (AuthGateway uses the key first)
// - return_to: only same-origin paths pass; anything that jumps to another host becomes "/"
//
//   cd api && npx tsx test/golden/csrf.ts
//
// No DB or Redis.

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { CheckCsrf } from "@src/gateway/csrf"
import { COOKIE_NAME } from "@src/manager/session"
import { SafeReturnTo } from "@src/service/auth"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "csrf.golden.json")

const SESSION = { [COOKIE_NAME]: "sid" }

const csrfCases: [string, string, Record<string, string>, Record<string, string>?][] = [
    ["GET is not checked (even from another site)", "GET", { "sec-fetch-site": "cross-site" }],
    ["HEAD is not checked (tus resume offset)", "HEAD", { "sec-fetch-site": "cross-site" }],
    ["OPTIONS is not checked (preflight)", "OPTIONS", { "sec-fetch-site": "cross-site" }],
    ["POST from the same origin", "POST", { "sec-fetch-site": "same-origin", origin: "http://localhost:8080", host: "localhost" }],
    ["POST started by the user themselves (none)", "POST", { "sec-fetch-site": "none" }],
    ["PUT from another subdomain (same-site)", "PUT", { "sec-fetch-site": "same-site", origin: "https://evil.city.example.jp", host: "kazamap.city.example.jp" }],
    ["form POST from another site", "POST", { "sec-fetch-site": "cross-site", origin: "https://evil.example" }],
    ["DELETE from another site", "DELETE", { "sec-fetch-site": "cross-site" }],
    ["PATCH from another site (tus)", "PATCH", { "sec-fetch-site": "cross-site" }],
    ["lowercase method", "post", { "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site takes precedence over Origin", "POST", { "sec-fetch-site": "cross-site", origin: "http://localhost:8080", host: "localhost:8080" }],
    ["Bearer is not checked (even from another site; it went through the CORS preflight)", "POST", { "sec-fetch-site": "cross-site", authorization: "Bearer x" }],
    ["API key (Bearer kz_...) is not checked either (even from another site; an attacker can only send their own key)", "POST", { "sec-fetch-site": "cross-site", authorization: "Bearer kz_x" }],
    ["API key is not checked even with a cookie (AuthGateway uses the key first)", "POST", { "sec-fetch-site": "cross-site", authorization: "Bearer kz_x" }, SESSION],
    ["POST from another site with Bearer (not kz_) and a cookie is rejected", "POST", { "sec-fetch-site": "cross-site", authorization: "Bearer x" }, SESSION],
    ["non-Bearer Authorization with a cookie is rejected too", "POST", { "sec-fetch-site": "cross-site", authorization: "Basic eA==" }, SESSION],
    ["Bearer (JWT) with a cookie passes if same-origin (webui)", "POST", { "sec-fetch-site": "same-origin", authorization: "Bearer eyJx" }, SESSION],
    ["old browser: Origin and Host (with port) are the same", "POST", { origin: "http://localhost:8080", host: "localhost:8080" }],
    ["old browser: Host has no port (nginx $host)", "POST", { origin: "http://localhost:8080", host: "localhost" }],
    ["old browser: Host port differs", "POST", { origin: "http://localhost:8080", host: "localhost:3000" }],
    ["old browser: different host", "POST", { origin: "https://evil.example", host: "kazamap.example" }],
    ["old browser: another subdomain", "POST", { origin: "https://evil.kazamap.example", host: "kazamap.example" }],
    ["old browser: IPv6 (with port)", "POST", { origin: "http://[::1]:8080", host: "[::1]:8080" }],
    ["old browser: IPv6 (without port)", "POST", { origin: "http://[::1]:8080", host: "[::1]" }],
    ["Origin is null (sandboxed iframe etc.)", "POST", { origin: "null", host: "localhost" }],
    ["Origin present but no Host", "POST", { origin: "http://localhost:8080" }],
    ["neither present (not a browser)", "POST", {}],
]

const returnToCases: unknown[] = [
    undefined,
    "",
    "/",
    "/main?tab=tables",
    "/main#map",
    "//evil.example",
    "/\\evil.example",
    "https://evil.example",
    "javascript:alert(1)",
    "main",
    "/\t/evil.example",
    "/\n/evil.example",
    ["/a", "/b"],
    // Dot segments that URL normalization turns into //evil.example
    "/.//evil.example",
    "/a/..//evil.example/x",
    "/%2e//evil.example",
    "/.\\\\evil.example",
    // Stays on the site
    "/a/../b?x=//evil.example",
]

compareGolden(GOLDEN_PATH, {
    csrf: csrfCases.map(([label, method, headers, cookies]) => ({ label, method, cookie: !!cookies, verdict: CheckCsrf(method, headers, cookies) })),
    return_to: returnToCases.map(value => ({ value: value ?? null, result: SafeReturnTo(value) })),
})
