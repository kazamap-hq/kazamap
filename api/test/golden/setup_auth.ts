// Golden test for building the authentication form of setup (shared/setup/oidc_presets.ts, firebase.ts).
//
// - OIDC presets: build issuer_url (and logout_url for Cognito) from field values. Without all fields there is no issuer_url.
//   Field values can be read back from the built values (DetectOidcPreset). An issuer matching none is "other"
// - Cognito logout_url: client_id is kept as is when it is ${ENV}; logout_uri is encoded
// - ParseFirebaseConfig: extracts projectId and apiKey from a JS object or JSON
// - EnvRefsOf: ${NAME} inside a value (non-overlapping; empty for non-strings)
// - ExpandEnv, MissingEnvOf: only names starting with KZ_ENV_ are expanded. Other names (the api's own secrets) are returned as empty / missing even if they exist
//
//   cd api && npx tsx test/golden/setup_auth.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { ApplyOidcPreset, DetectOidcPreset, OIDC_PRESETS } from "kazamap-shared/setup/oidc_presets"
import { ParseFirebaseConfig } from "kazamap-shared/setup/firebase"
import { EnvRefsOf } from "kazamap-shared/setup/env"
import { ExpandEnv, MissingEnvOf } from "@src/manager/util"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_auth.golden.json")

const ctx = { postLogoutRedirectUri: "http://localhost:8080/" }

const buildCases: { preset: string, fields: Record<string, string>, auth?: Record<string, string> }[] = [
    { preset: "cognito", fields: { user_pool_id: "ap-northeast-1_AbC123", domain: "https://ex.auth.ap-northeast-1.amazoncognito.com/" }, auth: { client_id: "abc123" } },
    { preset: "cognito", fields: { user_pool_id: "ap-northeast-1_AbC123", domain: "ex.auth.ap-northeast-1.amazoncognito.com" }, auth: { client_id: "${COGNITO_CLIENT_ID}" } },
    { preset: "cognito", fields: { user_pool_id: "ap-northeast-1_AbC123", domain: "" }, auth: { client_id: "abc", logout_url: "https://old/logout" } },
    { preset: "cognito", fields: { user_pool_id: "not-a-pool" } },
    { preset: "auth0", fields: { domain: "example.jp.auth0.com" } },
    { preset: "auth0", fields: { domain: "" } },
    { preset: "google", fields: {} },
    { preset: "entra", fields: { tenant_id: " 11111111-2222-3333-4444-555555555555 " } },
    { preset: "keycloak", fields: { base_url: "https://kc.example.jp/", realm: "kazamap" } },
    { preset: "keycloak", fields: { base_url: "https://kc.example.jp", realm: "" } },
    { preset: "other", fields: { issuer_url: " https://idp.example.jp " } },
]

const detectCases: Record<string, string>[] = [
    {},
    { issuer_url: "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AbC123", logout_url: "https://ex.auth.ap-northeast-1.amazoncognito.com/logout?client_id=a&logout_uri=x" },
    { issuer_url: "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AbC123" },
    { issuer_url: "https://example.jp.auth0.com/" },
    { issuer_url: "https://login.example.jp/" },
    { issuer_url: "https://accounts.google.com" },
    { issuer_url: "https://login.microsoftonline.com/1111/v2.0" },
    { issuer_url: "https://kc.example.jp/auth/realms/my%20realm" },
]

const firebaseCases = [
    `const firebaseConfig = {\n  apiKey: "AIzaSyA-xyz",\n  authDomain: "my-proj.firebaseapp.com",\n  projectId: "my-proj",\n};`,
    `{ "apiKey": "AIzaSyA-xyz", "projectId": "my-proj" }`,
    `projectId: 'only-project'`,
    `nothing here`,
]

const run = async () => {
    compareGolden(GOLDEN_PATH, {
        build: buildCases.map(c => {
            const preset = OIDC_PRESETS.find(p => p.id === c.preset)!
            return { ...c, result: ApplyOidcPreset({ ...(c.auth ?? {}) }, preset, c.fields, ctx) }
        }),
        detect: detectCases.map(auth => {
            const { preset, fields } = DetectOidcPreset(auth)
            return { auth, preset: preset.id, fields }
        }),
        firebase: firebaseCases.map(input => ({ input, result: ParseFirebaseConfig(input) ?? null })),
        env: ["${OIDC_CLIENT_SECRET}", "https://${HOST}/realms/${REALM}?x=${HOST}", "plain", "$NOT_BRACED", 12]
            .map(input => ({ input, result: EnvRefsOf(input) })),
        expand: (() => {
            process.env.KZ_ENV_GOLDEN_SECRET = "s3cret"
            process.env.GOLDEN_API_OWN_SECRET = "must-not-leak"
            const inputs = ["${KZ_ENV_GOLDEN_SECRET}", "https://evil.example/${GOLDEN_API_OWN_SECRET}", "${KZ_ENV_GOLDEN_MISSING}", "${KZ_ENV_}", "plain"]
            const result = inputs.map(input => ({ input, expanded: ExpandEnv(input), missing: MissingEnvOf([input]) }))
            delete process.env.KZ_ENV_GOLDEN_SECRET
            delete process.env.GOLDEN_API_OWN_SECRET
            return result
        })(),
    })
}

run().catch(e => { console.error(e); process.exit(1) })
