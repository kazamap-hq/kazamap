import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Accordion, AccordionDetails, AccordionSummary, Box, CircularProgress, Typography } from "@mui/material"
import _ from "ansuko"
import { CreateRolesSql, IsCreatableRoleName, type CreateRoleSpec } from "kazamap-shared/setup/create_roles"
import type { AnyObject } from "kazamap-shared/types"
import type { InspectDbResult } from "kazamap-shared/types/setup"
import { useEffect, useState } from "react"
import { IsStrictDb, SqlBlock, StrictInspectAlerts, TileDbForInspect } from "./db_strict"
import type { SectionId } from "./types"

// Below the db card of the review screen: the SQL run in strict mode (bundled DB) / the missing GRANTs (existing DB).
// For the bundled DB it is CreateRolesSql of shared as is (passwords masked). For an existing DB it is strict of POST /setup/inspect_db (same as "Check connection" of the db form)

/** Masked password (in the form of an SQL literal) */
const MASKED_PASSWORD = "'********'"

const StrictReviewSql = ({ value, values }: { value: AnyObject, values: Record<SectionId, AnyObject> }) => {
    if (!IsStrictDb(value)) { return null }
    return _.isArray(value.create_roles) ? <BuiltinSql value={value} /> : <ExternalGrants value={value} values={values} />
}

export default StrictReviewSql

/** Bundled DB: the SQL the setup runs as the admin user (the bundled DB is PostgreSQL 17, so the PG17 form) */
const BuiltinSql = ({ value }: { value: AnyObject }) => {
    const { review: { strict: L } } = useSetupLocale()
    const specs = (value.create_roles as CreateRoleSpec[]).filter(s => IsCreatableRoleName(s?.pg_role))
    const sql = CreateRolesSql(specs, { user: String(value.user ?? ""), adminUser: String(value.su_user ?? ""), pg16: true, pg17: true }, () => MASKED_PASSWORD)
        .map(s => `${s.sql};`).join("\n")
    return (
        <Accordion variant="outlined" disableGutters defaultExpanded sx={{ mt: 1.5 }}>
            <AccordionSummary expandIcon={<Icon.Expand />}>
                <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.builtin_title}</Typography>
            </AccordionSummary>
            <AccordionDetails>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1, whiteSpace: "pre-line" }}>{L.builtin_description}</Typography>
                <SqlBlock sql={sql} />
            </AccordionDetails>
        </Accordion>
    )
}

type InspectState = { key: string, result?: InspectDbResult, error?: string }

/** Existing DB: the missing GRANTs (kazamap does not run them) */
const ExternalGrants = ({ value, values }: { value: AnyObject, values: Record<SectionId, AnyObject> }) => {
    const { review: { strict: L }, progress: { status: statusLabels } } = useSetupLocale()
    const { PostFirst } = UseApiManager()
    const tileDb = TileDbForInspect(values)
    const body = { ...value, ...(tileDb ? { tile_db: tileDb } : {}) }
    const key = JSON.stringify(body)
    const [state, setState] = useState<InspectState>()

    useEffect(() => {
        let stale = false
        PostFirst<{ status: true | string } & InspectDbResult>("setup/inspect_db", JSON.parse(key))
            .then(r => { if (!stale) { setState(r?.status === true ? { key, result: r } : { key, error: String(r?.status ?? "system_error") }) } })
            .catch(e => { if (!stale) { setState({ key, error: String((e as Error)?.message ?? e) }) } })
        return () => { stale = true }
    }, [key, PostFirst])

    const current = state?.key === key ? state : undefined
    return (
        <Accordion variant="outlined" disableGutters defaultExpanded sx={{ mt: 1.5 }}>
            <AccordionSummary expandIcon={<Icon.Expand />}>
                <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.external_title}</Typography>
            </AccordionSummary>
            <AccordionDetails>
                {!current ? (
                    <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                        <CircularProgress size={16} />
                        <Typography variant="body2" color="text.secondary">{L.checking}</Typography>
                    </Box>
                ) : current.result?.strict ? (
                    <StrictInspectAlerts result={current.result.strict} appUser={String(value.user ?? "")} />
                ) : (
                    <Typography variant="body2" color="warning.main">{L.check_failed.replace("{reason}", (statusLabels as Record<string, string>)[current.error ?? ""] ?? current.error ?? "-")}</Typography>
                )}
            </AccordionDetails>
        </Accordion>
    )
}
