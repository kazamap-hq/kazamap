// How to read require_mfa in auth.yaml. Shared by the API check and the note on the web UI form.

/**
 * Whether require_mfa asks for two-factor authentication. The value is a boolean or a string (may hold ${ENV}).
 * Only empty, false, "false" and "0" read as "not required". Any other string reads as "required",
 * so a misread falls on the safe side.
 */
export const RequireMfaEnabled = (value: unknown): boolean => {
    const v = typeof value === "string" ? value.trim().toLowerCase() : value
    return !([undefined, null, false, "", "false", "0"] as unknown[]).includes(v)
}
