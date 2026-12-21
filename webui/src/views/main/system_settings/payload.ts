import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { CONFIG_APPLY, CONFIG_RESTART_KEYS, type ConfigApply, type ConfigApplyKey } from "kazamap-shared/types/setup"
import { DiffSection, IsSectionChanged } from "@_views/setup_wizard/sections/draft"
import type { SectionId, SetupDraft } from "@_views/setup_wizard/sections/types"
import { FoldRegionMap } from "@_views/setup_wizard/map_config"

// Body of the system settings save (PUT /setup), and when changes take effect.

/** Sections saved from the settings screen (db has its own flow, tile_server is not shown). Order is the review screen order */
export const SETTINGS_SAVE_SECTIONS = ["redis", "auth", "mail", "ai", "error_report", "region_map", "app"] as const satisfies readonly SectionId[]
export type SettingsSection = (typeof SETTINGS_SAVE_SECTIONS)[number]

/** Config file written by the section (mail, ai, error_report go to the same keys in app.yaml; region_map to regions, map and others in app.yaml) */
export const ConfigKeyOf = (s: SectionId): ConfigApplyKey | undefined =>
    ["mail", "ai", "error_report", "region_map"].includes(s) ? "app" : (Object.keys(CONFIG_APPLY) as SectionId[]).includes(s) ? s as ConfigApplyKey : undefined

/** PUT /setup status values that mean progress (ai and error_report rows only have these and their own errors; all write steps are Noop) */
const PROGRESS_STATUSES = ["CHECK_CONFIG", "CHECKED", "UPDATE_CONFIG_COMPLETE", "UPDATE_COMPLETE", "DONE"]

/**
 * The section's part of the save progress (PUT /setup status). mail uses the app row.
 * ai and error_report use their own row (the api's CheckAiConfig / CheckErrorReportConfig) only when it is an error, otherwise the app row
 * that writes them (with ai: null for "not used", the api sends no ai row).
 */
export const StatusOf = (s: SectionId, statuses: Record<string, string>) => {
    const own = statuses[ConfigKeyOf(s) ?? s]
    return ["ai", "error_report"].includes(s) && statuses[s] && !PROGRESS_STATUSES.includes(statuses[s]) ? statuses[s] : own
}

/** When changes take effect */
export const ApplyOf = (s: SectionId): ConfigApply | undefined => {
    const key = ConfigKeyOf(s)
    return key && CONFIG_APPLY[key]
}

export const ChangedSettingsSections = (draft: SetupDraft): SettingsSection[] =>
    SETTINGS_SAVE_SECTIONS.filter(s => IsSectionChanged(draft, s))

/**
 * Body of PUT /setup. Only changed sections are sent (the api does not touch sections that are not sent).
 * - app is written as a section merge (the api's UpdateAppConfig). CheckAppConfig looks at cors and tile_server_endpoint, so app is sent
 *   whole, and sections removed from the YAML are sent as null (the api deletes them).
 * - region_map (country or region and map) is just app.yaml keys shown separately, so it is folded back into app (changing either sends all of app).
 * - mail is written to app.yaml, so changing mail sends app too (the api's FoldMailIntoApp drops mail without app). Turning mail off sets app's mail to null.
 * - ai works the same (FoldAiIntoApp), sent only when changed (otherwise ai in app.yaml is untouched). Empty (not used, no user_key, no draft) sets app's ai to null.
 * - error_report works the same (FoldErrorReportIntoApp), sent only when changed. It cannot be removed from settings (off or users is chosen).
 * - Secrets sent as their placeholder keep the current value. With placeholders, revision is required (the version from GET /setup/current;
 *   a mismatch gives CONFIG_CHANGED).
 */
export const BuildSettingsBody = (draft: SetupDraft, revision: string): AnyObject => {
    const changed = ChangedSettingsSections(draft)
    const body: AnyObject = { revision }
    for (const s of ["redis", "auth"] as const) {
        if (changed.includes(s)) { body[s] = draft.values[s] }
    }
    if (["app", "region_map", "mail", "ai", "error_report"].some(s => changed.includes(s as SettingsSection))) {
        const app = FoldRegionMap(draft.values).app as AnyObject
        const removed = Object.keys(FoldRegionMap(draft.base).app as AnyObject).filter(k => !_.has(app, k))
        const noMail = _.isEmpty(draft.values.mail)
        const noAi = changed.includes("ai") && _.isEmpty(draft.values.ai)
        body.app = { ...app, ..._.fromPairs(removed.map(k => [k, null])), ...(noMail ? { mail: null } : {}), ...(noAi ? { ai: null } : {}) }
        if (!noMail) { body.mail = draft.values.mail }
        if (changed.includes("ai") && !noAi) { body.ai = draft.values.ai }
        if (changed.includes("error_report") && !_.isEmpty(draft.values.error_report)) { body.error_report = draft.values.error_report }
    }
    return body
}

/** Changed keys that take effect only after an api restart (CONFIG_RESTART_KEYS) */
export const RestartKeysChanged = (draft: SetupDraft, s: SectionId): string[] => {
    const key = ConfigKeyOf(s)
    const keys = (key && CONFIG_RESTART_KEYS[key]) || []
    if (!keys.length) { return [] }
    const paths = DiffSection(draft, s).map(e => e.path)
    return keys.filter(k => paths.some(p => p === k || p.startsWith(`${k}.`) || k.startsWith(`${p}.`)))
}
