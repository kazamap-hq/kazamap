import type React from "react"
import { useCallback, useEffect, useRef } from "react"

/**
 * Form submit for the sign-in screens. Values are read from the <form> FormData, not from state, so values filled by
 * password managers or browser autofill without an onChange are sent too. The default submit (page reload) is prevented.
 */
export const ReadLoginForm = <K extends string>(e: React.FormEvent<HTMLFormElement>, names: readonly K[]): Record<K, string> => {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    return Object.fromEntries(names.map(n => {
        const v = data.get(n)
        return [n, typeof v === "string" ? v : ""]
    })) as Record<K, string>
}

/** Email address format (same as EMAIL_RE in the api's users.ts and password_reset.ts). Checked before sending, shown under the field */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Error text for the email field (empty or bad format), or undefined */
export const EmailFieldError = (value: string, messages: { email: string, email_format: string }) =>
    !value ? messages.email : EMAIL_RE.test(value) ? undefined : messages.email_format

/**
 * Focuses a field by name (the first empty field, or the password field cleared after an auth failure).
 * Fields are disabled while sending, so focus is applied on the render after busy resets
 * (callers also change alert or field state, so that render always comes).
 */
export const useLoginFieldFocus = (form: React.RefObject<HTMLFormElement | null>, busy: boolean) => {
    const pending = useRef<string>(undefined)
    useEffect(() => {
        if (!pending.current || busy) { return }
        const el = form.current?.elements.namedItem(pending.current)
        if (el instanceof HTMLElement) { el.focus() }
        pending.current = undefined
    })
    return useCallback((name: string) => { pending.current = name }, [])
}
