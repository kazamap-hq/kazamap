import { useSetupLocale } from "@_src/locales/helper"
import { KazamapLogo } from "@_components/logo"
import UseApiManager from "@_manager/api"
import { ClearCreateUserSetup, ReadCreateUserSetup } from "@_manager/first_admin"
import {
    Alert,
    Box,
    Button,
    Card,
    CardContent,
    Checkbox,
    CircularProgress,
    FormControl,
    FormControlLabel,
    FormGroup,
    IconButton,
    InputLabel,
    MenuItem,
    Select,
    InputAdornment,
    Stack,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import * as Icon from "@_resources/icons"
import { useCallback, useEffect, useMemo, useState } from "react"
import type { Step } from "."

interface RoleOption {
    id: string
    label: string
}

/** GET /setup/pg_roles (candidate roles for the first admin in strict mode) */
interface PgRolesCandidates {
    sql_mode: "simple" | "strict"
    roles: string[]
    default_role: string | null
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Last step of the first setup: registers the first user (admin) for type: password.
 *
 * The roles that can be granted come from `GET setup/roles` (only admin for now, for bootstrapping).
 * In strict mode it also shows the usable roles and the default role (`GET setup/pg_roles`; all are selected initially, and the default is the one the API chose).
 * On success it reloads the page so SetupGateway decides again, handing over to the password sign-in path (same flow as the LOGIN branch of progress).
 */
const SetupCreateUser: React.FC<{ onNext: (step: Step) => void }> = () => {

    const { createUser: L } = useSetupLocale()
    const { GetRows, GetFirst, Post } = UseApiManager()

    const [roles, setRoles] = useState<RoleOption[]>([])
    const [email, setEmail] = useState("")
    const [password, setPassword] = useState("")
    const [confirm, setConfirm] = useState("")
    const [role, setRole] = useState("")
    const [showPassword, setShowPassword] = useState(false)
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<string>()
    const [done, setDone] = useState(false)
    // Roles in strict mode (undefined in simple mode: the field is not shown and nothing is sent)
    const [pgCandidates, setPgCandidates] = useState<string[]>()
    const [pgRoles, setPgRoles] = useState<string[]>([])
    const [pgRole, setPgRole] = useState("")

    useEffect(() => {
        GetRows<RoleOption>("setup/roles")
            .then(rows => {
                setRoles(rows ?? [])
                // Only admin for now, so the first one is selected initially
                if (rows?.length) { setRole(rows[0].id) }
            })
            .catch(() => setRoles([]))
    }, [GetRows])

    useEffect(() => {
        GetFirst<PgRolesCandidates>("setup/pg_roles")
            .then(r => {
                if (r?.sql_mode !== "strict") { return }
                setPgCandidates(r.roles)
                setPgRoles(r.roles)
                setPgRole(r.default_role ?? "")
            })
            // Registration works as in simple mode even if the roles cannot be read (in strict mode the API grants all roles)
            .catch(() => undefined)
    }, [GetFirst])

    const togglePgRole = (name: string, on: boolean) => {
        const next = pgCandidates?.filter(n => n === name ? on : pgRoles.includes(n)) ?? []
        setPgRoles(next)
        if (!next.includes(pgRole)) { setPgRole("") }
    }

    const emailValid = useMemo(() => EMAIL_RE.test(email.trim()), [email])
    const passwordMismatch = confirm.length > 0 && password !== confirm
    const canSubmit = emailValid && password.length > 0 && !passwordMismatch && !!role && !submitting && !done

    const onSubmit = useCallback(async () => {
        if (!canSubmit) { return }
        setSubmitting(true)
        setError(undefined)
        try {
            // Receive with responseRaw and judge the result flag and reason ourselves
            // (the API returns 200 + {result:false, reason} even on failure)
            const res = await Post<{ result?: boolean; reason?: string }, true>(
                "setup/user",
                // setup is the marker for the registration accepted by POST /setup done (without it the API answers setup_mismatch)
                { email: email.trim(), password, role, setup: ReadCreateUserSetup(), ...(pgCandidates ? { pg_roles: pgRoles, pg_role: pgRole || null } : {}) },
                { responseRaw: true },
            )
            if (!res.data?.result) {
                const reason = res.data?.reason
                // A marker that can no longer be used (a first user already exists by another path, or the marker differs) is removed, so the sign-in screen stops offering "Create an administrator"
                if (reason === "already_initialized" || reason === "setup_mismatch") { ClearCreateUserSetup() }
                setError((reason && L.errors[reason as keyof typeof L.errors]) || L.errors.system_error)
                return
            }
            ClearCreateUserSetup()
            setDone(true)
            // Show the success state briefly, then reload so the gateway decides again
            setTimeout(() => window.location.reload(), 1500)
        } catch (e) {
            console.error("SETUP_CREATE_USER", e)
            setError(L.errors.system_error)
        } finally {
            setSubmitting(false)
        }
    }, [canSubmit, Post, email, password, role, pgCandidates, pgRoles, pgRole, L])

    return (
        <Stack spacing={3} sx={{ width: "100%", maxWidth: 480 }}>

            {/* Header */}
            <Box sx={{ textAlign: "center", pb: 1 }}>
                <KazamapLogo height={48} />
                <Typography variant="h6" color="text.secondary" sx={{ mt: 0.5 }}>
                    {L.catch}
                </Typography>
            </Box>

            {done && <Alert severity="success">{L.done_message}</Alert>}
            {error && <Alert severity="error">{error}</Alert>}

            <Card>
                <CardContent>
                    <Stack spacing={2.5}>
                        <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>
                            {L.description}
                        </Typography>

                        <TextField
                            label={L.fields.email}
                            type="email"
                            value={email}
                            onChange={e => setEmail(e.target.value)}
                            error={email.length > 0 && !emailValid}
                            helperText={email.length > 0 && !emailValid ? L.errors.invalid_email : " "}
                            fullWidth
                            autoComplete="username"
                            disabled={done}
                        />

                        <TextField
                            label={L.fields.password}
                            type={showPassword ? "text" : "password"}
                            value={password}
                            onChange={e => setPassword(e.target.value)}
                            helperText={L.fields.password_help}
                            fullWidth
                            autoComplete="new-password"
                            disabled={done}
                            slotProps={{
                                input: {
                                    endAdornment: (
                                        <InputAdornment position="end">
                                            <Tooltip title={showPassword ? L.fields.hide : L.fields.show}>
                                                <IconButton
                                                    edge="end"
                                                    onClick={() => setShowPassword(v => !v)}
                                                    aria-label={showPassword ? L.fields.hide : L.fields.show}
                                                >
                                                    {showPassword ? <Icon.Hidden /> : <Icon.Show />}
                                                </IconButton>
                                            </Tooltip>
                                        </InputAdornment>
                                    ),
                                },
                            }}
                        />

                        <TextField
                            label={L.fields.confirm}
                            type={showPassword ? "text" : "password"}
                            value={confirm}
                            onChange={e => setConfirm(e.target.value)}
                            error={passwordMismatch}
                            helperText={passwordMismatch ? L.errors.PASSWORD_MISMATCH : " "}
                            fullWidth
                            autoComplete="new-password"
                            disabled={done}
                        />

                        <TextField
                            label={L.fields.role}
                            select
                            value={role}
                            onChange={e => setRole(e.target.value)}
                            helperText={L.fields.role_help}
                            fullWidth
                            disabled={done || roles.length <= 1}
                            slotProps={{ select: { native: true } }}
                        >
                            {roles.map(r => (
                                <option key={r.id} value={r.id}>{r.label}</option>
                            ))}
                        </TextField>

                        {pgCandidates && (
                            <Stack spacing={1}>
                                <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.fields.pg_roles}</Typography>
                                <Typography variant="caption" color="text.secondary">{L.fields.pg_roles_help}</Typography>
                                <FormGroup row>
                                    {pgCandidates.map(n => (
                                        <FormControlLabel
                                            key={n}
                                            control={<Checkbox size="small" checked={pgRoles.includes(n)} onChange={(_e, on) => togglePgRole(n, on)} disabled={done} />}
                                            label={<Typography variant="body2">{n}</Typography>}
                                        />
                                    ))}
                                </FormGroup>
                                <FormControl size="small" disabled={done || !pgRoles.length}>
                                    <InputLabel>{L.fields.pg_role}</InputLabel>
                                    <Select label={L.fields.pg_role} value={pgRole} onChange={e => setPgRole(e.target.value)}>
                                        <MenuItem value="">{L.fields.pg_role_none}</MenuItem>
                                        {pgRoles.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                                    </Select>
                                </FormControl>
                                {!pgRoles.length && <Alert severity="warning">{L.fields.pg_roles_empty}</Alert>}
                            </Stack>
                        )}

                        <Button
                            variant="contained"
                            size="large"
                            fullWidth
                            startIcon={submitting ? <CircularProgress size={18} color="inherit" /> : <Icon.AddUser />}
                            onClick={onSubmit}
                            disabled={!canSubmit}
                        >
                            {L.buttons.submit}
                        </Button>
                    </Stack>
                </CardContent>
            </Card>
        </Stack>
    )
}

export default SetupCreateUser
