import _ from "ansuko"
import nodemailer from "nodemailer"
import { GetAccountCommand, SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig, MAIL_TRANSPORTS, MailConfig, ValidMailResult } from "kazamap-shared/types/setup"
import { MailFromAddress } from "kazamap-shared/setup/mail_presets"
import { ExpandEnv, MissingEnvOf } from "@src/manager/util"

// Mail sending: how to send is configured in one place, mail in app.yaml. Used by notifications (notify.ts), password reset and invitations.
//
// SECURITY (mail credentials, destinations):
// - How to send and credentials come only from mail in app.yaml (written by an admin). The recipient is decided by the caller (no endpoint lets a user choose the destination).
// - pass has ${ENV} expanded and is used only inside this file. It is never in responses or logs (redacted from failure messages: RedactSecrets).
//   In the POST /setup and GET /setup/current responses it is masked (the table in shared/setup/secrets.ts).
// - ses takes no credentials (the standard AWS lookup: ECS task role, EC2 instance profile, an SSO profile on a dev machine).
// - VerifyMail does not send (smtp: connect, STARTTLS and auth; ses: GetAccount). POST /setup/valid_mail is also open to guests before setup,
//   so the response is only a code and whether it is sandbox (the text of the destination's response is not returned).

const SEND_TIMEOUT_MS = 10 * 1000

export type ResolvedMail =
    | { transport: "smtp", from: string, host: string, port: number, secure: boolean, user: string | null, pass: string | null, defaultLocale: string }
    | { transport: "ses", from: string, region: string | null, defaultLocale: string }

export interface MailMessage {
    to: string[]
    subject: string
    /** Body (plain text). */
    text: string
}

/** What GetAccount of ses reveals. */
export interface SesAccount {
    sendingEnabled: boolean
    productionAccessEnabled: boolean
    max24HourSend?: number
}

/** Sending hook replaced in tests (so golden tests do not reach SMTP or AWS). */
export interface MailTransportImpl {
    send: (mail: ResolvedMail, message: MailMessage & { from: string }) => Promise<void>
    /** verify of smtp (sends nothing). */
    verifySmtp: (mail: Extract<ResolvedMail, { transport: "smtp" }>) => Promise<void>
    /** GetAccount of ses. */
    getSesAccount: (mail: Extract<ResolvedMail, { transport: "ses" }>) => Promise<SesAccount>
}

const smtpTransport = (mail: Extract<ResolvedMail, { transport: "smtp" }>) => nodemailer.createTransport({
    host: mail.host,
    port: mail.port,
    secure: mail.secure,
    ...(mail.user ? { auth: { user: mail.user, pass: mail.pass ?? "" } } : {}),
    connectionTimeout: SEND_TIMEOUT_MS,
    greetingTimeout: SEND_TIMEOUT_MS,
    socketTimeout: SEND_TIMEOUT_MS,
})

const sesClient = (mail: Extract<ResolvedMail, { transport: "ses" }>) => new SESv2Client({
    // When omitted, the standard AWS lookup (AWS_REGION, region of the profile)
    ...(mail.region ? { region: mail.region } : {}),
    maxAttempts: 2,
    requestHandler: { connectionTimeout: SEND_TIMEOUT_MS, requestTimeout: SEND_TIMEOUT_MS },
})

const defaultTransport: MailTransportImpl = {
    send: async (mail, message) => {
        if (mail.transport === "ses") {
            const client = sesClient(mail)
            try {
                await nodemailer.createTransport({ SES: { sesClient: client, SendEmailCommand } }).sendMail(message)
            } finally {
                client.destroy()
            }
            return
        }
        const transporter = smtpTransport(mail)
        try {
            await transporter.sendMail(message)
        } finally {
            transporter.close()
        }
    },
    verifySmtp: async mail => {
        const transporter = smtpTransport(mail)
        try {
            await transporter.verify()
        } finally {
            transporter.close()
        }
    },
    getSesAccount: async mail => {
        const client = sesClient(mail)
        try {
            const r = await client.send(new GetAccountCommand({}))
            return {
                sendingEnabled: r.SendingEnabled !== false,
                productionAccessEnabled: r.ProductionAccessEnabled === true,
                max24HourSend: r.SendQuota?.Max24HourSend,
            }
        } finally {
            client.destroy()
        }
    },
}

let transport = defaultTransport

/** For golden tests. null restores the original. */
export const SetMailTransport = (t: Partial<MailTransportImpl> | null) => {
    transport = t ? { ...defaultTransport, ...t } : defaultTransport
}

const env = (v: unknown) => typeof v === "string" ? ExpandEnv(v).trim() : ""

/** mail in app.yaml (undefined when absent). */
export const MailConfigOf = (app?: AppConfig | null): MailConfig | undefined =>
    _.isPlainObject(app?.mail) && !_.isEmpty(app!.mail) ? app!.mail : undefined

const currentMailConfig = () => MailConfigOf(GetConfig<AppConfig>("app") || null)

/** Of the ${NAME} written in values, those that are not environment variables of the api. */
export const MissingMailEnv = (config: MailConfig): string[] =>
    MissingEnvOf(["from", "host", "user", "pass", "region"].map(k => config[k as keyof MailConfig]))

/**
 * Turns the mail values into a usable form. If something is missing, throws a code (invalid_parameter, MAIL_ENV_NOT_SET).
 * fallbackLocale is the language of the texts when mail.default_locale is absent (default_locale in app.yaml).
 */
export const ResolveMail = (config: MailConfig | undefined, fallbackLocale?: string): ResolvedMail | string => {
    if (!_.isPlainObject(config) || _.isEmpty(config)) { return "NOT_DEFINED" }
    const kind = config!.transport ?? "smtp"
    if (!(MAIL_TRANSPORTS as readonly string[]).includes(kind)) { return "invalid_parameter" }
    if (MissingMailEnv(config!).length) { return "MAIL_ENV_NOT_SET" }
    const from = env(config!.from)
    if (!MailFromAddress(from)) { return "MAIL_INVALID_FROM" }
    const defaultLocale = env(config!.default_locale) || fallbackLocale || "en_US"
    if (kind === "ses") {
        return { transport: "ses", from, region: env(config!.region) || null, defaultLocale }
    }
    const host = env(config!.host)
    if (!host) { return "invalid_parameter" }
    const secure = config!.secure === true
    return {
        transport: "smtp",
        from,
        host,
        port: _.toNumber(config!.port) || (secure ? 465 : 587),
        secure,
        user: env(config!.user) || null,
        pass: env(config!.pass) || null,
        defaultLocale,
    }
}

/** Redacts credentials (expanded values) from message. */
export const RedactSecrets = (message: string, secrets: (string | null | undefined)[]) =>
    secrets.filter((s): s is string => !!s && s.length >= 4).reduce((m, s) => m.split(s).join("***"), message)

/** Credentials of mail (expanded values). Redacted from failure messages. */
export const MailSecrets = (config: MailConfig | undefined): string[] => _.compact([env(config?.pass)])

const errorMessage = (e: unknown, config: MailConfig | undefined) => RedactSecrets((e as Error)?.message ?? String(e), MailSecrets(config))

/** How the current app.yaml mail sends (null when it is not in a sendable form). */
export const CurrentMail = (): ResolvedMail | null => {
    const app = GetConfig<AppConfig>("app") || null
    const resolved = ResolveMail(MailConfigOf(app), app?.default_locale)
    return _.isString(resolved) ? null : resolved
}

/**
 * Sends mail (using mail in app.yaml). Throws when it cannot send (credentials in message are redacted).
 * The recipient is decided by the caller. Throws mail_not_configured when there is no mail.
 */
export const SendMail = async (message: MailMessage, config: MailConfig | undefined = currentMailConfig()): Promise<void> => {
    const mail = ResolveMail(config)
    if (_.isString(mail)) { throw new Error(mail === "NOT_DEFINED" ? "mail_not_configured" : mail) }
    const to = _.uniq(message.to.map(t => t.trim()).filter(Boolean))
    if (!to.length) { throw new Error("no recipients") }
    try {
        await transport.send(mail, { from: mail.from, ...message, to })
    } catch (e) {
        throw new Error(errorMessage(e, config))
    }
}

/**
 * The address named when SES did not send to an address that is not verified. Null otherwise.
 * In the sandbox, the recipient must be verified as well as the sender (a test send to oneself came out with the English SES text as is).
 */
export const SesUnverifiedIdentities = (message: string): string[] | null => {
    const m = /not verified\. The following identities failed the check in region [^:]+: (.+)$/i.exec(message)
    return m ? m[1].split(",").map(s => s.trim()).filter(Boolean) : null
}

/** Decides the code to return from a nodemailer SMTP error code (EAUTH etc.). */
const smtpErrorCode = (e: unknown): string =>
    ["EAUTH", "ENOAUTH"].includes((e as { code?: string })?.code ?? "") ? "MAIL_AUTH_ERROR" : "MAIL_CONNECT_ERROR"

/** Decides the code to return from an AWS SDK error (no credentials, no permission, no region). */
const sesErrorCode = (e: unknown): string => {
    const name = (e as Error)?.name ?? ""
    const message = (e as Error)?.message ?? ""
    if (["CredentialsProviderError"].includes(name) || /credential/i.test(message)) { return "MAIL_SES_NO_CREDENTIALS" }
    if (["AccessDeniedException", "UnrecognizedClientException", "InvalidSignatureException"].includes(name)) { return "MAIL_SES_ACCESS_DENIED" }
    if (/region is missing/i.test(message)) { return "MAIL_SES_REGION_MISSING" }
    return "MAIL_SES_ERROR"
}

/**
 * Checks without sending (POST /setup/valid_mail and CheckMailConfig on the confirmation screen). smtp: connect, STARTTLS and auth; ses: GetAccount.
 * Returns only a code, and for ses whether it is sandbox and the daily limit (the text of the destination's response is not returned; it is logged redacted).
 */
export const VerifyMail = async (config: MailConfig | undefined): Promise<ValidMailResult> => {
    const mail = ResolveMail(config)
    if (_.isString(mail)) {
        return { status: mail, ...(mail === "MAIL_ENV_NOT_SET" ? { missing_env: MissingMailEnv(config!) } : {}) }
    }
    if (mail.transport === "smtp") {
        try {
            await transport.verifySmtp(mail)
            return { status: true }
        } catch (e) {
            console.warn("[Mail]", "smtp verify failed", errorMessage(e, config))
            return { status: smtpErrorCode(e) }
        }
    }
    try {
        const account = await transport.getSesAccount(mail)
        if (!account.sendingEnabled) { return { status: "MAIL_SES_SENDING_DISABLED" } }
        return { status: true, ses: { sandbox: !account.productionAccessEnabled, max_24_hour_send: account.max24HourSend } }
    } catch (e) {
        console.warn("[Mail]", "ses GetAccount failed", errorMessage(e, config))
        return { status: sesErrorCode(e) }
    }
}

