import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Checkbox, FormControlLabel, Typography } from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { SimpleDataSchemaSql, WillGrantSimpleDataSchema } from "kazamap-shared/setup/simple_data_schema"
import { STRICT_DATA_SCHEMA } from "kazamap-shared/setup/create_roles"
import { IsSeparatedUser } from "kazamap-shared/setup/owner_role"
import { IsStrictDb, SqlBlock } from "./db_strict"

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
} satisfies StyleSet

/**
 * In simple mode with an app user separated on an existing DB: whether to create a schema for data and grant USAGE and CREATE to the app user (default on).
 * This touches the user's DB, so the SQL to run is shown for the user to choose (if turned off, the user grants it themselves). For the bundled DB the API runs it without asking (not shown)
 */
export default function DataSchemaGrantField({ value, onReplace }: { value: AnyObject, onReplace: (v: AnyObject) => void }) {

    const { customize: { db: { data_schema: L } } } = useSetupLocale()

    if (!IsSeparatedUser(value) || IsStrictDb(value)) { return null }
    const on = WillGrantSimpleDataSchema(value, false)
    const user = String(value.user ?? "") || "<user>"
    const adminUser = String(value.su_user ?? "") || "<su_user>"

    return (
        <Box style={styles.root}>
            <FormControlLabel
                control={<Checkbox checked={on} onChange={(_e, checked) => onReplace(checked ? _.omit(value, ["grant_data_schema"]) : { ...value, grant_data_schema: false })} />}
                label={L.label.replace("{schema}", STRICT_DATA_SCHEMA)}
            />
            {on
                ? (
                    <>
                        <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>
                            {L.on_hint.replace("{schema}", STRICT_DATA_SCHEMA).replace("{user}", user)}
                        </Typography>
                        <SqlBlock sql={SimpleDataSchemaSql({ user, adminUser }).map(s => `${s};`).join("\n")} />
                    </>
                )
                : <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>{L.off_notice.replace("{user}", user)}</Alert>}
        </Box>
    )
}
