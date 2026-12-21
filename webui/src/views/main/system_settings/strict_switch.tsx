import UseApiManager from "@_manager/api"
import { PasswordInput } from "@_components/forms"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    Checkbox,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    Divider,
    FormControlLabel,
    FormGroup,
    MenuItem,
    Stack,
    TextField,
    Typography,
    useMediaQuery,
    useTheme,
} from "@mui/material"
import _ from "ansuko"
import { DEFAULT_CREATE_ROLES, IsCreatableRoleName, LoginRoleNameOf, type CreateRoleSpec } from "kazamap-shared/setup/create_roles"
import type { AnyObject } from "kazamap-shared/types"
import type { StrictSchemaAccess, StrictSwitchCheckResult, StrictSwitchDone, StrictSwitchInput } from "kazamap-shared/types/setup"
import { useEffect, useState } from "react"
import { SetOwnDbSwitch } from "@_views/db_switching"
import { runSetupStream } from "@_views/setup_wizard/stream"
import { BuiltinRoles, ExternalRoles } from "@_views/setup_wizard/sections/db_strict"
import { StrictSwitchConfirm, type StrictSwitchChoices } from "./strict_switch_confirm"
import { StrictSwitchDoneView, StrictSwitchKeepValues, type StrictSwitchOutcome } from "./strict_switch_done"
import { ListSeparator } from "@_locales/punct"

// Switch from simple mode to strict mode (one way). Opened from the (read-only) db section of system settings.
// On open, an empty POST /setup/strict_check reads the database kind (bundled not split / bundled split / existing) and blocking reasons.
// Input (roles, admin user password, your role) -> check -> confirm (privileges per schema, other users' roles, roles to re-save with;
// changes are checked again) -> POST /setup/strict_switch (SSE) -> done (generated passwords to save, items that could not be re-saved).
// Same shape as the connection change (db_switch.tsx).
// SECURITY (role switching): generated passwords are shown only on the done screen and never again, so the dialog does not close until
// they are saved. When changing: keep them out of storage and logs.

const styles = {
    status: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
    section: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    selfRow: {
        display: "flex",
        gap: "1rem",
        flexWrap: "wrap",
        alignItems: "center",
    },
    select: {
        minWidth: 200,
    },
} satisfies StyleSet

type Step = "loading" | "blocked" | "input" | "confirm" | "running" | "done"
type DbKind = NonNullable<StrictSwitchCheckResult["db_kind"]>

/** Reasons from the empty check that still allow going to input (the DB kind is known, only the roles are missing) */
const PROBE_INPUT_CODES = ["STRICT_SWITCH_ROLES_REQUIRED"]
/** Reasons fixable on the confirm screen (decided by per-schema privileges and the re-save roles). With an earlier passing result, it stays on confirm */
const CONFIRM_FIXABLE_CODES = ["STRICT_SWITCH_OWNER_NOT_WRITER"]
/** Codes of in-progress steps */
const RUNNING_CODES = [
    "STRICT_SWITCH_CHECKING", "DB_SWITCH_WAITING_JOBS", "STRICT_SWITCH_ENABLING_ENCRYPTION", "STRICT_SWITCH_APPLYING_SQL", "STRICT_SWITCH_CHECKING_LOGINS",
    "STRICT_SWITCH_TILE_SERVER_SWITCHING", "DB_SWITCH_REPLACING", "STRICT_SWITCH_SETTING_ROLES", "STRICT_SWITCH_RESAVING", "STRICT_SWITCH_CHANGING_ADMIN_PASSWORD",
    "CHECKED",
]
/** Done steps */
const DONE_CODES = ["DONE", "DB_SWITCH_JOBS_STOPPED", "CHECKED"]
/** Display order of steps (SSE status keys) */
const STATUS_KEYS = ["db", "jobs", "encryption", "tile_server", "users", "layers", "admin_password", "db_revert"] as const

/** Initial roles for an existing DB (same template as defaultRoles in setup db_strict.tsx; passwords are typed by the user) */
const defaultRoles = (): AnyObject => Object.fromEntries(DEFAULT_CREATE_ROLES.map(r => [r.pg_role, { user: LoginRoleNameOf(r.pg_role) }]))

interface Props {
    open: boolean
    /** Current db (from GET /setup/current; its app user name is used in the role check for an existing DB) */
    current: AnyObject
    onClose: () => void
}

export const StrictSwitchDialog = ({ open, current, onClose }: Props) => {
    const LSetup = useSetupLocale()
    const { settings: { strict_switch: L, db_switch: LSwitch }, progress: { status: statusLabels, interrupted } } = LSetup
    const { PostFirst } = UseApiManager()
    const theme = useTheme()
    const fullScreen = useMediaQuery(theme.breakpoints.down("sm"))

    const [step, setStep] = useState<Step>("loading")
    const [probe, setProbe] = useState<StrictSwitchCheckResult>()
    const [specs, setSpecs] = useState<CreateRoleSpec[]>(() => DEFAULT_CREATE_ROLES.map(r => ({ ...r })))
    const [roles, setRoles] = useState<AnyObject>(defaultRoles)
    const [suPassword, setSuPassword] = useState("")
    // Your roles: keeps the unchecked ones (roles added later default to checked)
    const [selfOff, setSelfOff] = useState<string[]>([])
    const [selfDefault, setSelfDefault] = useState("")
    const [choices, setChoices] = useState<StrictSwitchChoices>({ schemaAccess: {}, others: "", resave: "" })
    const [cancelRunning, setCancelRunning] = useState(false)
    const [checking, setChecking] = useState(false)
    const [requestError, setRequestError] = useState<string>()
    // Last check result and its body (changes are checked again). okResult is the last passing result (contents of the confirm screen)
    const [checked, setChecked] = useState<{ result: StrictSwitchCheckResult, key: string }>()
    const [okResult, setOkResult] = useState<StrictSwitchCheckResult>()
    const [statuses, setStatuses] = useState<Record<string, string>>({})
    const [outcome, setOutcome] = useState<StrictSwitchOutcome>()
    const [keepConfirmed, setKeepConfirmed] = useState(false)

    const kind: DbKind | undefined = probe?.db_kind
    const builtin = !!kind && kind !== "existing"
    const result = checked?.result

    // ---------------------------------------------------------------- Body from input
    const roleNames = builtin ? _.uniq(specs.map(s => s.pg_role).filter(IsCreatableRoleName)) : Object.keys(roles)
    const writable = (name: string) => !builtin || specs.find(s => s.pg_role === name)?.access === "write"
    const selfRoles = roleNames.filter(n => !selfOff.includes(n))
    const selfDefaultOf = selfRoles.includes(selfDefault) ? selfDefault : (selfRoles.find(writable) ?? selfRoles[0] ?? "")
    // Role to re-save with (in the bundled case it also owns the data made in simple mode, so the default is the writable role)
    const resaveOf = roleNames.includes(choices.resave) ? choices.resave : (writable(selfDefaultOf) ? selfDefaultOf : (roleNames.find(writable) ?? selfDefaultOf))
    const othersOf = roleNames.includes(choices.others) ? choices.others : ""
    const knownSchemas = (okResult?.data_schemas ?? []).map(s => s.name)
    const schemaAccessOf = _.pickBy(
        _.mapValues(_.pick(choices.schemaAccess, knownSchemas), v => _.pick(v, roleNames)),
        v => !_.isEmpty(v),
    ) as Record<string, Record<string, StrictSchemaAccess>>

    const specsValid = specs.every(s => IsCreatableRoleName(s.pg_role)) && roleNames.length === specs.length
    const inputReady = !!kind && roleNames.length > 0 && selfRoles.length > 0 && (builtin ? specsValid : true) && (kind !== "builtin_separated" || !!suPassword)

    const bodyOf = (): StrictSwitchInput => ({
        ...(builtin
            ? {
                create_roles: specs.map(s => ({ pg_role: s.pg_role, access: s.access })),
                ...(_.isEmpty(schemaAccessOf) ? {} : { schema_access: schemaAccessOf }),
                ...(kind === "builtin_separated" ? { su_password: suPassword } : {}),
            }
            : { roles }),
        self: { pg_roles: selfRoles, default_pg_role: selfDefaultOf },
        ...(othersOf ? { others_pg_role: othersOf } : {}),
        resave_role: resaveOf,
    })
    const keyOf = (b: StrictSwitchInput) => JSON.stringify(b)

    const label = (code: string) =>
        (L.codes as Record<string, string>)[code]
        ?? (LSwitch.codes as Record<string, string>)[code]
        ?? (statusLabels as Record<string, string>)[code]
        ?? code

    // ---------------------------------------------------------------- Read the DB kind on open (empty check, writes nothing)
    useEffect(() => {
        let stale = false
        PostFirst<StrictSwitchCheckResult>("setup/strict_check", {})
            .then(r => {
                if (stale) { return }
                if (!r) { throw new Error("empty response") }
                setProbe(r)
                setStep(r.db_kind && PROBE_INPUT_CODES.includes(String(r.status)) ? "input" : "blocked")
            })
            .catch(e => {
                if (stale) { return }
                setRequestError(String((e as Error)?.message ?? e))
                setStep("blocked")
            })
        return () => { stale = true }
    }, [PostFirst])

    const withChecking = async (f: () => Promise<void>) => {
        setChecking(true)
        setRequestError(undefined)
        try {
            await f()
        } catch (e) {
            setRequestError(String((e as Error)?.message ?? e))
        } finally {
            setChecking(false)
        }
    }

    /** Runs the check and returns whether to go to confirm (passed, or an earlier passing result exists and it is fixable there) */
    const runCheck = async (): Promise<boolean> => {
        const body = bodyOf()
        const r = await PostFirst<StrictSwitchCheckResult>("setup/strict_check", body)
        if (!r) { throw new Error("empty response") }
        setChecked({ result: r, key: keyOf(body) })
        if (r.status === true) {
            setOkResult(r)
            return true
        }
        return !!okResult && CONFIRM_FIXABLE_CODES.includes(String(r.status))
    }

    const onCheck = () => withChecking(async () => {
        if (await runCheck()) { setStep("confirm") }
    })
    /** Checks again on the confirm screen (choice changed, or back after a failed switch). Blocking reasons go back to input */
    const onRecheck = () => withChecking(async () => {
        setStep(await runCheck() ? "confirm" : "input")
    })

    const onSwitch = async () => {
        setStep("running")
        setStatuses({})
        setOutcome(undefined)
        setKeepConfirmed(false)
        const body = { ...bodyOf(), ...(cancelRunning ? { cancel_running: true } : {}) }
        let got: StrictSwitchOutcome | undefined
        // Other requests of this tab getting 503 during the switch must not show the switching screen (views/db_switching.tsx)
        SetOwnDbSwitch(true)
        try {
            await runSetupStream(body as unknown as AnyObject, new AbortController().signal, {
                onStatus: st => setStatuses({ ...st }),
                onDone: d => { got = { ok: true, done: d as unknown as StrictSwitchDone } },
                onError: (m, d) => {
                    got = m ? { ok: false, request: m } : {
                        ok: false,
                        running: d?.running as { jobs: string[], db_sessions: number } | undefined,
                        db_changed: d?.db_changed === true,
                        left_roles: _.isArray(d?.left_roles) ? (d.left_roles as string[]) : undefined,
                        revert_failed: d?.revert_failed === true,
                    }
                },
            }, "POST", "/api/setup/strict_switch")
        } catch (e) {
            got = got ?? { ok: false, request: String((e as Error)?.message ?? e) }
        } finally {
            SetOwnDbSwitch(false)
        }
        setOutcome(got ?? { ok: false, lost: true })
        setStep("done")
    }

    const succeeded = step === "done" && !!outcome?.ok
    const keepValues = succeeded && outcome?.ok ? StrictSwitchKeepValues(outcome.done, L.done) : []
    const mustKeep = keepValues.length > 0 && !keepConfirmed
    // Closing or reloading the tab during the switch or before saving the passwords asks the browser to confirm (they can never be
    // seen again once closed; same as setup progress.tsx)
    const holdPage = step === "running" || mustKeep
    useEffect(() => {
        if (!holdPage) { return }
        const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault() }
        window.addEventListener("beforeunload", onBeforeUnload)
        return () => window.removeEventListener("beforeunload", onBeforeUnload)
    }, [holdPage])
    /** After the switch, the screen's values (mode, roles) are stale, so reload */
    const finish = () => window.location.reload()
    const onDialogClose = () => {
        if (step === "running" || checking) { return }
        if (succeeded) {
            // Generated passwords can never be seen again once closed, so no close until they are saved
            if (!mustKeep) { finish() }
            return
        }
        onClose()
    }

    const stale = !!checked && keyOf(bodyOf()) !== checked.key
    const canSwitch = result?.status === true && !stale

    const failedReason = (): string => {
        const codes = STATUS_KEYS.map(k => statuses[k] ? statuses[k] : null).filter(c => !!c && ![...DONE_CODES, ...RUNNING_CODES].includes(c))
        return codes.map(c => label(c!)).join(ListSeparator()) || label("system_error")
    }

    const statusRows = (
        <Stack spacing={1}>
            {STATUS_KEYS.filter(k => statuses[k]).map(k => {
                const code = statuses[k]
                const inProgress = step === "running" && RUNNING_CODES.includes(code)
                const ok = DONE_CODES.includes(code)
                const stopped = !inProgress && !ok && RUNNING_CODES.includes(code)
                return (
                    <Box key={k} style={styles.status}>
                        {inProgress ? <CircularProgress size={16} /> : ok ? <Icon.Success fontSize="small" color="success" /> : <Icon.Error fontSize="small" color={succeeded || stopped ? "warning" : "error"} />}
                        <Typography variant="body2" sx={{ fontWeight: 700, minWidth: "7rem" }}>{L.progress.keys[k]}</Typography>
                        <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>
                            {(L.warning_codes as Record<string, string>)[code] ?? label(code)}{stopped ? interrupted : ""}
                        </Typography>
                    </Box>
                )
            })}
        </Stack>
    )

    const inputStatus = step === "input" && result && result.status !== true ? String(result.status) : undefined

    return (
        <Dialog open={open} onClose={onDialogClose} fullScreen={fullScreen} fullWidth maxWidth="md">
            <DialogTitle>{step === "confirm" ? L.confirm.title : step === "running" ? L.progress.title : L.title}</DialogTitle>
            <DialogContent dividers>
                <Stack spacing={2}>
                    {requestError && <Alert severity="error">{L.request_failed.replace("{message}", requestError)}</Alert>}

                    {step === "loading" && (
                        <Box style={styles.status}>
                            <CircularProgress size={16} />
                            <Typography variant="body2" color="text.secondary">{L.loading}</Typography>
                        </Box>
                    )}

                    {step === "blocked" && probe && (
                        <Alert severity={probe.status === "STRICT_SWITCH_ALREADY_STRICT" ? "info" : "error"} sx={{ whiteSpace: "pre-line" }}>
                            {L.blocked.replace("{reason}", label(String(probe.status)))}
                        </Alert>
                    )}

                    {step === "input" && kind && (
                        <>
                            <Typography variant="body2" color="text.secondary">{L.input.description}</Typography>
                            <Alert severity="info">{L.input.kinds[kind]}</Alert>

                            <Box style={styles.section}>
                                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.input.roles_title}</Typography>
                                {builtin ? (
                                    <BuiltinRoles
                                        value={{ create_roles: specs }}
                                        onReplace={v => setSpecs(v.create_roles as CreateRoleSpec[])}
                                        description={L.input.builtin_roles}
                                    />
                                ) : (
                                    <ExternalRoles
                                        value={{ roles }}
                                        onReplace={v => setRoles(v.roles as AnyObject)}
                                        showErrors={!!inputStatus}
                                        description={L.input.external_roles}
                                        noInspect
                                    />
                                )}
                            </Box>

                            {kind === "builtin_separated" && (
                                <Box style={styles.section}>
                                    <Divider />
                                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.input.su_title}</Typography>
                                    <Typography variant="body2" color="text.secondary">{L.input.su_description}</Typography>
                                    <Box sx={{ maxWidth: 360 }}>
                                        <PasswordInput
                                            size="small"
                                            fullWidth
                                            label={L.input.su_password}
                                            value={suPassword}
                                            onChange={e => setSuPassword(e.target.value)}
                                            autoComplete="new-password"
                                            disabled={checking}
                                        />
                                    </Box>
                                </Box>
                            )}

                            <Box style={styles.section}>
                                <Divider />
                                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.input.self_title}</Typography>
                                <Typography variant="body2" color="text.secondary">{L.input.self_description}</Typography>
                                <Box style={styles.selfRow}>
                                    <FormGroup row>
                                        {roleNames.map(n => (
                                            <FormControlLabel
                                                key={n}
                                                control={<Checkbox
                                                    size="small"
                                                    checked={selfRoles.includes(n)}
                                                    onChange={(_e, on) => setSelfOff(off => on ? off.filter(x => x !== n) : _.uniq([...off, n]))}
                                                />}
                                                label={n}
                                            />
                                        ))}
                                    </FormGroup>
                                    <TextField
                                        size="small"
                                        select
                                        label={L.input.self_default}
                                        value={selfRoles.includes(selfDefaultOf) ? selfDefaultOf : ""}
                                        onChange={e => setSelfDefault(e.target.value)}
                                        disabled={selfRoles.length === 0}
                                        style={styles.select}
                                    >
                                        {selfRoles.map(n => <MenuItem key={n} value={n}>{n}</MenuItem>)}
                                    </TextField>
                                </Box>
                            </Box>

                            {inputStatus && (
                                <Alert severity="error">
                                    <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{L.input.failed.replace("{reason}", label(inputStatus))}</Typography>
                                    {!!result?.conflicts?.length && (
                                        <Typography variant="body2" sx={{ fontFamily: "monospace" }}>{L.input.conflicts.replace("{names}", result.conflicts.join(ListSeparator()))}</Typography>
                                    )}
                                </Alert>
                            )}
                        </>
                    )}

                    {step === "confirm" && okResult && kind && (
                        <>
                            <StrictSwitchConfirm
                                result={okResult}
                                kind={kind}
                                roleNames={roleNames}
                                specs={builtin ? specs : undefined}
                                self={{ pg_roles: selfRoles, default_pg_role: selfDefaultOf }}
                                appUser={String(current.user ?? "")}
                                choices={{ ...choices, others: othersOf, resave: resaveOf }}
                                onChangeChoices={patch => setChoices(c => ({ ...c, ...patch }))}
                                running={outcome && !outcome.ok && "running" in outcome ? outcome.running : undefined}
                                cancelRunning={cancelRunning}
                                onChangeCancelRunning={setCancelRunning}
                                // If the current result did not pass, the estimated counts are from an older pass, so they are hidden
                                stale={stale || result?.status !== true}
                                disabled={checking}
                            />
                            {stale && <Alert severity="info">{L.confirm.recheck_hint}</Alert>}
                            {!stale && result && result.status !== true && <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>{label(String(result.status))}</Alert>}
                        </>
                    )}

                    {step === "running" && (
                        <>
                            <Alert severity="info" icon={<CircularProgress size={18} />}>{L.progress.description}</Alert>
                            {statusRows}
                        </>
                    )}

                    {step === "done" && outcome && (
                        <>
                            <StrictSwitchDoneView
                                outcome={outcome}
                                encryptionTurnedOn={okResult?.encryption?.enabled === false}
                                failedReason={failedReason()}
                                keepValues={keepValues}
                                keepConfirmed={keepConfirmed}
                                onKeepConfirmedChange={setKeepConfirmed}
                                tileRevertFailed={Object.values(statuses).includes("TILE_SERVER_REVERT_FAILED")}
                            />
                            {statusRows}
                        </>
                    )}
                </Stack>
            </DialogContent>
            <DialogActions sx={{ flexWrap: "wrap", gap: 1 }}>
                {(step === "loading" || step === "blocked") && (
                    <Button onClick={onClose}>{L.close}</Button>
                )}
                {step === "input" && (
                    <>
                        <Button onClick={onClose} disabled={checking}>{L.close}</Button>
                        <Button
                            variant="contained"
                            onClick={() => void onCheck()}
                            disabled={checking || !inputReady}
                            startIcon={checking ? <CircularProgress size={16} color="inherit" /> : undefined}
                        >
                            {checking ? L.input.checking : L.input.check}
                        </Button>
                    </>
                )}
                {step === "confirm" && (
                    <>
                        <Button onClick={() => setStep("input")} disabled={checking}>{L.confirm.back}</Button>
                        {stale || result?.status !== true ? (
                            <Button variant="contained" onClick={() => void onRecheck()} disabled={checking}
                                startIcon={checking ? <CircularProgress size={16} color="inherit" /> : undefined}>
                                {L.confirm.recheck}
                            </Button>
                        ) : (
                            <Button variant="contained" color="warning" onClick={() => void onSwitch()} disabled={!canSwitch || checking}>
                                {L.confirm.switch}
                            </Button>
                        )}
                    </>
                )}
                {step === "done" && (
                    succeeded ? (
                        <Button variant="contained" onClick={finish} disabled={mustKeep}>{L.done.reload}</Button>
                    ) : outcome && "lost" in outcome ? (
                        <Button variant="contained" onClick={() => window.location.reload()}>{L.done.reload}</Button>
                    ) : outcome && !outcome.ok && outcome.revert_failed ? (
                        // Still strict, so do not go back to confirm (a reload shows the current state)
                        <Button variant="contained" onClick={() => window.location.reload()}>{L.done.reload}</Button>
                    ) : (
                        <>
                            <Button onClick={onClose}>{L.close}</Button>
                            <Button variant="contained" onClick={() => void onRecheck()} disabled={checking}>{L.done.retry}</Button>
                        </>
                    )
                )}
            </DialogActions>
        </Dialog>
    )
}
