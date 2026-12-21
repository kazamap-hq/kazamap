import UseApiManager from "@_manager/api"
import { useLoginLocale, useUsersLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import {
    Alert, Autocomplete, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, FormControlLabel, FormLabel,
    MenuItem, Radio, RadioGroup, Stack, TextField, Typography,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { INVITABLE_ROLES, type CreateUserRequest, type CreateUserResult, type GetPgRolesResult, type InitialPasswordMode, type InvitableRole } from "kazamap-shared/types/users"
import { PasswordPolicyErrors, type PasswordPolicy } from "kazamap-shared/auth/password_policy"
import { useState } from "react"
import { FormatDateTime, useUsersApi } from "./api"
import { Paren } from "@_locales/punct"

/** Issued link (when handed over by copying). Never shown again once closed */
export interface IssuedLink {
    purpose: "invite" | "reset"
    url: string
    expires_at: string
}

/** Issued temporary password (when handed over by copying, or the mail failed). Never shown again once closed */
export interface IssuedTempPassword {
    password: string
    mail_failed: boolean
}

/** What is passed to the list screen on creation (show the link or temporary password, or a notice) */
export interface CreatedUser {
    email: string
    link?: IssuedLink
    temp?: IssuedTempPassword
    /** Notice text (default "Sent") */
    message?: string
    severity?: "success" | "error"
}

/**
 * Adds a user (POST /users). The initial password is either an invitation link (the user sets it) or a temporary password (generated or
 * typed). With mail available, "Send by mail" is the default; otherwise only copying the link.
 * On success calls onCreated (with the issued link when copying). If created but not sent (invite_send_failed), only onChanged is called
 * and the dialog stays open with the error.
 * SECURITY (credentials): issued links and temporary passwords are shown once and never stored. When changing: keep it that way.
 */
export const InviteDialog = ({ open, mail, policy, onClose, onCreated, onChanged }: {
    open: boolean
    mail: boolean
    /** Password policy from auth.yaml (checks a typed temporary password) */
    policy: PasswordPolicy | null
    onClose: () => void
    onCreated: (result: CreatedUser) => void
    onChanged: () => void
}) => {
    const L = useUsersLocale()
    const PS = useLoginLocale().password_set
    const F = L.form
    const { GetFirst } = UseApiManager()
    const call = useUsersApi()
    const pgRoles = useQuery({
        queryKey: ["users", "pg_roles"],
        queryFn: () => GetFirst<GetPgRolesResult>("users/pg_roles").then(r => r ?? null),
        enabled: open,
        staleTime: 60_000,
    })

    const [email, setEmail] = useState("")
    const [displayName, setDisplayName] = useState("")
    const [role, setRole] = useState<InvitableRole>("user")
    // Allowed roles and default role (changed later with "Change allowed roles" in user management)
    const [pgRoleSet, setPgRoleSet] = useState<string[]>([])
    const [pgRole, setPgRole] = useState<string | null>(null)
    // Whether the admin chose a default role (if not, the first in the set is the default; a chosen "None" is kept)
    const [pgRoleChosen, setPgRoleChosen] = useState(false)
    const [send, setSend] = useState(true)
    const [initial, setInitial] = useState<InitialPasswordMode>("link")
    const [manual, setManual] = useState(false)
    const [password, setPassword] = useState("")
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string>()

    const reset = () => {
        setEmail("")
        setDisplayName("")
        setRole("user")
        setPgRoleSet([])
        setPgRole(null)
        setPgRoleChosen(false)
        setSend(true)
        setInitial("link")
        setManual(false)
        setPassword("")
        setError(undefined)
    }
    const close = () => {
        if (submitting) { return }
        reset()
        onClose()
    }

    // Without mail, "Send by mail" is not available (copy only)
    const sendByMail = send && mail
    // Policy rules a typed temporary password fails (listed on screen; the api checks the same rules)
    const temp = initial === "password"
    const passwordErrors = temp && manual && policy ? PasswordPolicyErrors(password, policy) : []
    const canSubmit = email.trim().length > 0 && !submitting && (!temp || !manual || (password.length > 0 && passwordErrors.length === 0))
    const onSubmit = async () => {
        if (!canSubmit) { return }
        setSubmitting(true)
        setError(undefined)
        const body: CreateUserRequest = {
            email: email.trim(), display_name: displayName.trim() || undefined, role, pg_role: pgRole, pg_roles: pgRoleSet, send: sendByMail,
            initial, password: temp && manual ? password : undefined,
        }
        const res = await call<CreateUserResult>("post", "users", body)
        setSubmitting(false)
        if (!res.ok) {
            const errors = { ...PS.errors, ...L.errors }
            setError(errors[res.reason as keyof typeof errors] ?? L.errors.system_error)
            // The user was created (reload the list so the link can be reissued)
            if (res.reason === "invite_send_failed") { onChanged() }
            return
        }
        const created = res.data
        reset()
        if (created.initial === "password") {
            // A generated password is returned only when not sent or sending failed. A typed one is never returned (the admin knows it)
            if (created.password) {
                onCreated({ email: body.email, temp: { password: created.password, mail_failed: !!created.mail_failed } })
            } else if (created.sent) {
                onCreated({ email: body.email })
            } else {
                onCreated({ email: body.email, message: created.mail_failed ? L.created_chosen_mail_failed : L.created_chosen, severity: created.mail_failed ? "error" : "success" })
            }
            return
        }
        onCreated({ email: body.email, link: created.sent ? undefined : { purpose: "invite", url: created.url, expires_at: created.expires_at } })
    }

    const strict = pgRoles.data?.sql_mode === "strict"
    const options = pgRoles.data?.roles ?? []
    // The default role is in the set: the first one unless the admin chose one; removing the chosen role makes it "None" (same as pg_roles_dialog)
    const changePgRoleSet = (next: string[]) => {
        setPgRoleSet(next)
        if (!pgRoleChosen) {
            setPgRole(next[0] ?? null)
        } else if (pgRole && !next.includes(pgRole)) {
            setPgRole(null)
        }
    }

    return (
        <Dialog open={open} onClose={close} maxWidth="sm" fullWidth>
            <DialogTitle>{F.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={2.5} sx={{ pt: 1 }}>
                    {error && <Alert severity="error">{error}</Alert>}
                    <TextField label={F.email} type="email" value={email} onChange={e => setEmail(e.target.value)} required autoFocus fullWidth disabled={submitting} />
                    <TextField label={F.display_name} value={displayName} onChange={e => setDisplayName(e.target.value)} fullWidth disabled={submitting} />
                    <TextField select label={F.role} value={role} onChange={e => setRole(e.target.value as InvitableRole)} fullWidth disabled={submitting}>
                        {INVITABLE_ROLES.map(r => <MenuItem key={r} value={r}>{L.roles[r]}</MenuItem>)}
                    </TextField>
                    <Autocomplete
                        multiple
                        options={options.map(o => o.name)}
                        value={pgRoleSet}
                        onChange={(_e, v) => changePgRoleSet(v)}
                        loading={pgRoles.isLoading}
                        disabled={submitting}
                        // In strict mode roles without a connection cannot be assigned (the api rejects with pg_role_not_usable; same as pg_roles_dialog)
                        getOptionDisabled={name => strict && !options.find(o => o.name === name)?.connection}
                        getOptionLabel={name => strict && !options.find(o => o.name === name)?.connection ? `${name}${Paren(F.pg_role_no_connection)}` : name}
                        renderInput={params => (
                            <TextField {...params} label={strict ? F.pg_roles_strict : F.pg_roles} helperText={strict ? F.pg_role_hint_strict : F.pg_role_hint} slotProps={{ ...params.slotProps, formHelperText: { sx: { whiteSpace: "pre-line" } } }} />
                        )}
                    />
                    {pgRoleSet.length > 0 && (
                        <TextField
                            select
                            label={F.pg_role_default}
                            value={pgRole ?? ""}
                            onChange={e => { setPgRole(e.target.value || null); setPgRoleChosen(true) }}
                            // Show the item name even for "None" (empty value)
                            slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                            fullWidth
                            disabled={submitting}
                        >
                            <MenuItem value="">{F.pg_role_default_none}</MenuItem>
                            {pgRoleSet.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                        </TextField>
                    )}
                    <FormControl disabled={submitting}>
                        <FormLabel>{F.initial}</FormLabel>
                        <RadioGroup value={initial} onChange={e => setInitial(e.target.value as InitialPasswordMode)}>
                            <FormControlLabel value="link" control={<Radio />} label={F.initial_link} />
                            <FormControlLabel value="password" control={<Radio />} label={F.initial_password} />
                        </RadioGroup>
                        {temp && (
                            <Stack spacing={1} sx={{ pl: 4 }}>
                                <RadioGroup row value={manual ? "manual" : "auto"} onChange={e => setManual(e.target.value === "manual")}>
                                    <FormControlLabel value="auto" control={<Radio size="small" />} label={F.password_auto} />
                                    <FormControlLabel value="manual" control={<Radio size="small" />} label={F.password_manual} />
                                </RadioGroup>
                                {manual && (
                                    <TextField
                                        label={F.password}
                                        value={password}
                                        onChange={e => setPassword(e.target.value)}
                                        fullWidth
                                        size="small"
                                        autoComplete="off"
                                        disabled={submitting}
                                        error={password.length > 0 && passwordErrors.length > 0}
                                        helperText={policy
                                            ? passwordErrors.filter(e => e !== "password_required").map(e => PS.errors[e]).join(" ") || PS.policy.password_too_short.replace("{min}", String(policy.min_length))
                                            : " "}
                                    />
                                )}
                            </Stack>
                        )}
                    </FormControl>
                    <FormControl disabled={submitting}>
                        <FormLabel>{temp ? F.how_password : F.how}</FormLabel>
                        <RadioGroup value={sendByMail ? "send" : "copy"} onChange={e => setSend(e.target.value === "send")}>
                            <FormControlLabel value="send" control={<Radio />} label={F.how_send} disabled={!mail} />
                            <FormControlLabel value="copy" control={<Radio />} label={temp ? F.how_copy_password : F.how_copy} />
                        </RadioGroup>
                        {!mail && <Typography variant="caption" color="text.secondary">{L.no_mail}</Typography>}
                    </FormControl>
                    {temp ? (
                        <Stack spacing={0.5}>
                            {sendByMail && !manual && <Typography variant="body2" color="text.secondary">{F.temp_mail_auto}</Typography>}
                            <Typography variant="body2" color="text.secondary">{F.temp_change}</Typography>
                        </Stack>
                    ) : <Typography variant="body2" color="text.secondary">{F.expires}</Typography>}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={close} disabled={submitting}>{F.cancel}</Button>
                <Button variant="contained" onClick={() => void onSubmit()} disabled={!canSubmit}
                    startIcon={submitting ? <CircularProgress size={16} color="inherit" /> : undefined}>
                    {temp ? F.submit_password : F.submit}
                </Button>
            </DialogActions>
        </Dialog>
    )
}

/** Shows the issued temporary password for copying (never shown again once closed) */
export const TempPasswordDialog = ({ temp, onClose }: { temp: IssuedTempPassword | null, onClose: () => void }) => {
    const L = useUsersLocale()
    const [copied, setCopied] = useState(false)
    const close = () => {
        setCopied(false)
        onClose()
    }
    const copy = async () => {
        if (!temp) { return }
        try {
            await navigator.clipboard.writeText(temp.password)
            setCopied(true)
        } catch (e) {
            console.warn("[Users]", "copy failed", e)
        }
    }
    return (
        <Dialog open={!!temp} onClose={close} maxWidth="sm" fullWidth>
            <DialogTitle>{L.temp.title}</DialogTitle>
            <DialogContent>
                <Stack spacing={2} sx={{ pt: 1 }}>
                    {temp?.mail_failed && <Alert severity="warning">{L.temp.mail_failed}</Alert>}
                    <Typography variant="body2">{L.temp.description}</Typography>
                    <TextField value={temp?.password ?? ""} fullWidth slotProps={{ input: { readOnly: true, sx: { fontFamily: "monospace" } } }} onFocus={e => e.target.select()} />
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button startIcon={<Icon.Copy />} onClick={() => void copy()}>{copied ? L.link.copied : L.link.copy}</Button>
                <Button variant="contained" onClick={close}>{L.link.close}</Button>
            </DialogActions>
        </Dialog>
    )
}

/** Shows the issued link for copying (never shown again once closed) */
export const LinkDialog = ({ link, onClose }: { link: IssuedLink | null, onClose: () => void }) => {
    const L = useUsersLocale()
    const [copied, setCopied] = useState(false)
    const close = () => {
        setCopied(false)
        onClose()
    }
    const copy = async () => {
        if (!link) { return }
        try {
            await navigator.clipboard.writeText(link.url)
            setCopied(true)
        } catch (e) {
            console.warn("[Users]", "copy failed", e)
        }
    }
    return (
        <Dialog open={!!link} onClose={close} maxWidth="sm" fullWidth>
            <DialogTitle>{link?.purpose === "reset" ? L.link.title_reset : L.link.title_invite}</DialogTitle>
            <DialogContent>
                <Stack spacing={2} sx={{ pt: 1 }}>
                    <Typography variant="body2">{link ? L.link.description.replace("{date}", FormatDateTime(link.expires_at)) : ""}</Typography>
                    <TextField value={link?.url ?? ""} fullWidth slotProps={{ input: { readOnly: true } }} onFocus={e => e.target.select()} />
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button startIcon={<Icon.Copy />} onClick={() => void copy()}>{copied ? L.link.copied : L.link.copy}</Button>
                <Button variant="contained" onClick={close}>{L.link.close}</Button>
            </DialogActions>
        </Dialog>
    )
}
