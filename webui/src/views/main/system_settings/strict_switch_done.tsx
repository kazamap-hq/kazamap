import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Checkbox, FormControlLabel, List, ListItem, ListItemText, Stack, Typography } from "@mui/material"
import type { StrictSwitchDone, StrictSwitchResaveFailure } from "kazamap-shared/types/setup"
import { type KeepValue, ValueRow } from "@_views/setup_wizard/done_summary"
import { ListSeparator } from "@_locales/punct"

// Done screen of the switch from simple to strict.
// On success: generated passwords to save (bundled login roles, the admin user in the unsplit setup; never shown again once this screen
// closes), counts re-saved and items left, and warnings (public links, backing up the encryption key and so on).
// On failure: the reason, whether DB changes remain (names of roles left; cleanup with the admin user), and whether config files were restored.

const styles = {
    mono: {
        fontFamily: "monospace",
        wordBreak: "break-all",
    },
    list: {
        maxHeight: 200,
        overflowY: "auto",
    },
} satisfies StyleSet

/** Result of the switch. lost: the result event was not received */
export type StrictSwitchOutcome =
    | { ok: true, done: StrictSwitchDone }
    | { ok: false, request?: string, running?: { jobs: string[], db_sessions: number }, db_changed?: boolean, left_roles?: string[], revert_failed?: boolean }
    | { ok: false, lost: true }

type DoneLocale = ReturnType<typeof useSetupLocale>["settings"]["strict_switch"]["done"]

/** Values the user must save (the admin user's new password, generated login role passwords) */
export const StrictSwitchKeepValues = (done: StrictSwitchDone | undefined, L: DoneLocale): KeepValue[] => [
    ...(done?.admin_password ? [{ label: L.admin_password, value: done.admin_password }] : []),
    ...(done?.created_roles ?? []).map(r => ({ label: L.created_role.replace("{pg_role}", r.pg_role).replace("{user}", r.user), value: r.password })),
]

interface Props {
    outcome: StrictSwitchOutcome
    /** The switch turned on config secret encryption (guides the user to back up the key) */
    encryptionTurnedOn: boolean
    /** Reason of the failed step (built by the parent from status) */
    failedReason: string
    keepValues: KeepValue[]
    keepConfirmed: boolean
    onKeepConfirmedChange: (on: boolean) => void
    tileRevertFailed: boolean
}

export const StrictSwitchDoneView = ({ outcome, encryptionTurnedOn, failedReason, keepValues, keepConfirmed, onKeepConfirmedChange, tileRevertFailed }: Props) => {
    const { settings: { strict_switch: { done: L, warning_codes: W, request_failed }, db_switch: { done: LSwitch } }, progress: { summary: LKeep } } = useSetupLocale()

    if ("lost" in outcome) { return <Alert severity="warning">{L.lost}</Alert> }

    if (!outcome.ok) {
        return (
            <Stack spacing={2}>
                <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>
                    {outcome.request ? request_failed.replace("{message}", outcome.request) : L.failed.replace("{reason}", failedReason)}
                </Alert>
                {outcome.db_changed && (
                    <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>
                        <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{L.db_changed}</Typography>
                        {!!outcome.left_roles?.length && (
                            <Typography variant="body2" style={styles.mono} sx={{ mt: 0.5 }}>{L.left_roles.replace("{roles}", outcome.left_roles.join(ListSeparator()))}</Typography>
                        )}
                    </Alert>
                )}
                {outcome.revert_failed && <Alert severity="error">{L.revert_failed}</Alert>}
                {tileRevertFailed && <Alert severity="error">{LSwitch.revert_failed}</Alert>}
            </Stack>
        )
    }

    const done = outcome.done
    const resaved = done.resaved
    const reasonOf = (r: string) => (L.reasons as Record<string, string>)[r] ?? r
    const failures = (title: string, items: StrictSwitchResaveFailure[]) => items.length > 0 && (
        <Box>
            <Typography variant="body2" sx={{ fontWeight: 700 }}>{title}</Typography>
            <List dense disablePadding style={styles.list}>
                {items.map(f => (
                    <ListItem key={f.uid} disableGutters>
                        <ListItemText primary={f.name || f.uid} secondary={reasonOf(f.reason)} />
                    </ListItem>
                ))}
            </List>
        </Box>
    )

    return (
        <Stack spacing={2}>
            <Alert severity="success">
                <Typography variant="body2">{L.ok}</Typography>
                <Typography variant="body2">{L.reload_hint}</Typography>
                {done.app_user && <Typography variant="body2" style={styles.mono}>{L.app_user.replace("{user}", done.app_user)}</Typography>}
            </Alert>

            {keepValues.length > 0 && (
                <Alert severity="warning" sx={{ "& .MuiAlert-message": { width: "100%", minWidth: 0 } }}>
                    <Typography variant="body2" sx={{ fontWeight: 700, mb: 1 }}>{LKeep.keep_title}</Typography>
                    <Typography variant="body2" sx={{ mb: 1 }}>{LKeep.keep_description}</Typography>
                    <Stack spacing={0.5}>
                        {keepValues.map(k => <ValueRow key={k.label} label={k.label} value={k.value} secret />)}
                    </Stack>
                    <Typography variant="caption" color="text.secondary" component="p" sx={{ mt: 1 }}>{L.passwords_note}</Typography>
                    <FormControlLabel
                        sx={{ mt: 1 }}
                        control={<Checkbox checked={keepConfirmed} onChange={(_e, v) => onKeepConfirmedChange(v)} />}
                        label={<Typography variant="body2" sx={{ fontWeight: 700 }}>{LKeep.keep_confirm}</Typography>}
                    />
                </Alert>
            )}

            {encryptionTurnedOn && <Alert severity="warning">{L.encrypted}</Alert>}
            {(done.warnings ?? []).map(w => <Alert key={w} severity="warning">{(W as Record<string, string>)[w] ?? w}</Alert>)}
            {/* The public link notice was in the check warnings, but is shown again on completion */}
            <Alert severity="info">{W.STRICT_SWITCH_PUBLIC_LINK}</Alert>

            {resaved && (
                <Stack spacing={1}>
                    <Typography variant="body2">
                        {L.resaved.replace("{layers}", String(resaved.layers)).replace("{schedules}", String(resaved.schedules)).replace("{role}", resaved.pg_role)}
                    </Typography>
                    {resaved.incomplete && <Alert severity="warning">{L.incomplete}</Alert>}
                    {failures(L.failed_layers, resaved.failed_layers)}
                    {failures(L.failed_schedules, resaved.failed_schedules)}
                </Stack>
            )}
        </Stack>
    )
}
