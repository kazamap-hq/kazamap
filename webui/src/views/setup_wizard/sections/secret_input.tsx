import { PasswordInput } from "@_components/forms"
import { useSetupLocale } from "@_src/locales/helper"
import { Box, Button, InputAdornment, TextField } from "@mui/material"
import { IsSecretMark, type SecretMark } from "kazamap-shared/setup/secrets"
import type { ComponentProps } from "react"

// Secret field. On the settings screen GET /setup/current returns secrets as a marker ({ $secret: path }),
// so while it is a marker the field shows "Set (unchanged)" and becomes an input only when "Change" is pressed (saving the marker as it is keeps the current value in the API).
// After switching to an input, if the original was a marker, "Keep unchanged" returns it to the marker. In setup no marker arrives, so it is the same as PasswordInput

type Props = Omit<ComponentProps<typeof PasswordInput>, "value" | "onChange"> & {
    value: unknown
    /** The saved value (base of the form; a marker on the settings screen) */
    original: unknown
    /** The typed string, or the original marker (back to unchanged) */
    onChange: (value: string | SecretMark) => void
    /** The api would refuse the marker with the values now in the form (destination changed, TLS turned off), so the secret must be entered again */
    reenter?: boolean
}

/** Password-like field that shows a stored secret as "Set" and lets the user change it only on request */
export const SecretInput = ({ value, original, onChange, reenter, ...props }: Props) => {
    const { secret_input: L } = useSetupLocale()

    if (IsSecretMark(value)) {
        return (
            <TextField
                size={props.size}
                fullWidth={props.fullWidth}
                label={props.label}
                value={L.kept}
                error={reenter}
                helperText={reenter ? L.reenter : L.kept_hint}
                slotProps={{
                    input: {
                        readOnly: true,
                        endAdornment: (
                            <InputAdornment position="end">
                                <Button size="small" onClick={() => onChange("")}>{L.change}</Button>
                            </InputAdornment>
                        ),
                    },
                }}
            />
        )
    }

    return (
        <Box>
            <PasswordInput {...props} value={typeof value === "string" ? value : ""} onChange={e => onChange(e.target.value)} />
            {IsSecretMark(original) && (
                <Button size="small" sx={{ mt: 0.5 }} onClick={() => onChange(original)}>{L.keep}</Button>
            )}
        </Box>
    )
}
