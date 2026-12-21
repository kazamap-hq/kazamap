import { GuideRefLink } from "@_components/guide"
import { KazamapLogo } from "@_components/logo"
import { useSetupLocale } from "@_src/locales/helper"
import {
    Alert,
    Box,
    Button,
    Card,
    CardContent,
    CircularProgress,
    IconButton,
    InputAdornment,
    Stack,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import * as Icon from "@_resources/icons"
import _ from "ansuko"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { AnyObject } from "kazamap-shared/types"
import { IsSeparatedUser } from "kazamap-shared/setup/owner_role"
import { useDialog } from "@_components/useDialog"
import type { Step } from "."
import { runSetupStream } from "./stream"
import { SaveCreateUserSetup, SaveFirstAdminSetup } from "@_manager/first_admin"
import SetupDoneSummary, { HasKeepValues } from "./done_summary"
import { IsExternalDb } from "./sections/db"
import type { SectionId, SetupDraft } from "./sections/types"
import { SetupGeneratedBasemapsProgress } from "./generated_basemaps"
import { SetupGeocodePlacesProgress } from "./geocode_places"
import { SetupFontsProgress } from "./fonts"
import type { SetupFontResult } from "kazamap-shared/types/fonts"
import type { SetupGeocodePlaceProgress } from "kazamap-shared/types/geocode_place"
import type { GeneratedBasemapProgress } from "kazamap-shared/types/generated_basemap"
import { Paren } from "@_locales/punct"

/** Order of the components shown in progress (the backend runs them in parallel, so the display order is arbitrary) */
const CATEGORY_ORDER = ["db", "redis", "auth", "mail", "ai", "app", "tile_server"] as const

/**
 * Per category, the status codes that mean "progressing normally".
 * Any status value from InitialSetup that is not in this set is treated as an error
 * (NOT_DEFINED / invalid_parameter / update_config_error / system_error, etc.)
 */
const PROGRESS_CODES = new Set([
    "CHECK_CONFIG",
    "CHECK_COMPLETE",
    "SETUP_COMPLETE",
    "INITIAL_COMPLETE",
    "DONE",
    // tile_server (the API relays the SSE of tile-server's POST /setup; see api/src/manager/setup/tile_server.ts)
    "TILE_SERVER_CONNECTING",
    "TILE_SERVER_MIGRATING",
    "TILE_SERVER_GRANTING",
    "TILE_SERVER_SAVING_CONFIG",
])

/** The first category that failed (the section "Review settings" opens) */
const firstFailed = (status: AnyObject<string>): SectionId | undefined =>
    CATEGORY_ORDER.find(key => status[key] != null && !PROGRESS_CODES.has(splitStatus(status[key])[0]))

/** Splits a status value `CODE` / `CODE:detail` (e.g. `TILE_SERVER_MIGRATING:2/5`) into the code and the detail */
const splitStatus = (value: string): [code: string, detail?: string] => {
    const idx = value.indexOf(":")
    return idx < 0 ? [value] : [value.slice(0, idx), value.slice(idx + 1)]
}

interface Props {
    /** POST body (from setup/builtins, or the result of customizing) */
    payload: AnyObject
    /** Where "Next" goes after everything is done. Branching by NEXT_STEP is to be added later */
    onNext: (step:Step) => void
    /** On success (clears the draft) */
    onDone?: () => void
    /** After a failure or cancel, goes back to the customize screen with the draft kept (opening the section that failed) */
    onReview?: (section?: SectionId) => void
    /** The draft that was sent. The completion screen shows the customized contents and the values to note down (generated ones) */
    draft?: SetupDraft
    /**
     * After a failure or cancel, sends the same body again (the caller remakes this screen). Reloading would lose the draft's secrets (passwords the screen generated),
     * and the app user left in the DB by the previous attempt could no longer be connected to. Without it, the page is reloaded
     */
    onRetry?: () => void
}

/**
 * Setup progress screen.
 *
 * Subscribes to the SSE of `POST /api/setup`, shows the current message per component,
 * and puts a check icon on the finished ones. "Next" is enabled when everything is done.
 * On failure (already rolled back on the server) the user can go back to customize with "Review settings", or send the same body again with "Try again" (onRetry).
 */
const SetupProgress: React.FC<Props> = ({ payload, onNext, onDone, onReview, draft, onRetry }) => {

    const { progress: L } = useSetupLocale()
    const dialog = useDialog()

    const [status, setStatus] = useState<AnyObject<string>>({})
    const [phase, setPhase] = useState<"running" | "done" | "error" | "cancelled">("running")
    const [errorMessage, setErrorMessage] = useState<string>()
    // The db.yaml connection password returned on completion, and whether the API generated it
    const [dbPassword, setDbPassword] = useState<string>()
    const [dbPasswordGenerated, setDbPasswordGenerated] = useState(false)
    // New password of the bundled DB's admin user made by the API when the app user was split (not left in db.yaml, so it is shown here once)
    const [dbAdminPassword, setDbAdminPassword] = useState<string>()
    // Login role and password of the strict mode made on the bundled DB (returned once in done)
    const [createdRoles, setCreatedRoles] = useState<{ pg_role: string, user: string, password: string }[]>([])
    const [nextStep, setNextStep] = useState<string>()
    // Whether the first admin's setup right (oidc, firebase) was stored in localStorage. If it could not be, the CLI reissue is shown
    const [firstAdmin, setFirstAdmin] = useState<"saved" | "failed">()
    // Whether the values to note down were noted (Next is disabled until the check is ticked)
    const [keepConfirmed, setKeepConfirmed] = useState(false)
    // Progress of the blank basemaps built after applying (also streamed after done; the user can go on with Next without waiting)
    const [generated, setGenerated] = useState<GeneratedBasemapProgress[]>([])
    // Progress of the town blocks and lot numbers for the search box (also streamed after done)
    const [places, setPlaces] = useState<SetupGeocodePlaceProgress | null>(null)
    // Result of adding the font zips that were handed over (once, before done)
    const [fonts, setFonts] = useState<SetupFontResult[]>([])
    const fontNames = useMemo(() => Object.fromEntries(((payload.fonts ?? []) as { token: string, name: string }[]).map(f => [f.token, f.name])), [payload])
    // Guard so StrictMode's double useEffect does not POST twice
    const startedRef = useRef(false)
    // AbortController to stop from the Cancel button.
    // Aborting the fetch closes res on the server, and InitialSetup stops cooperatively and rolls back.
    const abortRef = useRef<AbortController | null>(null)

    useEffect(() => {
        // POST /api/setup is not idempotent (the server rolls back on failure), so it runs only once.
        // With StrictMode's mount -> cleanup -> mount, aborting the in-flight fetch in cleanup would leave
        // this guard from running again and the setup would be "cancelled at once", so cleanup does not abort.
        // Stopping is done only from the user's Cancel button (onCancel).
        if (startedRef.current) { return }
        startedRef.current = true

        const abort = new AbortController()
        abortRef.current = abort
        runSetupStream(payload, abort.signal, {
            onStatus: s => setStatus(s),
            onDone: done => {
                setDbPassword(((done?.config as AnyObject)?.db as AnyObject)?.password as string | undefined)
                setDbPasswordGenerated(Boolean(done?.db_password_generated))
                setDbAdminPassword(((done?.config as AnyObject)?.db as AnyObject)?.admin_password as string | undefined)
                const roles = ((done?.config as AnyObject)?.db as AnyObject)?.created_roles
                setCreatedRoles(_.isArray(roles) ? roles.filter(r => _.isString(r?.user) && _.isString(r?.password)) : [])
                setNextStep((done?.config as AnyObject)?.nextStep as string)
                // The value is not shown on the screen (it is stored only in this browser's localStorage)
                const firstAdminSetup = done?.first_admin_setup
                if (typeof firstAdminSetup === "string") { setFirstAdmin(SaveFirstAdminSetup(firstAdminSetup) ? "saved" : "failed") }
                // Marker for registering the first user of type password (the next registration screen sends it)
                if (typeof done?.create_user_setup === "string") { SaveCreateUserSetup(done.create_user_setup) }
                setPhase("done")
                onDone?.()
            },
            onError: msg => { setPhase("error"); setErrorMessage(msg === "setup_in_progress" ? L.setup_in_progress : msg) },
            onGeneratedBasemaps: data => { if (Array.isArray(data.basemaps)) { setGenerated(data.basemaps as GeneratedBasemapProgress[]) } },
            onGeocodePlaces: data => { if (typeof data.status === "string") { setPlaces(data as unknown as SetupGeocodePlaceProgress) } },
            onFonts: data => { if (Array.isArray(data.fonts)) { setFonts(data.fonts as SetupFontResult[]) } },
        }).catch(e => {
            // A user cancel is treated as a stop, not an error
            if (abort.signal.aborted) { setPhase("cancelled"); return }
            setPhase("error")
            setErrorMessage(String((e as Error)?.message ?? e))
        })
    }, [payload, onDone, L])

    const onCancel = useCallback(async () => {
        const ok = await dialog.confirm(L.cancel_confirm.message, {
            title: L.cancel_confirm.title,
            okLabel: L.cancel_confirm.ok,
            cancelLabel: L.cancel_confirm.cancel,
            okProps: { color: "error" },
        })
        if (!ok) { return }
        abortRef.current?.abort()
    }, [dialog, L])

    // Values to note down: those the screen generated, and the bundled DB password the server generated.
    // When connected to an existing DB, the db password that comes back is the one the user entered (the bundled DB password field is not shown)
    const isExternalDb = !!draft && IsExternalDb(draft.values.db, draft.base.db)
    const extraKeepValues = useMemo(() => [
        ...(dbPassword && dbPasswordGenerated ? [{ label: L.summary.keep_labels.builtin_db_password.replace("{user}", String((payload.db as AnyObject | undefined)?.su_user ?? "")), value: dbPassword }] : []),
        ...(dbAdminPassword ? [{ label: L.summary.keep_labels.builtin_db_admin_password.replace("{user}", String((payload.db as AnyObject | undefined)?.su_user ?? "")), value: dbAdminPassword }] : []),
        ...createdRoles.map(r => ({ label: L.summary.keep_labels.created_role.replace("{pg_role}", r.pg_role).replace("{user}", r.user), value: r.password })),
    ], [dbPassword, dbPasswordGenerated, dbAdminPassword, createdRoles, payload, L])
    // Notes shown when started with strict mode or with encryption of the settings secrets
    const strictMode = (payload.db as AnyObject | undefined)?.sql_mode === "strict"
    const encrypted = strictMode || (payload.db as AnyObject | undefined)?.encrypt_secrets === true
    const mustConfirm = phase === "done" && HasKeepValues(draft, extraKeepValues) && !keepConfirmed

    // Closing the tab or reloading before the values are noted down asks the browser to confirm (they cannot be seen again once closed)
    useEffect(() => {
        if (!mustConfirm) { return }
        const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault() }
        window.addEventListener("beforeunload", onBeforeUnload)
        return () => window.removeEventListener("beforeunload", onBeforeUnload)
    }, [mustConfirm])

    const _onNext = useCallback(() => {
        switch (nextStep) {
            case "CREATE_USER":
                return onNext("createUser")
            case "LOGIN":
                window.location.reload()
                break
            default:
                console.error("Undefined next step", nextStep)
        }
    }, [nextStep, onNext])

    return (
        <Stack spacing={3} sx={{ width: "100%", maxWidth: 560 }}>

            {/* Header */}
            <Box sx={{ textAlign: "center", pb: 1 }}>
                <KazamapLogo height={48} />
                <Typography variant="h6" color="text.secondary" sx={{ mt: 0.5 }}>
                    {L.title}
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                    {L.catch}
                </Typography>
            </Box>

            {phase === "error" && (
                <Alert severity="error">
                    {L.error_message}
                    {errorMessage ? `${Paren(errorMessage)}` : ""}
                </Alert>
            )}
            {phase === "cancelled" && (
                <Alert severity="warning">{L.cancelled_message}</Alert>
            )}
            {phase === "done" && (
                <Alert severity="success">{L.done_message}</Alert>
            )}
            {/* First admin: the person who signs in with this browser becomes the admin */}
            {phase === "done" && firstAdmin === "saved" && (
                <Alert severity="info" sx={{ whiteSpace: "pre-line" }}>{L.first_admin.login}</Alert>
            )}
            {phase === "done" && firstAdmin === "failed" && (
                <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>{L.first_admin.save_failed}</Alert>
            )}

            {/* Only on completion: the bundled DB connection password (toggle show, copy). When it was generated it is in the values to note down, so it is not shown here */}
            {/* When the app user was split, the app user's password is either entered by the user or generated by the screen (it is in the values to note down) */}
            {phase === "done" && dbPassword && !dbPasswordGenerated && !isExternalDb && !IsSeparatedUser(payload.db ?? {}) && (
                <DbPasswordField password={dbPassword} generated={false} L={L.password} />
            )}

            {phase === "done" && strictMode && (
                <Alert severity="info" sx={{ whiteSpace: "pre-line" }}>{L.strict.done}</Alert>
            )}
            {phase === "done" && encrypted && (
                <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>{L.strict.encrypted}</Alert>
            )}

            {/* Only on completion: the values to note down (Next is disabled until the check is ticked) and the contents of the customized sections */}
            {phase === "done" && draft && (
                <SetupDoneSummary draft={draft} extraKeepValues={extraKeepValues} confirmed={keepConfirmed} onConfirmedChange={setKeepConfirmed} />
            )}

            {/* Blank basemaps built after applying */}
            {phase === "done" && <SetupGeneratedBasemapsProgress basemaps={generated} />}
            {phase === "done" && <SetupGeocodePlacesProgress progress={places} />}
            {/* Fonts handed over (those that did not get in can be added again from "Fonts" in the system settings) */}
            {phase === "done" && <SetupFontsProgress results={fonts} names={fontNames} />}

            {/* Progress list per component */}
            <Card>
                <CardContent sx={{ py: 1 }}>
                    <Stack divider={<Box sx={{ borderTop: 1, borderColor: "divider" }} />}>
                        {CATEGORY_ORDER.map(key => (
                            <ProgressRow
                                key={key}
                                label={L.categories[key]}
                                statusLabels={L.status}
                                waiting={L.waiting}
                                interrupted={L.interrupted}
                                finished={phase !== "running"}
                                value={status[key]}
                            />
                        ))}
                    </Stack>
                </CardContent>
            </Card>

            {/* Actions: "Cancel" while running, "Next" on completion, "Review settings" and "Try again" on failure or cancel */}
            <Box sx={{ display: "flex", justifyContent: "flex-end", gap: 1.5, flexWrap: "wrap" }}>
                {phase === "running" && (
                    <Button
                        variant="outlined"
                        size="large"
                        color="error"
                        startIcon={<Icon.Stop />}
                        onClick={onCancel}
                    >
                        {L.buttons.cancel}
                    </Button>
                )}
                {(phase === "error" || phase === "cancelled") && onReview && (
                    <Button
                        variant="outlined"
                        size="large"
                        startIcon={<Icon.AppSettings />}
                        onClick={() => onReview(firstFailed(status))}
                    >
                        {L.buttons.review}
                    </Button>
                )}
                {(phase === "error" || phase === "cancelled") && (
                    <Button
                        variant="outlined"
                        size="large"
                        startIcon={<Icon.Reload />}
                        onClick={() => onRetry ? onRetry() : window.location.reload()}
                    >
                        {L.buttons.retry}
                    </Button>
                )}
                <Button
                    variant="contained"
                    size="large"
                    endIcon={<Icon.Forward />}
                    onClick={_onNext}
                    disabled={phase !== "done" || mustConfirm}
                >
                    {nextStep === "LOGIN" && firstAdmin === "saved" ? L.first_admin.login_button : L.buttons.next}
                </Button>
            </Box>

        </Stack>
    )
}

export default SetupProgress

/**
 * Progress row of one component. Shows a spinner, check, error or warning icon according to the state.
 * A row that is neither DONE nor an error after the whole run ended (failure or cancel) was stopped midway
 * by another failure, so it shows a warning icon and "Interrupted" instead of a spinner (the server has rolled back).
 */
const ProgressRow: React.FC<{
    label: string
    statusLabels: Record<string, string>
    waiting: string
    interrupted: string
    /** The whole process has ended (done / error / cancelled) */
    finished: boolean
    value?: string
}> = ({ label, statusLabels, waiting, interrupted, finished, value }) => {

    const [code, detail] = value ? splitStatus(value) : []
    const isDone = code === "DONE"
    const isError = code != null && !PROGRESS_CODES.has(code)
    const isInterrupted = finished && !isDone && !isError
    const baseMessage = code
        ? `${statusLabels[code] ?? code}${detail ? ` (${detail})` : ""}`
        : waiting
    // Brackets and separators differ by language, so they are included on the interrupted side
    const message = isInterrupted ? `${baseMessage}${interrupted}` : baseMessage

    return (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, py: 1.5 }}>
            <Box sx={{ width: 24, height: 24, display: "flex", alignItems: "center", justifyContent: "center" }}>
                {isError
                    ? <Icon.Error color="error" />
                    : isDone
                        ? <Icon.Success color="success" />
                        : isInterrupted
                            ? <Icon.Warning color="warning" />
                            : <CircularProgress size={20} />}
            </Box>
            <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="body1" sx={{ fontWeight: 600 }}>
                    {label}
                </Typography>
                <Typography
                    variant="body2"
                    color={isError ? "error" : isInterrupted ? "warning.main" : "text.secondary"}
                    sx={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
                >
                    {message}
                </Typography>
                {isError && <GuideRefLink code={code} />}
            </Box>
        </Box>
    )
}

/** Shows the DB connection password in a read-only field with show toggle and copy */
const DbPasswordField: React.FC<{
    password: string
    /** Whether the API generated the password (true switches to the wording that urges noting it down) */
    generated: boolean
    L: { label: string; help: string; help_generated: string; show: string; hide: string; copy: string; copied: string }
}> = ({ password, generated, L }) => {

    const [visible, setVisible] = useState(false)
    const [copied, setCopied] = useState(false)

    const onCopy = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(password)
            setCopied(true)
        } catch {
            // Clipboard not supported (non-secure context, etc.): skipped silently
        }
    }

    return (
        <TextField
            label={L.label}
            helperText={generated ? L.help_generated : L.help}
            value={password}
            type={visible ? "text" : "password"}
            fullWidth
            slotProps={{
                input: {
                    readOnly: true,
                    sx: { fontFamily: "monospace" },
                    endAdornment: (
                        <InputAdornment position="end">
                            <Tooltip title={visible ? L.hide : L.show}>
                                <IconButton
                                    edge="end"
                                    onClick={() => setVisible(v => !v)}
                                    aria-label={visible ? L.hide : L.show}
                                >
                                    {visible ? <Icon.Hidden /> : <Icon.Show />}
                                </IconButton>
                            </Tooltip>
                            <Tooltip
                                title={copied ? L.copied : L.copy}
                                onClose={() => setCopied(false)}
                            >
                                <IconButton edge="end" onClick={onCopy} aria-label={L.copy}>
                                    <Icon.Copy />
                                </IconButton>
                            </Tooltip>
                        </InputAdornment>
                    ),
                },
            }}
        />
    )
}
