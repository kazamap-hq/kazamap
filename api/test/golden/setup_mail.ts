// Golden test for how mail is sent. Does not reach DB, SMTP or AWS (the send endpoint is replaced with SetMailTransport).
//
// - Presets (shared/setup/mail_presets.ts): built from field values; read back from built values; presets that do not ask for credentials drop user and pass
// - Shape of the sender (MailFromAddress) and the SES IAM policy template
// - ResolveMail: defaults, codes when something is missing, when ${ENV} is absent
// - VerifyMail: smtp (passes, auth failure, cannot connect), ses (sandbox, production, sending suspended, no credentials, no permission).
//   The failure text is not returned (only the code)
// - SendMail: the sender is mail's from; empty and duplicate recipients; pass is masked from a failure message; when there is no mail
// - MaskSecrets (mail.pass of app), FoldMailIntoApp, BuildSetupConfigs (mail goes into mail of app.yaml), CheckMailConfig (not used when empty)
//
//   cd api && npx tsx test/golden/setup_mail.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"
import { ApplyMailPreset, DetectMailPreset, MAIL_PRESETS, MailFromAddress, SesIamPolicy } from "kazamap-shared/setup/mail_presets"
import { ResolveMail, SendMail, SetMailTransport, VerifyMail } from "@src/manager/mail"
import { CheckMailConfig, FoldMailIntoApp } from "@src/manager/setup/mail"
import { BuildSetupConfigs } from "@src/manager/setup"
import { MaskSecrets } from "kazamap-shared/setup/secrets"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_mail.golden.json")

process.env.KZ_ENV_GOLDEN_MAIL_PASS = "golden-mail-secret"
delete process.env.KZ_ENV_GOLDEN_MAIL_MISSING

const buildCases: { preset: string, fields: Record<string, string>, mail?: Record<string, unknown> }[] = [
    { preset: "ses_api", fields: { region: " ap-northeast-1 " }, mail: { from: "a@example.jp", host: "smtp.old", user: "u", pass: "p" } },
    { preset: "ses_api", fields: { region: "" } },
    { preset: "ses_smtp", fields: { region: "ap-northeast-1" }, mail: { user: "AKIA…", pass: "${SES_SMTP_PASSWORD}" } },
    { preset: "ses_smtp", fields: { region: "not a region" }, mail: { host: "email-smtp.us-east-1.amazonaws.com" } },
    { preset: "google_relay", fields: {}, mail: { user: "u", pass: "p" } },
    { preset: "gmail", fields: {}, mail: { user: "me@gmail.com" } },
    { preset: "other", fields: {}, mail: { transport: "ses", region: "us-east-1" } },
]

const detectCases: Record<string, unknown>[] = [
    { transport: "ses", region: "us-west-2" },
    { transport: "ses" },
    { host: "email-smtp.eu-west-1.amazonaws.com", port: 587 },
    { host: "smtp-relay.gmail.com" },
    { transport: "smtp", host: "smtp.gmail.com", port: 465, secure: true },
    { host: "mail.example.jp" },
]

const fromCases = ["noreply@example.jp", "kazamap <noreply@example.jp>", " \"kazamap Notifications\" < noreply@example.jp > ", "kazamap", "a@b", "<a@b.jp", "a b@c.jp", undefined]

/** The replaced send endpoint. Records what was sent and what was verified. */
const log: unknown[] = []
type Behavior = "ok" | "auth" | "connect" | "sandbox" | "production" | "disabled" | "no_credentials" | "denied"
let behavior: Behavior = "ok"
const fail = (code: string | undefined, name: string, message: string) => Object.assign(new Error(message), { code, name })
SetMailTransport({
    send: async (mail, message) => {
        log.push({ transport: mail.transport, ...message })
        if (behavior === "auth") { throw fail("EAUTH", "Error", `Invalid login: 535 for user / ${process.env.KZ_ENV_GOLDEN_MAIL_PASS}`) }
    },
    verifySmtp: async mail => {
        log.push({ verify: "smtp", host: mail.host, port: mail.port, secure: mail.secure, user: mail.user, pass: mail.pass ? "<set>" : null })
        if (behavior === "auth") { throw fail("EAUTH", "Error", `Invalid login ${process.env.KZ_ENV_GOLDEN_MAIL_PASS}`) }
        if (behavior === "connect") { throw fail("ESOCKET", "Error", "getaddrinfo ENOTFOUND mail.internal") }
    },
    getSesAccount: async mail => {
        log.push({ verify: "ses", region: mail.region })
        if (behavior === "no_credentials") { throw fail(undefined, "CredentialsProviderError", "Could not load credentials from any providers") }
        if (behavior === "denied") { throw fail(undefined, "AccessDeniedException", "User arn:aws:iam::123:role/x is not authorized") }
        return {
            sendingEnabled: behavior !== "disabled",
            productionAccessEnabled: behavior === "production",
            max24HourSend: behavior === "production" ? 50000 : 200,
        }
    },
})
const take = () => log.splice(0)

const SMTP = { host: "smtp.example.jp", port: 587, user: "kazamap", pass: "${KZ_ENV_GOLDEN_MAIL_PASS}", from: "kazamap <noreply@example.jp>" }
const SES = { transport: "ses", region: "ap-northeast-1", from: "noreply@example.jp" }

const verify = async (config: Record<string, unknown>, b: Behavior = "ok") => {
    behavior = b
    const result = await VerifyMail(config)
    return { result, called: take() }
}

const run = async () => {
    const out: Record<string, unknown> = {}

    out["01 presets"] = {
        build: buildCases.map(c => {
            const preset = MAIL_PRESETS.find(p => p.id === c.preset)!
            const fromPrevious = Object.fromEntries(Object.entries(c.mail ?? {}).filter(([k]) => !preset.keys.includes(k as never)))
            return { ...c, result: ApplyMailPreset({ ...fromPrevious }, preset, c.fields) }
        }),
        detect: detectCases.map(mail => {
            const { preset, fields } = DetectMailPreset(mail)
            return { mail, preset: preset.id, fields }
        }),
    }

    out["02 sender address formats"] = fromCases.map(from => ({ from, address: MailFromAddress(from) ?? null }))
    out["03 IAM policy for SES"] = {
        "with sender and region": JSON.parse(SesIamPolicy({ region: "ap-northeast-1", from: "kazamap <noreply@example.jp>" })),
        "neither": JSON.parse(SesIamPolicy({})),
    }

    out["04 ResolveMail"] = {
        "smtp (default port)": ResolveMail({ host: "h.example.jp", from: "a@example.jp" }),
        "smtp (default port with secure)": ResolveMail({ host: "h.example.jp", from: "a@example.jp", secure: true, default_locale: "en_US" }),
        "expands ${ENV} (pass)": (() => { const r = ResolveMail(SMTP); return typeof r === "string" ? r : { ...r, pass: r.transport === "smtp" && r.pass === process.env.KZ_ENV_GOLDEN_MAIL_PASS ? "<expanded>" : r } })(),
        "ses (region can be omitted)": ResolveMail({ transport: "ses", from: "a@example.jp" }),
        "empty": ResolveMail({}),
        "no host": ResolveMail({ from: "a@example.jp" }),
        "not a sender address": ResolveMail({ host: "h", from: "kazamap" }),
        "unknown transport": ResolveMail({ transport: "sendmail", from: "a@example.jp" } as never),
        "missing environment variable": ResolveMail({ ...SMTP, pass: "${KZ_ENV_GOLDEN_MAIL_MISSING}" }),
    }

    out["05 VerifyMail"] = {
        "smtp passes": await verify(SMTP),
        "smtp authentication failure (the message text is not returned)": await verify(SMTP, "auth"),
        "smtp cannot connect": await verify(SMTP, "connect"),
        "missing environment variable (returns the name)": await verify({ ...SMTP, pass: "${KZ_ENV_GOLDEN_MAIL_MISSING}" }),
        "ses sandbox": await verify(SES, "sandbox"),
        "ses production": await verify(SES, "production"),
        "ses sending is disabled": await verify(SES, "disabled"),
        "ses has no credentials": await verify(SES, "no_credentials"),
        "ses has no permission": await verify(SES, "denied"),
    }

    behavior = "ok"
    out["06 SendMail"] = {
        "sends (empty and duplicate recipients removed)": await SendMail({ to: ["a@example.jp", " a@example.jp ", ""], subject: "s", text: "t" }, SMTP).then(() => take()),
        "ses": await SendMail({ to: ["a@example.jp"], subject: "s", text: "t" }, SES).then(() => take()),
        "masks pass in the failure message": await (async () => {
            behavior = "auth"
            const message = await SendMail({ to: ["a@example.jp"], subject: "s", text: "t" }, SMTP).then(() => "sent", e => (e as Error).message)
            behavior = "ok"
            take()
            return message
        })(),
        "mail is empty": await SendMail({ to: ["a@example.jp"], subject: "s", text: "t" }, {}).then(() => "sent", e => (e as Error).message),
        "no recipients": await SendMail({ to: [" "], subject: "s", text: "t" }, SMTP).then(() => "sent", e => (e as Error).message),
    }

    out["07 setup"] = {
        "MaskSecrets (mail.pass of app)": MaskSecrets("app", { cors: false, mail: { ...SMTP, pass: "plain-secret" } }),
        "FoldMailIntoApp (with mail)": FoldMailIntoApp({ cors: false, mail: { host: "from-app-yaml" } }, SES),
        "FoldMailIntoApp (empty mail leaves app as is)": FoldMailIntoApp({ cors: false, mail: { host: "from-app-yaml" } }, {}),
        "BuildSetupConfigs (goes into mail of app.yaml)": (({ app, mail }) => ({ app, mail }))(BuildSetupConfigs({ app: { cors: false, tile_server_endpoint: "/tiles" }, mail: SES, db: {}, redis: {}, auth: {} })),
        "BuildSetupConfigs (without mail)": (({ app, mail }) => ({ app, mail }))(BuildSetupConfigs({ app: { cors: false, tile_server_endpoint: "/tiles" }, db: {}, redis: {}, auth: {} })),
        "CheckMailConfig (not used when empty)": { result: await CheckMailConfig({}), called: take() },
        "CheckMailConfig (verified when present)": await (async () => { behavior = "connect"; const r = await CheckMailConfig(SMTP); behavior = "ok"; return { result: r, called: take() } })(),
    }

    SetMailTransport(null)
    compareGolden(GOLDEN_PATH, out)
}

await run()
