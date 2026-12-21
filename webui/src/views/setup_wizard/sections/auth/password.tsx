import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Button, Checkbox, FormControlLabel, Radio, RadioGroup, TextField, Typography } from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { useState } from "react"
import type { SectionFormProps } from "../types"

// Form of password. The password rules are chosen with presets (default, strong, custom).
// When mail is not set, it says that reset and invitation can be sent by email and links to the mail section (not required).
// The keys are the same as UpdateAuthConfig and validatePasswordPolicy of the API.
// "Require a password change at first sign-in" (change_password_required) was removed: an admin's temporary password is always changed at first sign-in regardless of the settings

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
    },
    custom: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        paddingLeft: "2rem",
    },
    minLength: {
        width: 200,
        marginBottom: "0.5rem",
    },
} satisfies StyleSet

/** Keys of the password rules. The default writes none of them (the API default: at least 12 characters; DEFAULT_MIN_LENGTH in manager/password.ts) */
const RULE_KEYS = ["min_length", "upper_case_required", "number_required", "symbol_required"]
const STRONG_RULES = { min_length: 12, upper_case_required: true, number_required: true, symbol_required: true }
/** A minimum length shorter than this shows a caution */
const SHORT_MIN_LENGTH = 8

type Preset = "standard" | "strong" | "custom"

// false and unspecified mean "not required", and an unspecified min_length is compared as 12 (the default). Setup writes upper_case_required: false and the like
// explicitly in auth.yaml, so having the keys alone used to show "Custom"
const presetOf = (v: AnyObject): Preset => {
    const rules = { min_length: 12, ..._.pickBy(_.pick(v, RULE_KEYS), x => x !== false && !_.isNil(x)) }
    if (_.isEqual(rules, { min_length: 12 })) { return "standard" }
    return _.isEqual(rules, STRONG_RULES) ? "strong" : "custom"
}

const PasswordForm = ({ value, values, onChange, onReplace, onOpenSection }: SectionFormProps) => {

    const { customize: { auth: { password: L } } } = useSetupLocale()
    // Once Custom is chosen, the custom fields stay shown even if the values become the same as the default or strong
    const [preset, setPreset] = useState<Preset>(() => presetOf(value))

    const onChangePreset = (next: Preset) => {
        setPreset(next)
        if (next === "custom") { return }
        onReplace({ ..._.omit(value, RULE_KEYS), ...(next === "strong" ? STRONG_RULES : {}) })
    }

    /** Emptying or false removes the key (nothing is shown in the difference when equal to the default) */
    const setRule = (key: string, v: unknown) => {
        if (v === undefined || v === false) {
            onReplace(_.omit(value, [key]))
            return
        }
        onChange({ [key]: v })
    }

    const minLength = _.toNumber(value.min_length)

    const mailMissing = _.isEmpty(values.mail)

    return (
        <Box style={styles.root}>
            <Alert
                severity={mailMissing ? "info" : "success"}
                action={onOpenSection && <Button color="inherit" size="small" onClick={() => onOpenSection("mail")}>{mailMissing ? L.mail.open : L.mail.change}</Button>}
            >
                {mailMissing ? L.mail.missing : L.mail.configured}
            </Alert>
            <Box>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.preset.title}</Typography>
                <RadioGroup value={preset} onChange={(_e, v) => onChangePreset(v as Preset)}>
                    <FormControlLabel value="standard" control={<Radio size="small" />} label={L.preset.standard} />
                    <FormControlLabel value="strong" control={<Radio size="small" />} label={L.preset.strong} />
                    <FormControlLabel value="custom" control={<Radio size="small" />} label={L.preset.custom} />
                </RadioGroup>
                {preset === "custom" && (
                    <Box style={styles.custom}>
                        <TextField
                            size="small"
                            type="number"
                            label={L.min_length}
                            value={value.min_length ?? ""}
                            onChange={e => setRule("min_length", e.target.value === "" ? undefined : Math.max(1, _.toNumber(e.target.value) ?? 1))}
                            placeholder="12"
                            helperText={!_.isNil(minLength) && minLength < SHORT_MIN_LENGTH ? L.min_length_short : L.min_length_hint}
                            error={!_.isNil(minLength) && minLength < SHORT_MIN_LENGTH}
                            slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: 1 } }}
                            style={styles.minLength}
                        />
                        {(["upper_case_required", "number_required", "symbol_required"] as const).map(k => (
                            <FormControlLabel
                                key={k}
                                control={<Checkbox size="small" checked={value[k] === true} onChange={(_e, v) => setRule(k, v)} />}
                                label={L[k]}
                            />
                        ))}
                    </Box>
                )}
            </Box>
        </Box>
    )
}

export default PasswordForm
