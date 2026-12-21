import type { MailConfig } from "../types/setup"

// Presets for sending mail. Same shape as oidc_presets.ts: each preset asks only for what it needs and builds the mail values.
// To add one, add it here and its display name (customize.mail.preset_labels in the web UI's locales). The web UI's mail form is built
// from this list; field labels are in customize.mail in the web UI's locales.
// Display names carry descriptions such as "(API)" or "(SMTP relay)", so they live in the web UI's locales per language, not here.

export type MailPresetId = "ses_api" | "ses_smtp" | "google_relay" | "gmail" | "other"

export interface MailPresetField {
    key: string
    required: boolean
    placeholder?: string
}

export interface MailPreset {
    id: MailPresetId
    /** Fields used to build the values (not keys of mail; e.g. the region) */
    fields: MailPresetField[]
    /** Whether user and pass are asked. none removes them (the previous preset's credentials are not carried over) */
    credentials: "required" | "optional" | "none"
    /** Keys this preset builds (switching presets removes values built by the previous one) */
    keys: (keyof MailConfig)[]
    /** Builds from the field values. Keys set to undefined are removed */
    build: (fields: Record<string, string>) => Partial<MailConfig>
    /** Returns the field values if the current value was built by this preset (when the form is reopened or written in YAML) */
    detect: (mail: Partial<MailConfig>) => Record<string, string> | undefined
}

/** AWS region (ap-northeast-1 etc.) */
const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d+$/
const SES_SMTP_HOST_RE = /^email-smtp\.([a-z0-9-]+)\.amazonaws\.com$/

const SMTP_KEYS: (keyof MailConfig)[] = ["transport", "host", "port", "secure", "region"]

export const MAIL_PRESETS: MailPreset[] = [
    {
        id: "ses_api",
        // The region may be omitted (left to AWS's standard lookup, such as the API's AWS_REGION)
        fields: [{ key: "region", required: false, placeholder: "ap-northeast-1" }],
        credentials: "none",
        keys: SMTP_KEYS,
        build: f => ({ transport: "ses", region: (f.region ?? "").trim() || undefined }),
        detect: mail => mail.transport === "ses" ? { region: mail.region ?? "" } : undefined,
    },
    {
        id: "ses_smtp",
        fields: [{ key: "region", required: true, placeholder: "ap-northeast-1" }],
        credentials: "required",
        keys: SMTP_KEYS,
        build: f => {
            const region = (f.region ?? "").trim()
            return {
                transport: "smtp",
                host: AWS_REGION_RE.test(region) ? `email-smtp.${region}.amazonaws.com` : undefined,
                port: 587,
            }
        },
        detect: mail => {
            const m = (mail.host ?? "").match(SES_SMTP_HOST_RE)
            return mail.transport !== "ses" && m ? { region: m[1] } : undefined
        },
    },
    {
        id: "google_relay",
        // Either allowed by the sender's IP (no authentication) or SMTP authentication (a Workspace address and app password),
        // both set in the admin console. Lines whose IP changes can only use SMTP authentication, so credentials are optional
        // (with none the fields would not show, and user / pass written under other SMTP would be lost on reopening).
        fields: [],
        credentials: "optional",
        keys: SMTP_KEYS,
        build: () => ({ transport: "smtp", host: "smtp-relay.gmail.com", port: 587 }),
        detect: mail => mail.transport !== "ses" && mail.host === "smtp-relay.gmail.com" ? {} : undefined,
    },
    {
        id: "gmail",
        // user is the address. Requires 2-step verification
        fields: [],
        credentials: "required",
        keys: SMTP_KEYS,
        build: () => ({ transport: "smtp", host: "smtp.gmail.com", port: 465, secure: true }),
        detect: mail => mail.transport !== "ses" && mail.host === "smtp.gmail.com" ? {} : undefined,
    },
    {
        id: "other",
        // The form asks host, port and secure directly
        fields: [],
        credentials: "optional",
        keys: ["transport", "region"],
        build: () => ({ transport: "smtp" }),
        detect: () => ({}),
    },
]

/** Preset and field values matching the current value; "other" if none matches. Whether it is empty (no mail) is up to the caller */
export const DetectMailPreset = (mail: Partial<MailConfig>): { preset: MailPreset, fields: Record<string, string> } => {
    for (const preset of MAIL_PRESETS) {
        const fields = preset.detect(mail)
        if (fields) { return { preset, fields } }
    }
    // Unreachable: other's detect always returns
    return { preset: MAIL_PRESETS[MAIL_PRESETS.length - 1], fields: {} }
}

/** Overlays the values built by the preset (undefined keys removed; presets without credentials also remove user and pass) */
export const ApplyMailPreset = <T extends Partial<MailConfig>>(mail: T, preset: MailPreset, fields: Record<string, string>): T => {
    const next: Record<string, unknown> = { ...mail, ...preset.build(fields) }
    if (preset.credentials === "none") {
        delete next.user
        delete next.pass
    }
    for (const k of Object.keys(next)) {
        if (next[k] === undefined) { delete next[k] }
    }
    return next as T
}

const ADDRESS = "[^\\s@<>\"]+@[^\\s@<>\"]+\\.[^\\s@<>\"]+"
const FROM_RE = new RegExp(`^(?:${ADDRESS}|[^<>]*<\\s*(${ADDRESS})\\s*>)$`)

/** Returns the address if the sender has the form `Name <address>` or is an address. Shared by the API's check and the web UI's input check */
export const MailFromAddress = (from: string | undefined): string | undefined => {
    const v = (from ?? "").trim()
    const m = v.match(FROM_RE)
    return m ? (m[1] ?? v) : undefined
}

/**
 * SECURITY (least privilege): IAM policy to attach when sending through the Amazon SES API. Sending is limited to the sender's
 * identity (the verified address or its domain), plus GetAccount used by the check (POST /setup/valid_mail).
 * The account ID is unknown, so it is * (allowed in IAM Resource).
 */
export const SesIamPolicy = (mail: Partial<MailConfig>): string => {
    const region = (mail.region ?? "").trim() || "*"
    const address = MailFromAddress(mail.from)
    const identities = address
        ? [`arn:aws:ses:${region}:*:identity/${address.split("@")[1]}`, `arn:aws:ses:${region}:*:identity/${address}`]
        : [`arn:aws:ses:${region}:*:identity/*`]
    return JSON.stringify({
        Version: "2012-10-17",
        Statement: [
            { Sid: "KazamapSendMail", Effect: "Allow", Action: "ses:SendEmail", Resource: identities },
            { Sid: "KazamapCheckAccount", Effect: "Allow", Action: "ses:GetAccount", Resource: "*" },
        ],
    }, null, 2)
}
