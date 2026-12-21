import { type CSSProperties, type PropsWithChildren, useEffect, useRef, useState } from "react"
import { API_BASE_URL } from "@_manager/api"
import { CORE_LOCALE, IsLocaleKey, LoadedLocale, LoadLocale, LocaleKeys, LocaleTag, SetCurrentTexts, type LocaleKey } from "./keys"
import { LocaleContext, LocaleKeyContext, SetLocaleContext } from "./helper"
import type { LOCALES } from "./types"

const STORAGE_KEY = "locale"

/** The language the user chose (language switcher), or null */
const savedLocale = (): LocaleKey | null => {
    try {
        const saved = localStorage.getItem(STORAGE_KEY)
        return IsLocaleKey(saved) ? saved : null
    } catch {
        return null
    }
}

/** Whether the user has chosen a language in this browser (if not, the user's own language from GET /auth/locale is used after sign-in) */
export const HasSavedLocale = (): boolean => savedLocale() !== null

/** The language used when no language matches the browser and the system default language cannot be read */
const FALLBACK_LOCALE: LocaleKey = CORE_LOCALE

/**
 * The language that matches the browser languages (in navigator.languages order; only languages in the build): first one that matches with the region (ja-JP → ja_JP), else one that matches the language only (en-GB → en_US). null if none.
 * When the user has not chosen one, this comes before the system default language
 */
const browserLocale = (): LocaleKey | null => {
    const languages = typeof navigator === "undefined" ? [] : navigator.languages?.length ? navigator.languages : [navigator.language]
    for (const language of languages) {
        const [lang, region] = (language ?? "").split("-")
        if (!lang) { continue }
        const keys = LocaleKeys()
        const exact = keys.find(k => k.toLowerCase() === `${lang}_${region ?? ""}`.toLowerCase())
        const hit = exact ?? keys.find(k => k.toLowerCase().startsWith(`${lang.toLowerCase()}_`))
        if (hit) { return hit }
    }
    return null
}

/**
 * The system default language (default_locale in app.yaml; GET /system/defaults can be read before sign-in). Used only when no language matches the browser.
 * null before setup (503), when it cannot be read, or for an unknown language. Does not use the shared API helpers (so the 503 before setup does not move the screen)
 */
const fetchSystemLocale = async (): Promise<LocaleKey | null> => {
    try {
        const res = await fetch(`${API_BASE_URL}/system/defaults`, { credentials: "same-origin" })
        if (!res.ok) { return null }
        const locale = ((await res.json()) as { rows?: { locale?: unknown }[] })?.rows?.[0]?.locale
        return IsLocaleKey(locale) ? locale : null
    } catch {
        return null
    }
}

/**
 * The language on opening (saved choice → browser language → en_US). Decided when this module loads (before createRoot in main.tsx);
 * a pack language starts loading here (shortens the wait before the first render)
 */
const INITIAL_KEY: LocaleKey = savedLocale() ?? browserLocale() ?? FALLBACK_LOCALE
void LoadLocale(INITIAL_KEY)
/**
 * The user has not chosen a language and none matches the browser (ask for the system default). Until the answer comes (at most INITIAL_WAIT_MS) show the skeleton,
 * so English does not flash before switching to the system default
 */
const ASK_SYSTEM = !savedLocale() && !browserLocale()

/** Longest wait for the initial language. After it, show English and switch once the language has loaded */
const INITIAL_WAIT_MS = 3000

type Shown = { key: LocaleKey, texts: LOCALES }

/** If loaded, what to show for that language (also sets CurrentTexts); otherwise null */
const shownIfReady = (key: LocaleKey): Shown | null => {
    const texts = LoadedLocale(key)
    if (!texts) { return null }
    SetCurrentTexts(texts)
    return { key, texts }
}

/** Pulse period of the boot skeleton in index.html and the delay before it shows (same values as the CSS in index.html) */
const BOOT_PULSE_MS = 1600
const BOOT_SHOW_DELAY_MS = 400

/**
 * Shown while waiting for the language. Draws the same boxes as the boot skeleton in index.html (pulsing boxes without text).
 * React re-rendering restarts the animation, so the show delay and the pulse phase follow the time since opening (no visible break)
 */
const BootSkeleton = () => {
    const [style] = useState(() => {
        const t = performance.now()
        return { "--kz-boot-in": `${Math.max(0, BOOT_SHOW_DELAY_MS - t)}ms`, "--kz-boot-phase": `${-Math.round(t % BOOT_PULSE_MS)}ms` } as CSSProperties
    })
    return (
        <div className="kz-boot" aria-busy="true" style={style}>
            <div className="kz-boot-logo" />
            <div className="kz-boot-bar" />
            <div className="kz-boot-line" />
        </div>
    )
}

export const LocaleProvider = ({ children }: PropsWithChildren) => {
    const [key, setKey] = useState<LocaleKey>(INITIAL_KEY)
    // The language and texts shown. Pack languages load lazily, so on a switch the previous language stays until the new one loads (the screen never goes blank).
    // On opening, only the text-less skeleton (BootSkeleton) shows until the first language loads (so English does not flash). Loading started above; English needs no wait.
    // If it has not loaded after INITIAL_WAIT_MS, show English
    const [shown, setShown] = useState<Shown | null>(() => ASK_SYSTEM ? null : shownIfReady(INITIAL_KEY))
    // While asking for the system default language (ASK_SYSTEM). The initial language (English) is not shown meanwhile
    const askingSystem = useRef(ASK_SYSTEM)

    useEffect(() => {
        const timer = setTimeout(() => setShown(s => s ?? shownIfReady(CORE_LOCALE)), INITIAL_WAIT_MS)
        return () => clearTimeout(timer)
    }, [])

    // If the user has not chosen and no language matches the browser, use the system default language (not saved as the user's choice).
    // Order: saved choice → browser language → system default → en_US
    useEffect(() => {
        if (!ASK_SYSTEM) { return }
        let alive = true
        void fetchSystemLocale().then(locale => {
            if (!alive) { return }
            askingSystem.current = false
            if (locale && locale !== INITIAL_KEY && !savedLocale()) { setKey(locale); return }
            setShown(s => s ?? shownIfReady(INITIAL_KEY))
        })
        return () => { alive = false }
    }, [])

    useEffect(() => {
        let alive = true
        void LoadLocale(key).then(texts => {
            if (!alive || (askingSystem.current && key === INITIAL_KEY)) { return }
            SetCurrentTexts(texts)
            setShown(s => s?.key === key && s.texts === texts ? s : { key, texts })
        })
        return () => { alive = false }
    }, [key])

    // Match <html lang> to the shown language (ja_JP → ja-JP; screen readers, browser translation and font selection read lang)
    useEffect(() => {
        if (shown) { document.documentElement.lang = LocaleTag(shown.key) }
    }, [shown])

    const setLocale = (next: string) => {
        if (IsLocaleKey(next)) {
            // Switch even where it cannot be saved (e.g. Safari private browsing)
            try { localStorage.setItem(STORAGE_KEY, next) } catch { /* next time, start from the browser language */ }
            setKey(next)
        }
    }

    if (!shown) { return <BootSkeleton /> }
    return (
        <SetLocaleContext value={setLocale}>
            <LocaleKeyContext value={shown.key}>
                <LocaleContext value={shown.texts}>
                    {children}
                </LocaleContext>
            </LocaleKeyContext>
        </SetLocaleContext>
    )
}
