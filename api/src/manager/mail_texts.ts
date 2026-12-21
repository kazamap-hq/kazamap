// Texts the api sends or creates for people (mail, notifications, names). The core has English only; other languages are provided by
// language packs through texts[locale].mail, notify and names with the same keys (a translation is used only when its {...} placeholders match).
import { FillText, HasTextLocale, TextsFor } from "kazamap-shared/plugin/registry"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { First } from "kazamap-shared/helpers/db"
import type { AppConfig } from "kazamap-shared/types/setup"

/** Mail (invitation, password reset, temporary password, test send). */
export const MAIL_TEXTS = {
    invite_subject: "[kazamap] You are invited",
    invite_body: [
        "You have been invited to kazamap.",
        "Open the link below and set your password to start using it.",
        "",
        "{url}",
        "",
        "The link expires in {days} days and can be used only once.",
        "If you were not expecting this invitation, you can ignore this mail.",
    ].join("\n"),
    reset_subject: "[kazamap] Reset your password",
    reset_body: [
        "We received a request to reset your kazamap password.",
        "Open the link below to set a new password.",
        "",
        "{url}",
        "",
        "The link expires in {minutes} minutes and can be used only once.",
        "If you did not request this, you can ignore this mail. Your password will not change.",
    ].join("\n"),
    temp_password_subject: "[kazamap] Your account has been created",
    temp_password_body: [
        "A kazamap account has been created for you.",
        "Log in with the temporary password below.",
        "",
        "{url}",
        "Email:              {email}",
        "Temporary password: {password}",
        "",
        "You will be asked to change the password when you log in for the first time.",
        "Delete this mail after you log in.",
        "If you were not expecting this, you can ignore this mail.",
    ].join("\n"),
    test_subject: "[kazamap] Test mail",
    test_body: "This is a test mail to check how kazamap sends mail (sent by {uid}).",
} as const

/** Notifications (scheduled import failure, suspension, recovery, routing change, and test send). */
export const NOTIFY_TEXTS = {
    test_title: "Test notification",
    test_text: "This is a test to check kazamap's notification settings (sent by {uid}).",
    failed_title: "Scheduled import failed: {target}",
    disabled_title: "Scheduled import stopped: {target}",
    recovered_title: "Scheduled import recovered: {target}",
    changed_title: "Scheduled import routing changed: {target}",
    /** Destination of a whole-scenario schedule (number of schemas and tables). */
    target_whole: "{schema} (whole: {count} tables)",
    label_table: "Table",
    label_destination: "Destination",
    line_target: "{label}: {target}",
    line_source: "Source: {source}",
    /** Source of a URL import (host name only). */
    source_url: "URL ({host})",
    line_reason: "Reason: {error}",
    line_last_reason: "Last reason: {error}",
    line_failures: "Consecutive failures: {count}",
    line_failures_max: "Consecutive failures: {count} (stops at {max})",
    line_import: "Import: {uid}",
    line_run: "Run: {uid}",
    line_failed_table: "Failed table: {table} ({error})",
    line_new_table: "New table: {table} ({files})",
    line_unmatched: "Skipped files: {files} ({reason})",
    unmatched_no_table: "no table of the scenario matches",
    unmatched_no_plan: "cannot build the import from the scenario: {message}",
    /** File name separator. */
    list_separator: ", ",
    /** Files that do not fit in the list ("a, b and 3 more"). */
    files_more: "{files} and {count} more",
    disabled_failures: "Stopped after {count} consecutive failures. Fix the problem and resume it from the screen.",
    disabled_scenario_deleted: "Stopped because the scenario \"{title}\" it used was deleted. Create the schedule again, or choose another scenario through the API, to resume.",
} as const

/** Names and headings the api creates (copy name, column names of exported coordinates, description of the public link card). */
export const NAME_TEXTS = {
    copy_name: "{name} (copy)",
    latitude: "latitude",
    longitude: "longitude",
    /** Public link card (og:description). A fixed sentence that does not include map contents. Slack does not make a card for a page without og:description. */
    og_description_map: "A map shared on kazamap",
    og_description_layer: "A layer shared on kazamap",
} as const

export type MailTexts = Record<keyof typeof MAIL_TEXTS, string>
export type NotifyTexts = Record<keyof typeof NOTIFY_TEXTS, string>
export type NameTexts = Record<keyof typeof NAME_TEXTS, string>

export const MailTextsFor = (locale: string | null | undefined): MailTexts => TextsFor(MAIL_TEXTS, locale, t => t.mail)
export const NotifyTextsFor = (locale: string | null | undefined): NotifyTexts => TextsFor(NOTIFY_TEXTS, locale, t => t.notify)
export const NameTextsFor = (locale: string | null | undefined): NameTexts => TextsFor(NAME_TEXTS, locale, t => t.names)

/** Default language of the system (default_locale in app.yaml; English when absent). Used for notifications and names whose recipient language is unknown. */
export const SystemLocale = (): string => (GetConfig<AppConfig>("app") || null)?.default_locale || "en_US"

/** Language of notification texts (notify.locale in app.yaml; SystemLocale when absent). Shown to mail and webhook share destinations. */
export const NotifyLocale = (): string => {
    const locale = (GetConfig<AppConfig>("app") || null)?.notify?.locale
    return typeof locale === "string" && locale ? locale : SystemLocale()
}

/**
 * The user's language (default_locale in users). SystemLocale when absent or unreadable.
 * Used for the "copy of" suffix of a duplicate with no name (the web UI builds the name in the screen language, so only API key, MCP and AI requests reach here).
 */
export const UserLocale = async (userUid: string | null | undefined): Promise<string> => {
    if (!userUid) { return SystemLocale() }
    const row = await First<{ default_locale: string | null }>("SELECT default_locale FROM $T{users_live} WHERE uid = $1", [userUid]).catch(() => null)
    // A language with no texts (e.g. ja_JP left behind after a pack was removed) falls back to the system default, not English
    const locale = row?.default_locale
    return locale && HasTextLocale(locale) ? locale : SystemLocale()
}

export { FillText }
