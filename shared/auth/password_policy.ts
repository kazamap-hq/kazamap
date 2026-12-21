// Password policy (min_length etc. of type: password in auth.yaml). Kept in shared so the API (creating the first user, resetting
// passwords) and the web UI (showing the same check before sending on password screens) agree. Must not depend on Node APIs (the web UI reads it too).

import type { AuthOptions } from "../types"

/** Length used when min_length is not written */
export const DEFAULT_PASSWORD_MIN_LENGTH = 12

/** Policy shown on screens (only the policy keys of password in auth.yaml; omitted ones filled with defaults) */
export interface PasswordPolicy {
    min_length: number
    upper_case_required: boolean
    number_required: boolean
    symbol_required: boolean
}

/** Error codes ValidatePasswordPolicy can return (the web UI turns them into messages) */
export type PasswordPolicyError =
    | "password_required"
    | "password_too_short"
    | "password_needs_upper"
    | "password_needs_number"
    | "password_needs_symbol"

/** Extracts the policy from auth.yaml (null for types other than password) */
export const PasswordPolicyOf = (auth: AuthOptions): PasswordPolicy | null => auth.type !== "password" ? null : {
    min_length: auth.min_length ?? DEFAULT_PASSWORD_MIN_LENGTH,
    upper_case_required: auth.upper_case_required === true,
    number_required: auth.number_required === true,
    symbol_required: auth.symbol_required === true,
}

/** Returns every unmet rule (for listing on screens; empty means it passes) */
export const PasswordPolicyErrors = (password: string | undefined, policy: PasswordPolicy): PasswordPolicyError[] => {
    if (!password) { return ["password_required"] }
    const errors: PasswordPolicyError[] = []
    if (password.length < policy.min_length) { errors.push("password_too_short") }
    if (policy.upper_case_required && !/[A-Z]/.test(password)) { errors.push("password_needs_upper") }
    if (policy.number_required && !/[0-9]/.test(password)) { errors.push("password_needs_number") }
    if (policy.symbol_required && !/[^A-Za-z0-9]/.test(password)) { errors.push("password_needs_symbol") }
    return errors
}

/**
 * Validates a plain password against the password policy of auth.yaml (type: password); returns the code of the first unmet rule.
 * Always true for types other than password (not applicable).
 */
export const ValidatePasswordPolicy = (password: string | undefined, auth: AuthOptions): PasswordPolicyError | true => {
    const policy = PasswordPolicyOf(auth)
    if (!policy) { return true }
    return PasswordPolicyErrors(password, policy)[0] ?? true
}

/** Whether the new password fields can be sent (policy met and confirmation matches). Without a policy any non-empty value passes (the API checks) */
export const NewPasswordValid = (policy: PasswordPolicy | null, password: string, confirm: string): boolean =>
    password.length > 0 && password === confirm && (!policy || PasswordPolicyErrors(password, policy).length === 0)
