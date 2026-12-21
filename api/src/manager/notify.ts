import _ from "ansuko"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import {
    AppConfig, NOTIFY_EVENTS, NOTIFY_WEBHOOK_TYPES, NotifyConfig, NotifyEvent, NotifyWebhookConfig,
} from "kazamap-shared/types/setup"
import { ExpandEnv } from "@src/manager/util"
import { MailConfigOf, MailSecrets, RedactSecrets, ResolveMail, SendMail } from "@src/manager/mail"

// Notifications to admins: email (including how to send) and webhooks (Slack bot etc.) configured by an admin in app.yaml.
// How to send mail is mail in app.yaml (manager/mail.ts); notify.email holds only the recipients. Without mail, no mail is sent.
// Currently used for failure, suspension and recovery of Sync tables (scheduled imports). Notification is best effort: a failure does not stop the caller (it is only logged).
//
// SECURITY (notification destinations, credentials):
// - Destinations and credentials come only from notify in app.yaml (written by an admin). Users cannot choose destinations. Webhook URLs and the Slack API are admin settings,
//   so they do not go through the safe_fetch.ts check (they may send to an intranet receiver; same treatment as base_url of ai).
// - Passwords, tokens, URLs and headers have ${ENV} expanded and are used only inside this file. They are never in responses (NotifyInfo, POST /system/notify) or logs
//   (credential strings are redacted from failure messages: RedactSecrets). In the POST /setup and GET /setup/current responses they are masked (the table in shared/setup/secrets.ts).
// - The body holds a summary built by the caller (table name, import source, failure reason). Values of user data are never included.
//   The import source URL is not shown (host name only: a path or query may contain a key; see notifySourceName in schedule.ts).

const SEND_TIMEOUT_MS = 10 * 1000

export interface NotifyMessage {
    event: NotifyEvent
    /** Subject, and the bold line of Slack. */
    title: string
    /** Body (plain text). */
    text: string
    /** Value passed to a json webhook (must not contain credentials or values of user data). */
    data?: Record<string, unknown>
    /** Added to the mail recipients (the person who registered the schedule; not used when notify.email.notify_owner is false). */
    ownerEmails?: string[]
}

/** Result per destination (response of POST /system/notify; credentials are not included). */
export interface NotifyResult {
    channel: "email" | NotifyWebhookConfig["type"]
    ok: boolean
    message?: string
}

interface ResolvedEmail {
    to: string[]
    notifyOwner: boolean
}

/** Sending hook replaced in tests (so golden tests do not reach HTTP; the mail hook is SetMailTransport in manager/mail.ts). */
export interface NotifyTransport {
    fetch: typeof fetch
}

const defaultTransport: NotifyTransport = {
    fetch: (input, init) => fetch(input, init),
}

let transport = defaultTransport

/** For golden tests. null restores the original. */
export const SetNotifyTransport = (t: Partial<NotifyTransport> | null) => {
    transport = t ? { ...defaultTransport, ...t } : defaultTransport
}

const appConfig = () => GetConfig<AppConfig>("app") || {}

const env = (v: unknown) => typeof v === "string" ? ExpandEnv(v).trim() : ""

/** Recipients (notify.email). Null when how to send (mail in app.yaml) is absent or not in a sendable form. */
const resolveEmail = (config: NotifyConfig["email"], app: AppConfig): ResolvedEmail | null => {
    if (!_.isPlainObject(config)) { return null }
    const mail = MailConfigOf(app)
    if (!mail) {
        console.warn("[Notify]", "notify.email needs mail in app.yaml")
        return null
    }
    const resolved = ResolveMail(mail)
    if (_.isString(resolved)) {
        console.warn("[Notify]", "mail in app.yaml is not usable", resolved)
        return null
    }
    return {
        to: Array.isArray(config!.to) ? config!.to.map(env).filter(Boolean) : [],
        notifyOwner: config!.notify_owner !== false,
    }
}

const webhooks = (config: NotifyConfig): NotifyWebhookConfig[] =>
    (Array.isArray(config.webhooks) ? config.webhooks : []).filter(w => _.isObject(w) && (NOTIFY_WEBHOOK_TYPES as readonly string[]).includes(w.type))

/** All credentials in the config (expanded values). Redacted from the failure message of every destination (a library does not include another destination's values, but just in case). */
const allSecrets = (config: NotifyConfig, app: AppConfig): string[] => [
    ...MailSecrets(MailConfigOf(app)),
    ...webhooks(config).flatMap(w => w.type === "slack" ? [env(w.url)]
        : w.type === "slack_bot" ? [env(w.token)]
            : [env(w.url), ...(_.isObject(w.headers) ? Object.values(w.headers).map(env) : [])]),
].filter(Boolean)

const postJson = async (url: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await transport.fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        redirect: "error",
    })
    if (!res.ok) { throw new Error(`HTTP ${res.status}`) }
    return res
}

const sendWebhook = async (w: NotifyWebhookConfig, msg: NotifyMessage, secrets: string[]): Promise<NotifyResult> => {
    try {
        if (w.type === "slack") {
            const url = env(w.url)
            if (!url) { throw new Error("url is empty") }
            await postJson(url, { text: `*${msg.title}*\n${msg.text}` })
        } else if (w.type === "slack_bot") {
            const token = env(w.token)
            if (!token || !w.channel) { throw new Error("token and channel are required") }
            const res = await postJson("https://slack.com/api/chat.postMessage", { channel: w.channel, text: `*${msg.title}*\n${msg.text}` }, { Authorization: `Bearer ${token}` })
            const json = await res.json().catch(() => null) as { ok?: boolean, error?: string } | null
            if (!json?.ok) { throw new Error(`slack: ${json?.error ?? "unknown error"}`) }
        } else {
            const url = env(w.url)
            const headers = _.isObject(w.headers) ? Object.fromEntries(Object.entries(w.headers).map(([k, v]) => [k, env(v)])) : {}
            if (!url) { throw new Error("url is empty") }
            await postJson(url, { event: msg.event, title: msg.title, text: msg.text, data: msg.data ?? {} }, headers)
        }
        return { channel: w.type, ok: true }
    } catch (e) {
        return { channel: w.type, ok: false, message: RedactSecrets((e as Error)?.message ?? String(e), secrets) }
    }
}

const sendEmail = async (email: ResolvedEmail, msg: NotifyMessage, secrets: string[]): Promise<NotifyResult | null> => {
    const to = _.uniq([...email.to, ...(email.notifyOwner ? msg.ownerEmails ?? [] : [])].filter(Boolean))
    if (!to.length) { return null }
    try {
        await SendMail({ to, subject: `[kazamap] ${msg.title}`, text: msg.text })
        return { channel: "email", ok: true }
    } catch (e) {
        return { channel: "email", ok: false, message: RedactSecrets((e as Error)?.message ?? String(e), secrets) }
    }
}

/** Sends a notification (to every configured destination). Never throws on failure. force sends regardless of notify.events (the test send of POST /system/notify). */
export const Notify = async (msg: NotifyMessage, force = false): Promise<NotifyResult[]> => {
    const app = appConfig()
    const config = app.notify ?? {}
    const events = Array.isArray(config.events) ? config.events : [...NOTIFY_EVENTS]
    if (!force && !events.includes(msg.event)) { return [] }
    const email = resolveEmail(config.email, app)
    const secrets = allSecrets(config, app)
    const results = (await Promise.all([
        ...(email ? [sendEmail(email, msg, secrets)] : []),
        ...webhooks(config).map(w => sendWebhook(w, msg, secrets)),
    ])).filter((r): r is NotifyResult => r !== null)
    for (const r of results.filter(r => !r.ok)) {
        console.warn("[Notify]", msg.event, r.channel, r.message)
    }
    return results
}

/** Information shown on screen (only what is configured; credentials are not included). */
export const NotifyInfo = () => {
    const app = appConfig()
    const config = app.notify ?? {}
    return {
        email: !!resolveEmail(config.email, app),
        webhooks: webhooks(config).map(w => w.type),
    }
}

