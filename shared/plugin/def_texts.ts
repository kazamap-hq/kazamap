// Overlays translated definition texts (a language pack's texts[locale].defs) onto the LocalizedText values of definitions.
// Core definitions (world-wide layers, built-in basemaps, fonts, SRIDs) carry English only; other languages come from language packs, keyed by definition id.
// Applied once, when the registry loads. A value the definition already has for a locale wins (a pack's own translation is not overwritten).
import _ from "ansuko"
import { LOCALE_ID_RE, type DefTextKind, type DefTextTree, type LocalizedText, type PackDefTexts } from "./types"

/** Translations for one locale (earlier entries win). */
export interface DefTextsOfLocale {
    locale: string
    defs: PackDefTexts
}

/** Whether k is a LocalizedText key: und or a language id (same shape as UI locale ids, LOCALE_ID_RE, so a later pack's zh_Hant_TW translation is not dropped). */
const isLocaleKey = (k: string) => k === "und" || LOCALE_ID_RE.test(k)

/** Whether v is a LocalizedText: a non-empty object whose keys are all locales and values all strings. */
const isLocalized = (v: unknown): v is LocalizedText => {
    if (!_.isPlainObject(v)) { return false }
    const entries = Object.entries(v as object)
    return entries.length > 0 && entries.every(([k, x]) => isLocaleKey(k) && typeof x === "string")
}

/** Key of an array element: its id or value (null if neither). */
const keyOfElement = (e: unknown): string | null => {
    if (!_.isPlainObject(e)) { return null }
    const o = e as { id?: unknown, value?: unknown }
    return typeof o.id === "string" ? o.id : typeof o.value === "string" ? o.value : null
}

/**
 * Overlays a translation tree onto (part of) a definition. Returns the same object when nothing changes (keeps registry checks and SQL copies identical).
 * A leaf (string) is filled in only when the definition side is a LocalizedText without a value for that locale. Fields the definition lacks are ignored.
 */
export const OverlayDefText = <T>(def: T, tree: DefTextTree | undefined, locale: string): T => {
    if (tree === undefined || def === undefined || def === null) { return def }
    if (typeof tree === "string") {
        return isLocalized(def) && def[locale] === undefined ? { ...def, [locale]: tree } as T : def
    }
    if (Array.isArray(def)) {
        let changed = false
        const out = def.map((e, i) => {
            const sub = Array.isArray(tree) ? tree[i] : _.isPlainObject(tree) ? (() => {
                const k = keyOfElement(e)
                return k !== null && Object.hasOwn(tree, k) ? (tree as Record<string, DefTextTree>)[k] : undefined
            })() : undefined
            const next = OverlayDefText(e, sub, locale)
            if (next !== e) { changed = true }
            return next
        })
        return changed ? out as T : def
    }
    if (!_.isPlainObject(def) || !_.isPlainObject(tree) || Array.isArray(tree)) { return def }
    let out: Record<string, unknown> | null = null
    for (const key of Object.keys(tree)) {
        if (!Object.hasOwn(def as object, key)) { continue }
        const cur = (def as Record<string, unknown>)[key]
        const next = OverlayDefText(cur, (tree as Record<string, DefTextTree>)[key], locale)
        if (next !== cur) { (out ??= { ...def as Record<string, unknown> })[key] = next }
    }
    return (out ?? def) as T
}

/** Overlays the translations of all locales onto a list of definitions of the given kind. keyOf returns a definition's key (default: id). */
export const OverlayDefTexts = <T>(defs: T[], kind: DefTextKind, texts: readonly DefTextsOfLocale[], keyOf: (d: T) => string = d => (d as { id: string }).id): T[] => {
    if (!texts.length || !defs.length) { return defs }
    let changed = false
    const out = defs.map(d => {
        let next = d
        const key = keyOf(d)
        for (const t of texts) {
            const table = t.defs[kind]
            if (table && Object.hasOwn(table, key)) { next = OverlayDefText(next, table[key], t.locale) }
        }
        if (next !== d) { changed = true }
        return next
    })
    return changed ? out : defs
}
