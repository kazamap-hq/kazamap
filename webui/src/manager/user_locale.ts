import UseApiManager from "@_manager/api"
import { HasSavedLocale } from "@_src/locales"
import { useSetLocale } from "@_src/locales/helper"
import { IsLocaleKey } from "@_src/locales/keys"
import { USER_LOCALE_RE, type AuthLocale, type SetAuthLocaleRequest } from "kazamap-shared/types/auth"
import { useCallback, useEffect, useRef } from "react"

/**
 * Saves the language chosen in the language selector to the api as the user's language (users.default_locale; PUT /auth/locale).
 * It is used for the copy suffix of duplicates created without a name, for password reset emails and invitation emails, and also becomes the language of a browser opened for the first time (useUserLocaleOnFirstVisit).
 * Used only on the main screen after sign-in (there is no user before sign-in). If saving fails, the screen language has already switched, so only a log is written and the user is not told.
 */
export const useSaveUserLocale = () => {
    const { Put } = UseApiManager()
    return useCallback((key: string) => {
        if (!USER_LOCALE_RE.test(key)) { return }
        void Put("auth/locale", { locale: key } satisfies SetAuthLocaleRequest, { responseRaw: true, validateStatus: () => true })
            .then(res => { if (res && (res.status < 200 || res.status >= 300)) { console.warn("[UserLocale]", res.status) } })
            .catch(e => console.warn("[UserLocale]", e))
    }, [Put])
}

/** Marker that the language chosen on the sign-in screen has not been sent as the user's language yet (sessionStorage; it survives an OIDC redirect in the same tab). */
const UNSENT_KEY = "locale_unsent"

/**
 * Marks the language chosen in the sign-in screen's language selector to be sent once as the user's language after sign-in (it cannot be sent now because there is no user yet).
 * The marker is set only when a language is chosen, so a browser that never touched the sign-in screen does not overwrite the language the user chose on another device.
 */
export const MarkLocaleUnsent = (key: string): void => {
    try { sessionStorage.setItem(UNSENT_KEY, key) } catch { /* In an environment that cannot store it, it is not sent (the screen language has already switched) */ }
}

const takeUnsentLocale = (): string | null => {
    try {
        const key = sessionStorage.getItem(UNSENT_KEY)
        sessionStorage.removeItem(UNSENT_KEY)
        return key
    } catch { return null }
}

/**
 * If a language was chosen on the sign-in screen, sends it as the user's language (MarkLocaleUnsent).
 * If no language was ever chosen in this browser, uses the user's language (GET /auth/locale) as the screen language after sign-in (carrying over a language chosen on another device).
 * A browser that has a chosen language keeps it (the choice made in that browser wins). Does nothing for a language not in the build or when it cannot be read. Runs once on the main screen.
 */
export const useUserLocaleOnFirstVisit = () => {
    const { GetFirst } = UseApiManager()
    const setLocale = useSetLocale()
    const saveUserLocale = useSaveUserLocale()
    const done = useRef(false)
    useEffect(() => {
        if (done.current) { return }
        const unsent = takeUnsentLocale()
        if (unsent !== null) {
            done.current = true
            if (IsLocaleKey(unsent)) { saveUserLocale(unsent) }
            return
        }
        if (HasSavedLocale()) { return }
        done.current = true
        void GetFirst<AuthLocale>("auth/locale")
            .then(res => {
                const locale = res?.locale
                // The chosen language is saved (setLocale), so from next time it is used as this browser's language
                if (locale && IsLocaleKey(locale) && !HasSavedLocale()) { setLocale(locale) }
            })
            .catch(e => console.warn("[UserLocale]", e))
    }, [GetFirst, setLocale, saveUserLocale])
}
