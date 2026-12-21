import { useLoginLocale } from "@_src/locales/helper"
import { IconButton, InputAdornment, List, ListItem, ListItemIcon, ListItemText, Stack, TextField, Tooltip, Typography } from "@mui/material"
import * as Icon from "@_resources/icons"
import { useMemo, useState } from "react"
import { PasswordPolicyErrors, type PasswordPolicy, type PasswordPolicyError } from "kazamap-shared/auth/password_policy"

/** Rules listed on screen (password_required is not listed). */
const RULES = ["password_too_short", "password_needs_upper", "password_needs_number", "password_needs_symbol"] as const satisfies PasswordPolicyError[]

const ruleEnabled = (rule: typeof RULES[number], policy: PasswordPolicy) => ({
    password_too_short: true,
    password_needs_upper: policy.upper_case_required,
    password_needs_number: policy.number_required,
    password_needs_symbol: policy.symbol_required,
})[rule]

interface NewPasswordFieldsProps {
    /** Rules from auth.yaml (policy of POST /auth/password/token). Not listed when absent (the api checks it). */
    policy: PasswordPolicy | null
    password: string
    confirm: string
    onChangePassword: (value: string) => void
    onChangeConfirm: (value: string) => void
    onEnter?: () => void
    disabled?: boolean
    /** Focus the new password field (default true; the change screen passes false because it focuses the current password field). */
    autoFocus?: boolean
}

/**
 * New password and confirmation fields with a rule checklist (password reset and invitation screens).
 * The check is the same as in the api (shared/auth/password_policy.ts). Also used by the password change screen (views/login/password_change.tsx).
 */
const NewPasswordFields = ({ policy, password, confirm, onChangePassword, onChangeConfirm, onEnter, disabled, autoFocus = true }: NewPasswordFieldsProps) => {

    const L = useLoginLocale()
    const P = L.password_set
    const [show, setShow] = useState(false)

    const errors = useMemo(() => policy ? PasswordPolicyErrors(password, policy) : [], [policy, password])
    const mismatch = confirm.length > 0 && password !== confirm
    const onKeyDown = (e: React.KeyboardEvent) => { if (e.key === "Enter") { onEnter?.() } }

    return (
        <Stack spacing={2}>
            <TextField
                label={P.inputs.password}
                type={show ? "text" : "password"}
                value={password}
                onChange={e => onChangePassword(e.target.value)}
                onKeyDown={onKeyDown}
                fullWidth
                autoFocus={autoFocus}
                autoComplete="new-password"
                disabled={disabled}
                slotProps={{
                    input: {
                        endAdornment: (
                            <InputAdornment position="end">
                                <Tooltip title={show ? L.buttons.hide : L.buttons.show}>
                                    <IconButton edge="end" onClick={() => setShow(v => !v)} aria-label={show ? L.buttons.hide : L.buttons.show}>
                                        {show ? <Icon.Hidden /> : <Icon.Show />}
                                    </IconButton>
                                </Tooltip>
                            </InputAdornment>
                        ),
                    },
                }}
            />

            {policy && (
                <Stack>
                    <Typography variant="caption" color="text.secondary">{P.policy.title}</Typography>
                    <List dense disablePadding>
                        {RULES.filter(rule => ruleEnabled(rule, policy)).map(rule => {
                            const ok = password.length > 0 && !errors.includes(rule)
                            return (
                                <ListItem key={rule} disableGutters sx={{ py: 0 }}>
                                    <ListItemIcon sx={{ minWidth: 28 }}>
                                        {ok ? <Icon.Success fontSize="small" color="success" /> : <Icon.Pending fontSize="small" color="disabled" />}
                                    </ListItemIcon>
                                    <ListItemText
                                        primary={P.policy[rule].replace("{min}", String(policy.min_length))}
                                        slotProps={{ primary: { variant: "body2", color: ok ? "text.primary" : "text.secondary" } }}
                                    />
                                </ListItem>
                            )
                        })}
                    </List>
                </Stack>
            )}

            <TextField
                label={P.inputs.confirm}
                type={show ? "text" : "password"}
                value={confirm}
                onChange={e => onChangeConfirm(e.target.value)}
                onKeyDown={onKeyDown}
                error={mismatch}
                helperText={mismatch ? P.errors.PASSWORD_MISMATCH : " "}
                fullWidth
                autoComplete="new-password"
                disabled={disabled}
            />
        </Stack>
    )
}

export default NewPasswordFields
