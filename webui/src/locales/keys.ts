import type { HelpId } from "kazamap-shared/helpers/help_refs"
import { Packs } from "kazamap-shared/plugin/registry"
import { LOCALE_ID_RE } from "kazamap-shared/plugin/types"
import LOCALE_EN_US from "./en_US"
import type { LOCALES } from "./types"
import { CORE_LOCALE } from "./core_locale"

// UI languages. The core has only English (en_US); other languages come from packs in webui/locales/<locale>/index.ts
// (plugins/<pack>/webui/locales/…, or plugins/<bundle>/<pack>/webui/locales/… for a pack inside a bundle).
// Like the guides (guides/index.ts), they load lazily with import.meta.glob, fetching only the chosen language.
// Pack files that are present but not in the build are not used (filtered by the dir of Packs).
// Pack texts are strings only (and arrays/objects of them; plugin-api/check.ts checks this. Pack code never runs in the webui)

/** The core language (kept in core_locale.ts, which has no glob) */
export { CORE_LOCALE }

/** Language id (ja_JP etc.; the core en_US and those packs provide) */
export type LocaleKey = string

const PACK_LOCALES = import.meta.glob<{ default: unknown }>(["../../../plugins/*/webui/locales/*/index.ts", "../../../plugins/*/*/webui/locales/*/index.ts"])

/** Pack directory above webui/locales (relative to plugins/; <bundle>/<pack> inside a bundle) and the language */
const PACK_PATH_RE = /\/plugins\/((?:[^/]+\/)?[^/]+)\/webui\/locales\/([^/]+)\/index\.ts$/

/** Shape of a language id (ja_JP, en_US, pt_BR, zh_Hant_TW, ...) */
const LOCALE_KEY_RE = LOCALE_ID_RE

type PackLocale = { dir: string, locale: string, load: () => Promise<{ default: unknown }> }

let packLocales: PackLocale[] | undefined
/** Pack languages in the build (in pack order; when several packs have the same language, the earlier pack wins) */
const packLocalesOf = (): PackLocale[] => {
    if (packLocales) { return packLocales }
    const dirs = Packs().map(p => p.dir).filter((d): d is string => typeof d === "string")
    packLocales = Object.entries(PACK_LOCALES)
        .map(([path, load]) => ({ m: path.match(PACK_PATH_RE), load }))
        .filter(x => x.m && dirs.includes(x.m[1]) && LOCALE_KEY_RE.test(x.m[2]))
        .map(x => ({ dir: x.m![1], locale: x.m![2], load: x.load }))
        .sort((a, b) => dirs.indexOf(a.dir) - dirs.indexOf(b.dir))
    return packLocales
}

let localeKeys: LocaleKey[] | undefined
/** Selectable languages (core English first, then the pack languages in the build) */
export const LocaleKeys = (): LocaleKey[] =>
    localeKeys ??= [CORE_LOCALE, ...new Set(packLocalesOf().map(p => p.locale).filter(l => l !== CORE_LOCALE))]

export const IsLocaleKey = (key: unknown): key is LocaleKey => typeof key === "string" && LocaleKeys().includes(key)

/** BCP 47 language tag (ja_JP → ja-JP) */
export const LocaleTag = (key: LocaleKey) => key.replaceAll("_", "-")

/**
 * Language name (language switcher, mail language, ...), in that language itself (日本語, English).
 * The region is shown only when another region of the same language is selectable (en_US and en_GB)
 */
export const LocaleLabel = (key: LocaleKey): string => {
    const lang = key.split("_")[0]
    const sameLang = LocaleKeys().filter(k => k.split("_")[0] === lang).length > 1
    try {
        const tag = LocaleTag(key)
        return new Intl.DisplayNames([tag], { type: "language" }).of(sameLang ? tag : lang) ?? key
    } catch {
        return key
    }
}

/** An object that is not an array */
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Values usable as texts (strings and arrays/objects of them; the shape the pack check plugin-api/check_ui_texts.ts allows) */
/** Shape of a link URL */
const LINK_URL_RE = /^https?:\/\/[^\s"'<>]+$/

const isTextValue = (v: unknown): boolean =>
    typeof v === "string" || (Array.isArray(v) ? v.every(isTextValue) : isPlainObject(v) && Object.values(v).every(isTextValue))

/**
 * Overlays a pack translation on English (missing keys stay English). Keys not in English and values of a different shape (a non-string where a string is) are ignored.
 * Arrays (lists of strings, lists of { title, body }) are replaced as a whole
 */
const overlay = (base: unknown, over: unknown): unknown => {
    if (isPlainObject(base)) {
        if (!isPlainObject(over)) { return base }
        return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, Object.hasOwn(over, k) ? overlay(v, over[k]) : v]))
    }
    // Where the English text is a link (http(s) URL), the translation is used only if it is an http(s) URL too (a pack translation cannot point it at javascript: or anything else;
    // same as URL_VALUE_RE in plugin-api/check_ui_texts.ts)
    if (typeof base === "string") { return typeof over === "string" && (!LINK_URL_RE.test(base) || LINK_URL_RE.test(over)) ? over : base }
    if (Array.isArray(base)) { return Array.isArray(over) && isTextValue(over) ? over : base }
    return base
}

const loaded = new Map<LocaleKey, Promise<LOCALES>>([[CORE_LOCALE, Promise.resolve(LOCALE_EN_US)]])
/** Texts of loaded languages (kept apart from the Promises so LocaleProvider can show them from the first render without waiting) */
const ready = new Map<LocaleKey, LOCALES>([[CORE_LOCALE, LOCALE_EN_US]])

/** Texts of a loaded language; undefined if not loaded yet (core English is always there) */
export const LoadedLocale = (key: LocaleKey): LOCALES | undefined => ready.get(key)

/**
 * Texts of a language (pack translations overlaid on English). Packs that fail to load are skipped (English shows).
 * When several packs have the same language, they are overlaid from the last so the earliest pack wins
 */
export const LoadLocale = (key: LocaleKey): Promise<LOCALES> => {
    const hit = loaded.get(key)
    if (hit) { return hit }
    const p = (async () => {
        const packs = packLocalesOf().filter(x => x.locale === key)
        const texts = await Promise.all(packs.map(x => x.load().then(m => m.default, e => { console.error(`locale ${key} of ${x.dir}`, e); return undefined })))
        const merged = texts.reduceRight<unknown>((acc, t) => overlay(acc, t), LOCALE_EN_US) as LOCALES
        // If any pack failed to load, do not cache (reload when the language is chosen next; one failure does not leave the page in English)
        if (texts.some(t => t === undefined)) { loaded.delete(key); return merged }
        ready.set(key, merged)
        return merged
    })()
    loaded.set(key, p)
    return p
}

let current: LOCALES = LOCALE_EN_US
/**
 * Texts of the language now shown (for use outside React: the app-wide error screen components/errorBoundary.tsx
 * is outside the locale Provider, so it reads them here). English before a language loads
 */
export const CurrentTexts = (): LOCALES => current
/** Called when LocaleProvider changes the shown language */
export const SetCurrentTexts = (texts: LOCALES) => { current = texts }

/**
 * Keys of the settings "?" texts (help.texts) must be in the guide location table (HELP_REFS) (an unknown key makes the type never, and the true below a type error).
 * Not written with satisfies in en_US/help.ts because plugin-api (UiTexts) reads en_US as a type and cannot resolve kazamap-shared there
 */
export const HELP_TEXT_KEYS_OK: [Exclude<keyof LOCALES["help"]["texts"], HelpId>] extends [never] ? true : never = true
