import { HelpTip } from "@_components/help_tip"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, Typography } from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { IsSecretMark } from "kazamap-shared/setup/secrets"
import { useState } from "react"
import { DbSwitchDialog } from "./db_switch"
import { StrictSwitchDialog } from "./strict_switch"

// db of system settings. Shown read only, since it does not go through the usual Save.
// Connection changes (password rotation, moving to another DB) have their own flow: "Change connection" opens a dialog (db_switch.tsx).
// In simple mode, "Switch to strict mode" is shown too (strict_switch.tsx). It is one way, so it is not shown in strict mode.

const styles = {
    grid: {
        display: "grid",
        gridTemplateColumns: "minmax(8rem, max-content) 1fr",
        columnGap: "1.5rem",
        rowGap: "0.5rem",
        alignItems: "baseline",
    },
    value: {
        fontFamily: "monospace",
        wordBreak: "break-all",
    },
} satisfies StyleSet

/** Fields to show (missing ones are skipped). Secrets only show "set" */
const FIELDS = ["host", "port", "database", "user", "password", "su_user", "system_schema", "system_prefix", "system_role", "ssl", "roles"] as const

export const DbReadOnlyView = ({ value }: { value: AnyObject }) => {
    const { settings: { db: L, db_switch: LSwitch, strict_switch: LStrict } } = useSetupLocale()
    const [switching, setSwitching] = useState(false)
    const [strictSwitching, setStrictSwitching] = useState(false)
    const strict = value.sql_mode === "strict"

    const display = (k: (typeof FIELDS)[number]): string | undefined => {
        const v = value[k]
        if (_.isNil(v) || v === "") { return ["password", "ssl"].includes(k) ? L.unset : undefined }
        if (k === "roles") { return _.isPlainObject(v) ? L.roles_count.replace("{count}", String(_.size(v))) : undefined }
        if (k === "ssl") { return v === false ? L.unset : L.set }
        if (IsSecretMark(v)) { return L.set }
        return typeof v === "string" ? v : JSON.stringify(v)
    }

    return (
        <>
            {/* When to use the button is explained in the "?" help */}
            <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
                <Button size="small" variant="outlined" startIcon={<Icon.Swap />} onClick={() => setSwitching(true)}>
                    {LSwitch.button}
                </Button>
                <HelpTip id="settings.db" label={LSwitch.button} text={L.readonly} />
                {!strict && (
                    <Button size="small" variant="outlined" startIcon={<Icon.Security />} onClick={() => setStrictSwitching(true)} sx={{ ml: 1 }}>
                        {LStrict.button}
                    </Button>
                )}
            </Box>
            <Box style={styles.grid}>
                {FIELDS.map(k => {
                    const v = display(k)
                    return v === undefined ? null : (
                        <Box key={k} sx={{ display: "contents" }}>
                            <Typography variant="body2" color="text.secondary">{L.fields[k]}</Typography>
                            <Typography variant="body2" style={styles.value}>{v}</Typography>
                        </Box>
                    )
                })}
            </Box>
            {/* Rebuilt from the current values on every open (input is dropped on close, so typed secrets are not kept) */}
            {switching && <DbSwitchDialog open current={value} onClose={() => setSwitching(false)} />}
            {strictSwitching && <StrictSwitchDialog open current={value} onClose={() => setStrictSwitching(false)} />}
        </>
    )
}
