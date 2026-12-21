import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Accordion,
    AccordionDetails,
    AccordionSummary,
    Alert,
    Box,
    Checkbox,
    Chip,
    FormControlLabel,
    List,
    ListItem,
    ListItemText,
    MenuItem,
    Stack,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableRow,
    TextField,
    Typography,
} from "@mui/material"
import type { CreateRoleSpec } from "kazamap-shared/setup/create_roles"
import type { StrictSchemaAccess, StrictSwitchCheckResult } from "kazamap-shared/types/setup"
import { SqlBlock, StrictInspectAlerts } from "@_views/setup_wizard/sections/db_strict"
import { FormatDbTarget } from "./db_switch_confirm"
import { ListSeparator } from "@_locales/punct"

// Confirmation of the switch from simple to strict. Shows the check result (DB kind, names after the split, encryption, tile-server, warnings,
// per-schema privileges and the SQL to run (bundled) / role check and the SQL a DBA runs (existing), users without roles, layers and
// scheduled imports without a recorded role), and takes the choices made here (per-schema privileges, roles for other users, the re-save role).
// Changes make the parent check again.

const styles = {
    section: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    mono: {
        fontFamily: "monospace",
        wordBreak: "break-all",
    },
    select: {
        minWidth: 220,
        maxWidth: 360,
    },
    users: {
        maxHeight: 200,
        overflowY: "auto",
    },
    accessCell: {
        minWidth: 120,
    },
} satisfies StyleSet

/** Choices made on the confirm screen. An empty string in others means none */
export interface StrictSwitchChoices {
    schemaAccess: Record<string, Record<string, StrictSchemaAccess>>
    others: string
    resave: string
}

interface Props {
    /** Last passing check result */
    result: StrictSwitchCheckResult
    kind: NonNullable<StrictSwitchCheckResult["db_kind"]>
    roleNames: string[]
    /** Bundled DB: roles to create (defaults for per-schema privileges) */
    specs?: CreateRoleSpec[]
    self: { pg_roles: string[], default_pg_role: string }
    /** Current app user (the name checked for membership in the role check of an existing DB) */
    appUser: string
    choices: StrictSwitchChoices
    onChangeChoices: (patch: Partial<StrictSwitchChoices>) => void
    /** Running jobs (the list from the switch when it could not wait) */
    running?: { jobs: string[], db_sessions: number }
    cancelRunning: boolean
    onChangeCancelRunning: (on: boolean) => void
    /** The choice changed, so the estimated counts shown are stale */
    stale: boolean
    disabled?: boolean
}

export const StrictSwitchConfirm = ({
    result, kind, roleNames, specs, self, appUser, choices, onChangeChoices, running, cancelRunning, onChangeCancelRunning, stale, disabled,
}: Props) => {
    const { settings: { strict_switch: { confirm: L, warning_codes: W }, db_switch: { confirm: LSwitch } } } = useSetupLocale()
    const builtin = kind !== "existing"
    const kindL = L.kinds[kind]
    const ts = result.tile_server

    const accessOf = (schema: string, pgRole: string): StrictSchemaAccess =>
        choices.schemaAccess[schema]?.[pgRole] ?? specs?.find(s => s.pg_role === pgRole)?.access ?? "none"
    const setAccess = (schema: string, pgRole: string, access: StrictSchemaAccess) => onChangeChoices({
        schemaAccess: { ...choices.schemaAccess, [schema]: { ...choices.schemaAccess[schema], [pgRole]: access } },
    })

    const users = result.users_without_role ?? []
    const layers = result.layers_without_role ?? 0
    const schedules = result.schedules_without_role ?? 0
    const estimate = [
        layers > 0 ? L.resave_layers.replace("{total}", String(layers)).replace("{count}", String(result.layers_resavable ?? 0)) : null,
        schedules > 0 ? L.resave_schedules.replace("{total}", String(schedules)).replace("{count}", String(result.schedules_resavable ?? 0)) : null,
    ].filter(v => !!v).join(ListSeparator())
    const hasRunning = !!running && (running.jobs.length > 0 || running.db_sessions > 0)

    return (
        <Stack spacing={2}>
            <Alert severity="info">
                <Typography variant="body2" sx={{ fontWeight: 700 }}>{kindL.title}</Typography>
                <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{kindL.description}</Typography>
                {result.separate && (
                    <Typography variant="body2" style={styles.mono}>
                        {L.separate.replace("{app_user}", result.separate.app_user).replace("{owner_role}", result.separate.owner_role)}
                        {result.separate.tile_owner_role ? L.separate_tile.replace("{tile_owner_role}", result.separate.tile_owner_role) : ""}
                    </Typography>
                )}
            </Alert>

            {result.encryption?.enabled === false && <Alert severity="warning">{L.encryption}</Alert>}
            {(result.warnings ?? []).map(w => (
                <Alert key={w} severity="warning">{(W as Record<string, string>)[w] ?? w}</Alert>
            ))}
            {ts?.current && <Typography variant="body2" color="text.secondary" style={styles.mono}>{L.tile_current.replace("{target}", FormatDbTarget(ts.current))}</Typography>}

            {/* Bundled DB: per-schema privileges and the SQL to run */}
            {builtin && !!result.data_schemas?.length && (
                <Box style={styles.section}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.schemas_title}</Typography>
                    <Typography variant="body2" color="text.secondary">{L.schemas_description}</Typography>
                    <Box sx={{ overflowX: "auto" }}>
                        <Table size="small">
                            <TableHead>
                                <TableRow>
                                    <TableCell />
                                    {roleNames.map(r => <TableCell key={r} style={styles.mono}>{r}</TableCell>)}
                                </TableRow>
                            </TableHead>
                            <TableBody>
                                {result.data_schemas.map(s => (
                                    <TableRow key={s.name}>
                                        <TableCell>
                                            <Typography variant="body2" style={styles.mono}>{s.name}</Typography>
                                            <Typography variant="caption" color="text.secondary">{L.schema_tables.replace("{count}", String(s.tables))}</Typography>
                                            {s.default_target && <Chip size="small" label={L.default_target} sx={{ ml: 1 }} />}
                                        </TableCell>
                                        {roleNames.map(r => (
                                            <TableCell key={r} style={styles.accessCell}>
                                                <TextField
                                                    select
                                                    size="small"
                                                    variant="standard"
                                                    value={accessOf(s.name, r)}
                                                    onChange={e => setAccess(s.name, r, e.target.value as StrictSchemaAccess)}
                                                    disabled={disabled}
                                                    slotProps={{ htmlInput: { "aria-label": `${s.name} ${r}` } }}
                                                >
                                                    {(["read", "write", "none"] as const).map(a => <MenuItem key={a} value={a}>{L.access[a]}</MenuItem>)}
                                                </TextField>
                                            </TableCell>
                                        ))}
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </Box>
                    <Typography variant="body2" color="text.secondary">{L.data_owner.replace("{role}", choices.resave)}</Typography>
                </Box>
            )}
            {builtin && !!result.sql?.length && (
                <Accordion variant="outlined" disableGutters>
                    <AccordionSummary expandIcon={<Icon.Expand />}>
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.sql_title}</Typography>
                    </AccordionSummary>
                    <AccordionDetails>
                        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{L.sql_description}</Typography>
                        <SqlBlock sql={result.sql.map(s => `${s};`).join("\n")} />
                    </AccordionDetails>
                </Accordion>
            )}

            {/* Existing DB: role check and the SQL a DBA runs (same as strict setup; kazamap does not run it) */}
            {!builtin && result.inspect && (
                <Box style={styles.section}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.inspect_title}</Typography>
                    <StrictInspectAlerts result={result.inspect} appUser={appUser} />
                </Box>
            )}

            {/* Your roles (chosen on the input screen) */}
            <Box style={styles.section}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.self_title}</Typography>
                <Typography variant="body2" style={styles.mono}>
                    {L.self_summary.replace("{roles}", self.pg_roles.join(ListSeparator())).replace("{default}", self.default_pg_role)}
                </Typography>
            </Box>

            {/* Other users without roles (none by default) */}
            <Box style={styles.section}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.users_title}</Typography>
                {users.length === 0 ? (
                    <Typography variant="body2" color="text.secondary">{L.users_none}</Typography>
                ) : (
                    <>
                        <Typography variant="body2" color="text.secondary">{L.users_count.replace("{count}", String(users.length))}</Typography>
                        <List dense disablePadding style={styles.users}>
                            {users.map(u => (
                                <ListItem key={u.uid} disableGutters>
                                    <ListItemText primary={u.display_name || u.email || u.uid} secondary={u.display_name ? u.email : undefined} />
                                </ListItem>
                            ))}
                        </List>
                        <TextField
                            select
                            size="small"
                            label={L.others}
                            value={choices.others}
                            onChange={e => onChangeChoices({ others: e.target.value })}
                            disabled={disabled}
                            style={styles.select}
                            // Empty (none) is also shown as a chosen value
                            slotProps={{ inputLabel: { shrink: true }, select: { displayEmpty: true } }}
                        >
                            <MenuItem value="">{L.others_none}</MenuItem>
                            {roleNames.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                        </TextField>
                    </>
                )}
            </Box>

            {/* Layers and scheduled imports without a recorded role. In the bundled case this role also owns the data made in simple mode, so it is chosen even when there are none */}
            <Box style={styles.section}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.resave_title}</Typography>
                {layers + schedules === 0
                    ? <Typography variant="body2" color="text.secondary">{L.resave_none}</Typography>
                    : <Typography variant="body2" color="text.secondary">{L.resave_description}</Typography>}
                {(layers + schedules > 0 || builtin) && (
                    <TextField
                        select
                        size="small"
                        label={L.resave_role}
                        helperText={builtin ? L.resave_role_builtin : undefined}
                        value={choices.resave}
                        onChange={e => onChangeChoices({ resave: e.target.value })}
                        disabled={disabled}
                        style={styles.select}
                    >
                        {roleNames.map(r => <MenuItem key={r} value={r}>{r}</MenuItem>)}
                    </TextField>
                )}
                {estimate && !stale && <Typography variant="body2">{L.resave_estimate.replace("{items}", estimate)}</Typography>}
            </Box>

            <Alert severity="info">{builtin ? L.one_way : L.one_way_existing}</Alert>

            {/* Running jobs (as in db_switch: consent to stop jobs that do not finish in time) */}
            <Box>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{LSwitch.running_title}</Typography>
                <Typography variant="caption" color="text.secondary">{LSwitch.running_hint}</Typography>
                {hasRunning && (
                    <>
                        {running!.jobs.length > 0 && <Typography variant="body2" style={styles.mono}>{LSwitch.running_jobs.replace("{jobs}", running!.jobs.join(ListSeparator()))}</Typography>}
                        {running!.db_sessions > 0 && <Typography variant="body2">{LSwitch.running_sessions.replace("{count}", String(running!.db_sessions))}</Typography>}
                    </>
                )}
                <FormControlLabel
                    control={<Checkbox checked={cancelRunning} onChange={(_e, v) => onChangeCancelRunning(v)} disabled={disabled} />}
                    label={<Typography variant="body2">{LSwitch.cancel_running}</Typography>}
                />
            </Box>
        </Stack>
    )
}
