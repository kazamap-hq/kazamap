import { PasswordInput } from "@_components/forms"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Checkbox, FormControlLabel, Stack, Switch, TextField, Typography } from "@mui/material"
import type { DbSwitchCheckResult, DbTarget } from "kazamap-shared/types/setup"
import { ListSeparator } from "@_locales/punct"

// Confirmation of the connection change. Shows the check result (case, old and new connection, steps, warnings, running jobs, tile-server),
// asks for consent to stop running jobs that do not finish in time, whether to change tile-server too, and its input for a different user.
// A move (new, other) requires typing the target database name (the field is shown above the parent's actions).

const styles = {
    grid: {
        display: "grid",
        gridTemplateColumns: "max-content 1fr",
        columnGap: "1rem",
        rowGap: "0.25rem",
        alignItems: "baseline",
    },
    mono: {
        fontFamily: "monospace",
        wordBreak: "break-all",
    },
    row: {
        display: "flex",
        gap: "0.75rem",
        flexWrap: "wrap",
        alignItems: "flex-start",
    },
    grow: {
        flex: "1 1 220px",
        minWidth: 0,
    },
} satisfies StyleSet

/** tile-server choice (enabled is ignored for a move, which always changes it) */
export interface DbSwitchTile {
    enabled: boolean
    user: string
    password: string
}

/** A move (sessions are deleted, metadata is not moved) */
export const IsDbSwitchOver = (r?: DbSwitchCheckResult) => !!r?.case && ["new", "other"].includes(r.case)

export const FormatDbTarget = (t?: DbTarget | null) => t ? `${t.user}@${t.host}:${t.port}/${t.database}` : "-"

interface Props {
    result: DbSwitchCheckResult
    tile: DbSwitchTile
    onChangeTile: (patch: Partial<DbSwitchTile>) => void
    /** Running jobs (the list from the switch when it could not wait, otherwise from the check) */
    running?: { jobs: string[], db_sessions: number }
    cancelRunning: boolean
    onChangeCancelRunning: (on: boolean) => void
    confirmName: string
    onChangeConfirmName: (v: string) => void
    disabled?: boolean
}

export const DbSwitchConfirm = ({ result, tile, onChangeTile, running, cancelRunning, onChangeCancelRunning, confirmName, onChangeConfirmName, disabled }: Props) => {
    const { settings: { db_switch: { confirm: L, codes } } } = useSetupLocale()
    const code = (c: string) => (codes as Record<string, string>)[c] ?? c
    const over = IsDbSwitchOver(result)
    const ts = result.tile_server
    const busy = running ?? result.running
    const hasRunning = !!busy && (busy.jobs.length > 0 || busy.db_sessions > 0)
    const caseL = result.case ? L.cases[result.case] : undefined
    // A move rather than a migration (DB_SWITCH_METADATA_NOT_MOVED) is shown prominently
    const strongWarnings = ["DB_SWITCH_METADATA_NOT_MOVED"]

    return (
        <Stack spacing={2}>
            {caseL && (
                <Alert severity={over ? "warning" : "info"}>
                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{caseL.title}</Typography>
                    <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{caseL.description}</Typography>
                </Alert>
            )}

            <Box>
                <Typography variant="subtitle2" sx={{ fontWeight: 700, mb: 0.5 }}>{L.target}</Typography>
                <Box style={styles.grid}>
                    <Typography variant="body2" color="text.secondary">{L.before}</Typography>
                    <Typography variant="body2" style={styles.mono}>{FormatDbTarget(result.before)}</Typography>
                    <Typography variant="body2" color="text.secondary">{L.after}</Typography>
                    <Typography variant="body2" style={styles.mono}>{FormatDbTarget(result.after)}</Typography>
                    {result.version && (
                        <>
                            <Typography variant="body2" color="text.secondary">{L.version}</Typography>
                            <Typography variant="body2" style={styles.mono}>{`${result.version.db ?? "-"} → ${result.version.api ?? "-"}`}</Typography>
                        </>
                    )}
                </Box>
            </Box>

            {(result.warnings ?? []).map(w => (
                <Alert key={w} severity={strongWarnings.includes(w) ? "error" : "warning"}>{code(w)}</Alert>
            ))}
            {result.relogin && <Alert severity="error">{L.relogin}</Alert>}

            {!!result.steps?.length && (
                <Box>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.steps_title}</Typography>
                    <Box component="ol" sx={{ m: 0, pl: 3 }}>
                        {result.steps.map(s => <li key={s}><Typography variant="body2">{L.steps[s]}</Typography></li>)}
                    </Box>
                </Box>
            )}

            <Box>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.running_title}</Typography>
                <Typography variant="caption" color="text.secondary">{L.running_hint}</Typography>
                {hasRunning && (
                    <>
                        {busy!.jobs.length > 0 && <Typography variant="body2" style={styles.mono}>{L.running_jobs.replace("{jobs}", busy!.jobs.join(ListSeparator()))}</Typography>}
                        {busy!.db_sessions > 0 && <Typography variant="body2">{L.running_sessions.replace("{count}", String(busy!.db_sessions))}</Typography>}
                    </>
                )}
                {/* Consent to stop jobs that do not finish in time. Shown even when nothing runs at check time, since jobs may start before the switch */}
                <FormControlLabel
                    control={<Checkbox size="small" checked={cancelRunning} onChange={(_e, on) => onChangeCancelRunning(on)} disabled={disabled} />}
                    label={<Typography variant="body2">{L.cancel_running}</Typography>}
                />
            </Box>

            {ts && (
                <Box>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.tile.title}</Typography>
                    {!ts.available ? (
                        <Alert severity="info">{L.tile.unavailable}</Alert>
                    ) : (
                        <Stack spacing={1}>
                            <Typography variant="body2" style={styles.mono}>
                                {ts.current ? L.tile.current.replace("{target}", FormatDbTarget(ts.current)) : L.tile.unreachable}
                            </Typography>
                            {ts.current && !ts.same_as_api && <Typography variant="body2" color="warning.main">{L.tile.not_same}</Typography>}
                            <FormControlLabel
                                control={(
                                    <Switch
                                        checked={!!ts.required || tile.enabled}
                                        disabled={disabled || !!ts.required}
                                        onChange={(_e, on) => onChangeTile({ enabled: on })}
                                    />
                                )}
                                label={L.tile.enabled}
                            />
                            {ts.required && <Typography variant="caption" color="text.secondary">{L.tile.required}</Typography>}
                            {(ts.required || tile.enabled) && ts.user_differs && (
                                <Box>
                                    <Typography variant="body2" sx={{ mb: 1 }}>{L.tile.user_title}</Typography>
                                    <Box style={styles.row}>
                                        <TextField
                                            size="small"
                                            label={L.tile.user}
                                            value={tile.user}
                                            onChange={e => onChangeTile({ user: e.target.value })}
                                            disabled={disabled}
                                            autoComplete="off"
                                            style={styles.grow}
                                        />
                                        <Box style={styles.grow}>
                                            <PasswordInput
                                                size="small"
                                                fullWidth
                                                label={L.tile.password}
                                                value={tile.password}
                                                onChange={e => onChangeTile({ password: e.target.value })}
                                                disabled={disabled}
                                                autoComplete="new-password"
                                            />
                                        </Box>
                                    </Box>
                                </Box>
                            )}
                        </Stack>
                    )}
                    <Typography variant="caption" color="text.secondary">{L.tile.others}</Typography>
                </Box>
            )}

            {over && result.status === true && (
                <Box>
                    <Typography variant="body2" sx={{ mb: 1 }}>{L.confirm_name.replace("{database}", result.after?.database ?? "")}</Typography>
                    <TextField
                        size="small"
                        fullWidth
                        label={L.confirm_name_label}
                        value={confirmName}
                        onChange={e => onChangeConfirmName(e.target.value)}
                        disabled={disabled}
                        autoComplete="off"
                        error={!!confirmName && confirmName !== result.after?.database}
                        slotProps={{ htmlInput: { spellCheck: false } }}
                    />
                </Box>
            )}
        </Stack>
    )
}
