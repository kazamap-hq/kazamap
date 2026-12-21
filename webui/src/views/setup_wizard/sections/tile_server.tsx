import { HelpAdornment, HelpTip } from "@_components/help_tip"
import { GuideRefLink } from "@_components/guide"
import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, CircularProgress, Divider, TextField, ToggleButton, ToggleButtonGroup, Typography } from "@mui/material"
import _ from "ansuko"
import { IsPublicSchema, IsReservedSchemaName } from "kazamap-shared/setup/owner_role"
import type { AnyObject } from "kazamap-shared/types"
import { useCallback, useState } from "react"
import DbConnectionFields, { HasDbConnectionFields } from "./db_connection"
import type { SectionFormProps } from "./types"

// Form of the tile server (tile_server). The method (put it in the same DB as the API (default) / put it in a separate DB), the connection fields of the separate DB (DbConnectionFields), the schema and the tile URL.
// When tile_server is empty, the API's db is reused (BuildSetupConfigs of the API). The values of a separate DB go into tile_server.db.
// The tile URL is stored in app.tile_server_endpoint, but for the user it is about the tile server, so it is shown here

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "1.25rem",
    },
    group: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    row: {
        display: "flex",
        gap: "0.75rem",
        flexWrap: "wrap",
        alignItems: "center",
    },
} satisfies StyleSet

/** Default schema of tile-server (the default of TILE_SERVER_SYSTEM_SCHEMA of the API; the value can change with the API's environment variable, so it is only used as a placeholder) */
const DEFAULT_TILE_SCHEMA = "kazamap_tile"

type TestState =
    | { state: "running", key: string }
    | { state: "done", key: string, status: true | string }
    | { state: "error", key: string, message: string }

const connectionKey = (v: AnyObject) => JSON.stringify(_.pick(v, ["host", "port", "database", "user", "password", "su_user", "su_password", "ssl"]))

const TileServerForm = ({ value, onChange, onReplace, onGenerated, values, onChangeOther, memory }: SectionFormProps) => {

    const LSetup = useSetupLocale()
    const { customize: { tile_server: L, db: DL }, progress: { status: statusLabels, error_fallback } } = LSetup
    const { PostFirst } = UseApiManager()

    const db = value.db as AnyObject | undefined
    const separate = !!db
    // Values from before returning to the same DB (restored when switched again; same way of writing as the auth form)
    const last = (memory.tileServer ??= {}) as { db?: AnyObject }
    const [showErrors, setShowErrors] = useState(false)
    const [test, setTest] = useState<TestState>()
    const current = db && test?.key === connectionKey(db) ? test : undefined

    const onChangeMethod = (next: "same" | "separate" | null) => {
        if (!next || (next === "separate") === separate) { return }
        if (next === "separate") {
            onChange({ db: last.db ?? { host: "", port: 5432, database: "", su_user: "", su_password: "", user: "", password: "" } })
        } else {
            last.db = db
            onReplace(_.omit(value, ["db"]))
        }
        setShowErrors(false)
        setTest(undefined)
    }

    const onChangeDb = useCallback((patch: AnyObject) => onChange({ db: { ...db, ...patch } }), [db, onChange])

    const onTest = useCallback(async () => {
        if (!db || !HasDbConnectionFields(db)) { setShowErrors(true); return }
        const k = connectionKey(db)
        setTest({ state: "running", key: k })
        try {
            const r = await PostFirst<{ status: true | string, user_will_be_created?: boolean }>("setup/valid_db", db)
            // Unlike the API's db, tile-server does not create an app user (same judgment as CheckTileServerConfig of the API)
            const status = r?.status === true && r.user_will_be_created ? "TILE_SERVER_DB_USER_MISSING" : r?.status ?? "system_error"
            setTest({ state: "done", key: k, status })
        } catch (e) {
            setTest({ state: "error", key: k, message: String((e as Error)?.message ?? e) })
        }
    }, [db, PostFirst])

    const statusText = (code: string) => (statusLabels as AnyObject<string>)[code] ?? error_fallback
    const apiDb = values.db
    const endpoint = String(values.app?.tile_server_endpoint ?? "")

    return (
        <Box style={styles.root}>
            {/* The explanation of the method is in the "?" (the guide for a separate DB is in "Details" of the "?") */}
            <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
                <ToggleButtonGroup size="small" exclusive value={separate ? "separate" : "same"} onChange={(_e, v) => onChangeMethod(v)}>
                    <ToggleButton value="same">{L.method.same}</ToggleButton>
                    <ToggleButton value="separate">{L.method.separate}</ToggleButton>
                </ToggleButtonGroup>
                {separate
                    ? <HelpTip id="settings.tile_server_external" label={L.method.separate} text={L.separate_description} />
                    : <HelpTip id="settings.tile_server" label={L.method.same} text={L.same_summary.replace("{target}", `${apiDb?.host ?? ""}/${apiDb?.database ?? ""}`).replace("{schema}", DEFAULT_TILE_SCHEMA)} />}
            </Box>

            {separate && (
                <>

                    <DbConnectionFields value={db} onChange={onChangeDb} onGenerated={p => onGenerated?.(`db.${p}`)} showErrors={showErrors} />

                    <Box style={styles.group}>
                        <Box style={styles.row}>
                            <Button
                                variant="outlined"
                                startIcon={current?.state === "running" ? <CircularProgress size={16} /> : <Icon.TestConnection />}
                                onClick={onTest}
                                disabled={current?.state === "running"}
                            >
                                {current?.state === "running" ? DL.test.running : DL.test.button}
                            </Button>
                            {current?.state === "done" && (current.status === true
                                ? <Typography variant="body2" color="success.main" sx={{ display: "flex", alignItems: "center", gap: 0.5 }}><Icon.Success fontSize="small" />{DL.test.ok}</Typography>
                                : <Typography variant="body2" color="error" sx={{ display: "flex", alignItems: "center", gap: 0.5, whiteSpace: "pre-line" }}><Icon.Error fontSize="small" />{statusText(current.status)}</Typography>)}
                            {current?.state === "done" && current.status !== true && <GuideRefLink code={current.status} />}
                        </Box>
                        {showErrors && !HasDbConnectionFields(db) && <Typography variant="caption" color="error">{DL.test.required}</Typography>}
                        {current?.state === "error" && <Alert severity="warning">{DL.test.request_failed.replace("{message}", current.message)}</Alert>}
                    </Box>

                    <TextField
                        size="small"
                        label={L.schema.label}
                        value={db.system_schema ?? ""}
                        placeholder={DEFAULT_TILE_SCHEMA}
                        // When empty, the default of tile-server (TILE_SERVER_SYSTEM_SCHEMA) applies
                        onChange={e => e.target.value === "" ? onChange({ db: _.omit(db, ["system_schema"]) }) : onChangeDb({ system_schema: e.target.value })}
                        error={IsPublicSchema(db.system_schema) || IsReservedSchemaName(db.system_schema)}
                        helperText={IsPublicSchema(db.system_schema) ? DL.schema.public_not_allowed : IsReservedSchemaName(db.system_schema) ? DL.schema.reserved_not_allowed : L.schema.hint}
                        slotProps={{ inputLabel: { shrink: true }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                    />
                </>
            )}

            <Divider />

            <TextField
                size="small"
                label={L.endpoint.label}
                value={endpoint}
                onChange={e => onChangeOther("app", { tile_server_endpoint: e.target.value })}
                error={!_.trim(endpoint)}
                helperText={!_.trim(endpoint) ? L.endpoint.required : undefined}
                slotProps={{ input: { endAdornment: <HelpAdornment id="settings.tile_server" label={L.endpoint.label} text={L.endpoint.hint} /> } }}
            />
        </Box>
    )
}

export default TileServerForm
