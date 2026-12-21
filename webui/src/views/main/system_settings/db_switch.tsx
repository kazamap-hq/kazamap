import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    Stack,
    Typography,
    useMediaQuery,
    useTheme,
} from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import type { DbSwitchCheckResult, DbSwitchInput } from "kazamap-shared/types/setup"
import { useState } from "react"
import { runSetupStream } from "@_views/setup_wizard/stream"
import { SetOwnDbSwitch } from "@_views/db_switching"
import { DbSwitchConfirm, type DbSwitchTile, IsDbSwitchOver } from "./db_switch_confirm"
import { type DbSwitchForm, DbSwitchInput as DbSwitchInputFields } from "./db_switch_input"
import { ListSeparator } from "@_locales/punct"

// Database connection change. Opened from the (read-only) db section of system settings.
// Input -> POST /setup/db_check (writes nothing) -> confirm -> POST /setup/db_switch (SSE) -> done.
// The case (same / outdated / new / other) is only known from the check, so the admin user fields appear only after the check asks for them.
// SECURITY (irreversible switch): a move to another database (new, other) requires typing the database name. The dialog cannot be
// closed while switching (the api finishes anyway, but the result would be lost). When changing: keep the typed confirmation.

const styles = {
    status: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
} satisfies StyleSet

type Step = "input" | "confirm" | "running" | "done"

/** Result of the switch. On ok, relogin and local_admin_created (for a move). lost: the result event was not received */
type SwitchOutcome =
    | { ok: true, relogin?: boolean, local_admin_created?: boolean }
    | { ok: false, running?: { jobs: string[], db_sessions: number }, request?: string }
    | { ok: false, lost: true }

/** Check rejection reasons that show the admin user fields */
const SU_CODES = ["db_switch_su_required", "SU_USER_IS_APP_USER", "DB_SU_CONNECT_ERROR", "INITIAL_DB_CONNECT_ERROR"]
/** Rejection reasons fixable on the confirm screen (decided by the tile-server choice and input). With a known case, go on to confirm */
const TILE_CODES = ["DB_SWITCH_TILE_USER_REQUIRED"]
/** Codes of in-progress steps (others mean done, or a rejection reason) */
const RUNNING_CODES = [
    "DB_SWITCH_CHECKING", "DB_SWITCH_WAITING_JOBS", "DB_SWITCH_CREATING_SCHEMA", "DB_SWITCH_CREATING_ADMIN", "DB_SWITCH_MIGRATING",
    "DB_SWITCH_VERIFYING", "DB_SWITCH_TILE_SERVER_SWITCHING", "DB_SWITCH_REPLACING", "CHECKED",
]
/** Done steps (CHECKED means the check passed; stopping there means a later step rejected) */
const DONE_CODES = ["DONE", "DB_SWITCH_JOBS_STOPPED", "CHECKED"]
/** Display order of steps (SSE status keys) */
const STATUS_KEYS = ["jobs", "db", "tile_server", "sessions"] as const

const formOf = (db: AnyObject): DbSwitchForm => ({
    host: db.host ?? "",
    port: db.port ?? 5432,
    database: db.database ?? "",
    user: db.user ?? "",
    password: db.password,
    ssl: db.ssl,
    su_user: "",
    su_password: "",
    system_role: "",
})

const trimmed = (v: string) => _.trim(v) || undefined

/** Request body (DbSwitchInput). The admin user is sent only while its fields are shown, the owner role only for a move */
const bodyOf = (f: DbSwitchForm, o: { showSu: boolean, over: boolean, tile?: DbSwitchTile & { differs: boolean }, cancelRunning?: boolean }): DbSwitchInput => ({
    db: _.omitBy({
        host: _.trim(f.host),
        port: f.port === "" ? undefined : f.port,
        database: _.trim(f.database),
        user: _.trim(f.user),
        // Emptied via "Change" means no password
        password: f.password === "" ? undefined : f.password,
        ssl: f.ssl,
        su_user: o.showSu ? trimmed(f.su_user) : undefined,
        su_password: o.showSu && f.su_password ? f.su_password : undefined,
        system_role: o.showSu && o.over ? trimmed(f.system_role) : undefined,
    }, _.isUndefined) as DbSwitchInput["db"],
    ...(o.tile ? {
        tile_server: {
            enabled: o.tile.enabled,
            ...(o.tile.differs && trimmed(o.tile.user) ? { db: { user: _.trim(o.tile.user), password: o.tile.password || undefined } } : {}),
        },
    } : {}),
    ...(o.cancelRunning ? { cancel_running: true } : {}),
})

interface Props {
    open: boolean
    /** Current db (from GET /setup/current; secrets are masked) */
    current: AnyObject
    onClose: () => void
}

export const DbSwitchDialog = ({ open, current, onClose }: Props) => {
    const LSetup = useSetupLocale()
    const { settings: { db_switch: L }, progress: { status: statusLabels, interrupted } } = LSetup
    const { PostFirst } = UseApiManager()
    const theme = useTheme()
    const fullScreen = useMediaQuery(theme.breakpoints.down("sm"))

    const [step, setStep] = useState<Step>("input")
    const [form, setForm] = useState<DbSwitchForm>(() => formOf(current))
    const [showSu, setShowSu] = useState(false)
    const [checking, setChecking] = useState(false)
    const [requestError, setRequestError] = useState<string>()
    // Result of the last check and the tile-server body at that time (changing it checks again)
    const [checked, setChecked] = useState<{ result: DbSwitchCheckResult, tileKey: string }>()
    const [tile, setTile] = useState<DbSwitchTile>({ enabled: false, user: "", password: "" })
    const [cancelRunning, setCancelRunning] = useState(false)
    const [confirmName, setConfirmName] = useState("")
    const [statuses, setStatuses] = useState<Record<string, string>>({})
    const [outcome, setOutcome] = useState<SwitchOutcome>()

    const result = checked?.result
    const over = IsDbSwitchOver(result)

    const label = (key: string, code: string) =>
        (key === "tile_server" ? (L.tile_codes as Record<string, string>)[code] : undefined)
        ?? (L.codes as Record<string, string>)[code]
        ?? (statusLabels as Record<string, string>)[code]
        ?? code

    const tileBody = (t: DbSwitchTile, r?: DbSwitchCheckResult) => r?.tile_server?.available ? { ...t, differs: !!r.tile_server.user_differs } : undefined
    const tileKeyOf = (t?: DbSwitchTile & { differs: boolean }) => JSON.stringify(t ?? null)

    /** Runs the check. The owner role is sent only when the previous check found a move (the field appears only then) */
    const check = async (t?: DbSwitchTile & { differs: boolean }) => {
        const r = await PostFirst<DbSwitchCheckResult>("setup/db_check", bodyOf(form, { showSu, over: IsDbSwitchOver(result), tile: t }))
        if (!r) { throw new Error("empty response") }
        return r
    }
    /** Results that can go on to confirm (case known, and passed or fixable with the tile-server input on the confirm screen) */
    const confirmable = (r: DbSwitchCheckResult) => !!r.case && (r.status === true || TILE_CODES.includes(String(r.status)))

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

    /** Checks from the input. With a known case, goes to confirm (if the tile-server default differs from what was sent, i.e. unchanged, checks again with the default) */
    const onCheck = () => withChecking(async () => {
        let r = await check()
        let tileState: DbSwitchTile = { enabled: false, user: "", password: "" }
        if (r.case && r.tile_server?.available) {
            // Default: on if tile-server's current connection is the same as the api's. A move always changes it (enabled is ignored)
            tileState = { ...tileState, enabled: !!r.tile_server.required || r.tile_server.same_as_api }
            if (tileState.enabled && !r.tile_server.required && confirmable(r)) { r = await check(tileBody(tileState, r)) }
        }
        if (SU_CODES.includes(String(r.status))) { setShowSu(true) }
        setTile(tileState)
        setChecked({ result: r, tileKey: tileKeyOf(tileBody(tileState, r)) })
        if (confirmable(r)) {
            setConfirmName("")
            setStep("confirm")
        }
    })

    /**
     * Checks again on the confirm screen (tile-server choice changed, rejected, or back after a failed switch).
     * If the case changed (e.g. new became other after failing halfway), shows the confirmation with the new result. Reasons that block go back to input.
     */
    const onRecheck = () => withChecking(async () => {
        const t = tileBody(tile, result)
        const r = await check(t)
        if (r.case !== result?.case) { setConfirmName("") }
        setChecked({ result: r, tileKey: tileKeyOf(t) })
        if (SU_CODES.includes(String(r.status))) { setShowSu(true) }
        setStep(confirmable(r) ? "confirm" : "input")
    })

    const onSwitch = async () => {
        setStep("running")
        setStatuses({})
        setOutcome(undefined)
        const body = bodyOf(form, { showSu, over, tile: tileBody(tile, result), cancelRunning })
        let got: SwitchOutcome | undefined
        // Other requests of this tab getting 503 during the switch must not show the switching screen (views/db_switching.tsx)
        SetOwnDbSwitch(true)
        try {
            await runSetupStream(body as unknown as AnyObject, new AbortController().signal, {
                onStatus: st => setStatuses({ ...st }),
                onDone: d => { got = { ok: true, relogin: d.relogin === true, local_admin_created: d.local_admin_created === true } },
                onError: (m, d) => { got = m ? { ok: false, request: m } : { ok: false, running: d?.running } },
            }, "POST", "/api/setup/db_switch")
        } catch (e) {
            got = got ?? { ok: false, request: String((e as Error)?.message ?? e) }
        } finally {
            SetOwnDbSwitch(false)
        }
        setOutcome(got ?? { ok: false, lost: true })
        setStep("done")
    }

    /** After the switch, the screen's values (settings, users, tables) are from the old DB, so reload. A move has no session, so go to sign-in */
    const finish = () => {
        if (outcome?.ok && outcome.relogin) { window.location.assign("/") } else { window.location.reload() }
    }
    const succeeded = step === "done" && !!outcome?.ok
    const onDialogClose = () => {
        if (["running"].includes(step) || checking) { return }
        if (succeeded) { finish(); return }
        onClose()
    }

    const stale = !!checked && tileKeyOf(tileBody(tile, result)) !== checked.tileKey
    const canSwitch = result?.status === true && !stale && (!over || confirmName === result.after?.database)
    const failedReason = (): string => {
        const codes = STATUS_KEYS.map(k => statuses[k] ? [k, statuses[k]] as const : null).filter(v => !!v && ![...DONE_CODES, ...RUNNING_CODES].includes(v[1]))
        return codes.map(c => label(c![0], c![1])).join(ListSeparator()) || "system_error"
    }

    const statusRows = (
        <Stack spacing={1}>
            {STATUS_KEYS.filter(k => statuses[k]).map(k => {
                const code = statuses[k]
                const inProgress = step === "running" && RUNNING_CODES.includes(code)
                const ok = DONE_CODES.includes(code)
                // Still at an in-progress step after finishing (stopped by another step's failure)
                const stopped = !inProgress && !ok && RUNNING_CODES.includes(code)
                return (
                    <Box key={k} style={styles.status}>
                        {inProgress ? <CircularProgress size={16} /> : ok ? <Icon.Success fontSize="small" color="success" /> : <Icon.Error fontSize="small" color={succeeded || stopped ? "warning" : "error"} />}
                        <Typography variant="body2" sx={{ fontWeight: 700, minWidth: "7rem" }}>{L.progress.keys[k]}</Typography>
                        <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{label(k, code)}{stopped ? interrupted : ""}</Typography>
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

                    {step === "input" && (
                        <>
                            <DbSwitchInputFields
                                value={form}
                                originalPassword={current.password}
                                onChange={patch => setForm(f => ({ ...f, ...patch }))}
                                showSu={showSu}
                                onShowSu={() => setShowSu(true)}
                                checkedCase={result?.case}
                                lastStatus={inputStatus}
                                disabled={checking}
                            />
                            {inputStatus && !["db_switch_su_required"].includes(inputStatus) && (
                                <Alert severity="error">
                                    <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{L.input.failed.replace("{reason}", label("db", inputStatus))}</Typography>
                                    {result?.version && ["db_version_too_new", "db_version_incomplete"].includes(inputStatus) && (
                                        <Typography variant="caption">{L.input.version.replace("{db}", result.version.db ?? "-").replace("{api}", result.version.api ?? "-")}</Typography>
                                    )}
                                </Alert>
                            )}
                        </>
                    )}

                    {step === "confirm" && result && (
                        <>
                            <DbSwitchConfirm
                                result={result}
                                tile={tile}
                                onChangeTile={patch => setTile(t => ({ ...t, ...patch }))}
                                running={outcome && !outcome.ok && "running" in outcome ? outcome.running : undefined}
                                cancelRunning={cancelRunning}
                                onChangeCancelRunning={setCancelRunning}
                                confirmName={confirmName}
                                onChangeConfirmName={setConfirmName}
                                disabled={checking}
                            />
                            {stale && <Alert severity="info">{L.confirm.recheck_hint}</Alert>}
                            {!stale && result.status !== true && <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>{label("db", String(result.status))}</Alert>}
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
                            {outcome.ok ? (
                                <>
                                    <Alert severity="success">
                                        <Typography variant="body2">{outcome.relogin ? L.done.relogin : L.done.ok}</Typography>
                                        {!outcome.relogin && <Typography variant="body2">{L.done.reload_hint}</Typography>}
                                    </Alert>
                                    {outcome.local_admin_created && <Alert severity="warning">{L.done.local_admin_created}</Alert>}
                                </>
                            ) : "lost" in outcome ? (
                                <Alert severity="warning">{L.done.lost}</Alert>
                            ) : (
                                <>
                                    <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>
                                        {outcome.request
                                            ? L.request_failed.replace("{message}", outcome.request)
                                            : L.done.failed.replace("{reason}", failedReason())}
                                    </Alert>
                                    {result?.case === "new" && !outcome.request && <Alert severity="info">{L.done.failed_new}</Alert>}
                                </>
                            )}
                            {Object.values(statuses).includes("TILE_SERVER_REVERT_FAILED") && <Alert severity="error">{L.done.revert_failed}</Alert>}
                            {statusRows}
                        </>
                    )}
                </Stack>
            </DialogContent>
            <DialogActions sx={{ flexWrap: "wrap", gap: 1 }}>
                {step === "input" && (
                    <>
                        <Button onClick={onClose} disabled={checking}>{L.close}</Button>
                        <Button
                            variant="contained"
                            onClick={() => void onCheck()}
                            disabled={checking || !_.trim(form.host) || !_.trim(form.database) || !_.trim(form.user)}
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
                            <Button variant="contained" color={over ? "error" : "primary"} onClick={() => void onSwitch()} disabled={!canSwitch}>
                                {over ? L.confirm.switch_over : L.confirm.switch}
                            </Button>
                        )}
                    </>
                )}
                {step === "done" && (
                    succeeded ? (
                        <Button variant="contained" onClick={finish}>{outcome?.ok && outcome.relogin ? L.done.login : L.done.reload}</Button>
                    ) : "lost" in (outcome ?? {}) ? (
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
