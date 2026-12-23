import UseApiManager from "@_manager/api"
import { SaveFirstAdminSetup } from "@_manager/first_admin"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Card, CardContent, CircularProgress, Stack, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import _ from "ansuko"
import { OidcRegisterUrlsOf } from "kazamap-shared/setup/public_url"
import type { ValidMailResult } from "kazamap-shared/types/setup"
import type { GetConfigSecretsResult } from "kazamap-shared/types/system"
import { useMemo, useState } from "react"
import { runSetupStream } from "@_views/setup_wizard/stream"
import { SETUP_SECTIONS } from "@_views/setup_wizard/sections"
import { DiffSection } from "@_views/setup_wizard/sections/draft"
import type { SetupDraft } from "@_views/setup_wizard/sections/types"
import { ApplyOf, BuildSettingsBody, ChangedSettingsSections, ConfigKeyOf, RestartKeysChanged, StatusOf, type SettingsSection } from "./payload"
import { LabelSeparator, ListSeparator } from "@_locales/punct"

// Review and save of system settings. Shows the diff and warnings of changed sections; Save runs PUT /setup (SSE).
// The api runs app, auth and redis as check -> write -> apply -> check, and writes nothing if a check fails.
// PUT /setup does not check the mail settings, so POST /setup/valid_mail runs first.

const styles = {
    root: {
        height: "100%",
        overflowY: "auto",
        padding: "1rem",
    },
    header: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
    },
    diff: {
        fontFamily: "monospace",
        fontSize: "0.8rem",
        wordBreak: "break-all",
    },
    status: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        marginTop: "0.75rem",
    },
} satisfies StyleSet

/**
 * When the screen URL changes with OIDC auth: values to register at the IdP beforehand. null when unchanged.
 * The post-logout redirect is included only when auth does not set one (it becomes the top of the screen URL).
 */
const oidcRegisterOf = (draft: SetupDraft) => {
    if (!draft.hints || draft.values.auth?.type !== "oidc") { return null }
    const before = OidcRegisterUrlsOf(draft.base.app?.public_url, draft.hints)
    const after = OidcRegisterUrlsOf(draft.values.app?.public_url, draft.hints)
    if (before.redirectUri === after.redirectUri) { return null }
    return { redirectUri: after.redirectUri, postLogout: draft.values.auth.post_logout_redirect_uri ? undefined : after.postLogout }
}

/** Save result of a section. saved: written and checked / partly: written but a later step failed / not_saved: not written */
type Outcome = { state: "saved" } | { state: "partly", code: string } | { state: "not_saved", code?: string }

export interface SettingsSaveResult {
    /** Written sections (partly included; on reload their values become the stored contents) */
    written: SettingsSection[]
    /** Saved elsewhere after reading (a body with placeholders was rejected; only a reload helps) */
    configChanged: boolean
}

/** Codes left on a section that passed its own check but was not written because another section failed */
const INTERRUPTED_CODES = ["CHECK_CONFIG", "CHECKED"]

type Phase = "idle" | "mail_checking" | "saving" | "done"

/**
 * Paths of unreadable secrets (ciphertext the current key cannot read) that saving the section would delete. The api holds unreadable
 * secrets as absent, so saving another field of the same file does not write them back. Fields re-entered in the draft are excluded.
 * mail, ai, error_report and region_map are the same-named keys in app.yaml (ConfigKeyOf in payload.ts).
 */
const unreadableLostOf = (s: SettingsSection, draft: SetupDraft, secrets: GetConfigSecretsResult | null | undefined): string[] => {
    const key = ConfigKeyOf(s) ?? s
    return (secrets?.locations ?? [])
        .filter(l => l.state === "unreadable" && l.file === `${key}.yaml`)
        .filter(l => {
            // Location in the draft (mail.pass in app.yaml is mail's pass; a value re-entered in another section of the same file still counts)
            const owner = (["mail", "ai", "error_report"] as const).find(o => l.path.startsWith(`${o}.`))
            const value = owner && key === "app" ? _.get(draft.values[owner], l.path.slice(owner.length + 1)) : _.get(draft.values[key as SettingsSection], l.path)
            return !_.isValidStr(value)
        })
        .map(l => `${l.file} ${l.path}`)
}

interface Props {
    draft: SetupDraft
    revision: string
    /** Back (after saving, passes the result; the parent reloads). failed is the section to fix, if a save failed */
    onBack: (result?: SettingsSaveResult, failed?: SettingsSection) => void
    /** Reload (drops changes) */
    onReload: () => void
}

export const SettingsReview = ({ draft, revision, onBack, onReload }: Props) => {
    const LSetup = useSetupLocale()
    const { settings: { review: L }, sections: SL, review: LR, progress: { status: statusLabels, interrupted } } = LSetup
    const { GetFirst, PostFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const [phase, setPhase] = useState<Phase>("idle")
    const [statuses, setStatuses] = useState<Record<string, string>>({})
    const [outcomes, setOutcomes] = useState<Partial<Record<SettingsSection, Outcome>>>({})
    const [mailError, setMailError] = useState<string>()
    const [requestError, setRequestError] = useState<string>()
    const [result, setResult] = useState<SettingsSaveResult>()
    /** Whether the first admin setup right was stored in localStorage (only when the auth type was switched) */
    const [firstAdmin, setFirstAdmin] = useState<"saved" | "failed">()

    const changed = useMemo(() => ChangedSettingsSections(draft), [draft])
    // With unreadable secrets, say beforehand that saving deletes them (otherwise they vanish silently)
    const secrets = useQuery({
        queryKey: ["config_secrets", "review"],
        queryFn: () => GetFirst<GetConfigSecretsResult>("system/config_secrets").then(r => r ?? null),
        gcTime: 0,
        refetchOnWindowFocus: false,
        retry: false,
    })
    const oidcRegister = useMemo(() => changed.includes("app") ? oidcRegisterOf(draft) : null, [changed, draft])
    const label = (code: string) => (statusLabels as Record<string, string>)[code] ?? code

    const save = async () => {
        setMailError(undefined)
        setRequestError(undefined)
        setStatuses({})
        setOutcomes({})
        setResult(undefined)
        setFirstAdmin(undefined)

        if (changed.includes("mail") && !_.isEmpty(draft.values.mail)) {
            setPhase("mail_checking")
            const r = await PostFirst<ValidMailResult>("setup/valid_mail", draft.values.mail)
                .catch(e => ({ status: String((e as Error)?.message ?? e) }))
            if (r?.status !== true) {
                setMailError(label(r?.status ?? "system_error"))
                setPhase("done")
                return
            }
        }

        setPhase("saving")
        const latest: Record<string, string> = {}
        // Sections past the write step (status keys; mail is app)
        const written = new Set<string>()
        try {
            await runSetupStream(BuildSettingsBody(draft, revision), new AbortController().signal, {
                onStatus: st => {
                    Object.assign(latest, st)
                    for (const [k, v] of Object.entries(st)) {
                        if (["UPDATE_CONFIG_COMPLETE", "UPDATE_COMPLETE", "DONE"].includes(v)) { written.add(k) }
                    }
                    setStatuses({ ...latest })
                },
                // A first admin setup right arrives only when switching the auth type to oidc or firebase.
                // SECURITY (authentication): its value is never shown on screen.
                onDone: d => {
                    if (typeof d.first_admin_setup === "string" && d.first_admin_setup) {
                        setFirstAdmin(SaveFirstAdminSetup(d.first_admin_setup) ? "saved" : "failed")
                    }
                },
                onError: m => setRequestError(m ?? "system_error"),
            }, "PUT")
        } catch (e) {
            setRequestError(String((e as Error)?.message ?? e))
        }

        const next: Partial<Record<SettingsSection, Outcome>> = {}
        for (const s of changed) {
            const key = ConfigKeyOf(s) ?? s
            const code = StatusOf(s, latest)
            next[s] = code === "DONE" ? { state: "saved" }
                : written.has(key) ? { state: "partly", code }
                : { state: "not_saved", code }
        }
        setOutcomes(next)
        // After writing AI, refetch GET /ai/info used by the header chat and My account (otherwise they say no provider is available until a reload)
        if (next.ai && next.ai.state !== "not_saved") { void queryClient.invalidateQueries({ queryKey: ["ai", "info"] }) }
        setResult({
            written: changed.filter(s => ["saved", "partly"].includes(next[s]!.state)),
            configChanged: Object.values(latest).includes("CONFIG_CHANGED"),
        })
        setPhase("done")
    }

    const busy = ["mail_checking", "saving"].includes(phase)
    const done = phase === "done"
    const allSaved = done && !mailError && !requestError && changed.every(s => outcomes[s]?.state === "saved")
    // Saved, but not effective until a restart (redis, CONFIG_RESTART_KEYS of app)
    const restartItems = done ? changed.filter(s => outcomes[s]?.state === "saved").flatMap(s =>
        ApplyOf(s) === "restart" ? [SL[s].title] : RestartKeysChanged(draft, s)) : []

    // The section to open when going back: the one with its own error first, then one that was only interrupted
    const notSaved = changed.filter(s => outcomes[s] && outcomes[s].state !== "saved")
    const failed = mailError ? "mail" : notSaved.find(s => !INTERRUPTED_CODES.includes(StatusOf(s, statuses) ?? "")) ?? notSaved[0]

    const format = (value: unknown, secret: boolean) => {
        if (value === undefined) { return LR.empty }
        if (secret) { return LR.masked }
        return typeof value === "string" ? value : JSON.stringify(value)
    }

    const statusLine = (s: SettingsSection) => {
        const outcome = outcomes[s]
        if (phase === "saving" || (busy && s === "mail")) {
            const code = StatusOf(s, statuses)
            return (
                <Box style={styles.status}>
                    <CircularProgress size={16} />
                    <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{code ? label(code) : L.saving}</Typography>
                </Box>
            )
        }
        if (!outcome) { return null }
        if (outcome.state === "saved") {
            return (
                <Box style={styles.status}>
                    <Icon.Success fontSize="small" color="success" />
                    <Typography variant="body2" color="text.secondary">{L.saved}</Typography>
                </Box>
            )
        }
        const StatusIcon = outcome.state === "partly" ? Icon.Warning : Icon.Error
        // Stopped at the check step (another section's failure stopped it before writing)
        const detail = !outcome.code ? "" : INTERRUPTED_CODES.includes(outcome.code) ? interrupted : label(outcome.code)
        return (
            <Box style={styles.status}>
                <StatusIcon fontSize="small" color={outcome.state === "partly" ? "warning" : "error"} />
                <Typography variant="body2" color={outcome.state === "partly" ? "warning.main" : "error"} sx={{ whiteSpace: "pre-line" }}>
                    {outcome.state === "partly" ? L.partly : L.not_saved}{detail ? `${LabelSeparator()}${detail}` : ""}
                </Typography>
            </Box>
        )
    }

    return (
        <Box style={styles.root}>
            <Stack spacing={2} sx={{ maxWidth: 760, mx: "auto" }}>
                <Box>
                    <Typography variant="h6" sx={{ fontWeight: 700 }}>{L.title}</Typography>
                    <Typography variant="body2" color="text.secondary">{L.description}</Typography>
                </Box>

                {phase === "mail_checking" && <Alert severity="info" icon={<CircularProgress size={18} />}>{L.mail_checking}</Alert>}
                {mailError && <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>{L.mail_failed.replace("{reason}", mailError)}</Alert>}
                {requestError && <Alert severity="error">{L.request_failed.replace("{message}", requestError)}</Alert>}
                {done && result?.configChanged && (
                    <Alert severity="warning" action={<Button color="inherit" size="small" onClick={onReload}>{L.reload_discard}</Button>}>
                        {L.config_changed}
                    </Alert>
                )}
                {done && !mailError && !requestError && !result?.configChanged && (
                    <Alert severity={allSaved ? "success" : "error"}>{allSaved ? L.all_saved : L.some_failed}</Alert>
                )}
                {firstAdmin && (
                    <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>
                        {firstAdmin === "saved" ? L.first_admin : L.first_admin_save_failed}
                    </Alert>
                )}
                {restartItems.length > 0 && (
                    <Alert severity="warning">{L.restart_notice.replace("{items}", restartItems.join(ListSeparator()))}</Alert>
                )}

                {changed.map(s => {
                    const def = SETUP_SECTIONS.find(d => d.id === s)!
                    const warnings = def.warnings?.(draft.values[s], draft.base[s], draft.values) ?? []
                    return (
                        <Card key={s} variant="outlined" sx={outcomes[s] && outcomes[s].state !== "saved" ? { borderColor: "error.main" } : undefined}>
                            <CardContent>
                                <Box style={styles.header}>
                                    <def.icon fontSize="small" color="primary" />
                                    <Box sx={{ flex: 1, minWidth: 0 }}>
                                        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{SL[s].title}</Typography>
                                        <Typography variant="caption" color="text.secondary">{def.summary(draft.values[s], LSetup, "settings")}</Typography>
                                    </Box>
                                </Box>
                                <Stack spacing={0.5} sx={{ mt: 1.5 }}>
                                    {DiffSection(draft, s).map(e => (
                                        <Typography key={e.path} style={styles.diff}>
                                            {e.path}{LabelSeparator()}{format(e.before, e.secret)} → {format(e.after, e.secret)}
                                        </Typography>
                                    ))}
                                </Stack>
                                {warnings.map(w => (
                                    <Alert key={w.code} severity={w.severity} sx={{ mt: 1.5 }}>{LR.warnings[w.code]}</Alert>
                                ))}
                                {!done && (() => {
                                    const lost = unreadableLostOf(s, draft, secrets.data)
                                    return lost.length > 0 && (
                                        <Alert severity="warning" sx={{ mt: 1.5, whiteSpace: "pre-line" }}>{L.unreadable_lost.replace("{items}", lost.join(ListSeparator()))}</Alert>
                                    )
                                })()}
                                {s === "app" && oidcRegister && (
                                    <Alert severity="warning" sx={{ mt: 1.5 }}>
                                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.oidc_register.title}</Typography>
                                        <Typography variant="body2" style={styles.diff}>{L.oidc_register.redirect_uri}{LabelSeparator()}{oidcRegister.redirectUri}</Typography>
                                        {oidcRegister.postLogout && (
                                            <Typography variant="body2" style={styles.diff}>{L.oidc_register.post_logout_redirect_uri}{LabelSeparator()}{oidcRegister.postLogout}</Typography>
                                        )}
                                    </Alert>
                                )}
                                {statusLine(s)}
                            </CardContent>
                        </Card>
                    )
                })}

                <Box sx={{ display: "flex", justifyContent: "flex-end", gap: 1.5, flexWrap: "wrap" }}>
                    <Button variant="outlined" startIcon={<Icon.Back />} onClick={() => onBack(result, failed)} disabled={busy}>
                        {done ? L.close : L.back}
                    </Button>
                    {/* Once something was written the config file version changed, so continue only after a reload (going back makes the parent reload) */}
                    {!result?.written.length && !result?.configChanged && (
                        <Button variant="contained" startIcon={busy ? <CircularProgress size={16} color="inherit" /> : <Icon.Save />} onClick={() => void save()} disabled={busy}>
                            {busy ? L.saving : L.save}
                        </Button>
                    )}
                </Box>
            </Stack>
        </Box>
    )
}
