import { useState } from "react"
import { Alert, Box, Collapse, FormControlLabel, Link, Radio, RadioGroup, Stack, Typography } from "@mui/material"
import { useSetupLocale } from "@_src/locales/helper"
import { ERROR_REPORT_DEFAULT_ENDPOINT, ERROR_REPORT_SEND_MODES, type ErrorReportSendMode } from "kazamap-shared/types/error_report"
import type { SectionFormProps } from "./types"

// Error report (error_report in app.yaml). No default value is set: in setup the user must choose off or users (cannot proceed before choosing).
// The destination (endpoint) and retention (retention_days) are not in the form (written in the YAML tab; the destination only shows the current value)

/** Sample of what is sent (the shape of the report; the values are examples, and only comment is inserted in the screen language) */
const SAMPLE = {
    schema: 1,
    version: { build: "0.4.2" },
    source: "webui",
    kind: "TypeError",
    message: "Cannot read properties of undefined (reading '‹s›')",
    stack: [{ fn: "TableGrid", file: "assets/index-3f2aB9c1.js", line: 1, col: 48211 }],
    route: "/table/:uid",
    env: { browser: "Chrome 141", os: "Windows", pg: "17", postgis: "3.5", auth: "oidc", mode: "simple" },
    comment: "",
    install: "5c1e0a9b7d2f4e81",
}

/** Chooses off or users (used by the form and by the recommended card of the choice screen). The sample is opened to view. brief does not show the explanation of how it is sent (the form puts it in the "?" of the heading) */
export const ErrorReportChoice = ({ value, onChange, dense = false, brief = false }: { value?: unknown, onChange: (send: ErrorReportSendMode) => void, dense?: boolean, brief?: boolean }) => {
    const L = useSetupLocale().customize.error_report
    const [sample, setSample] = useState(false)
    return (
        <Stack spacing={dense ? 0.5 : 1}>
            <RadioGroup value={ERROR_REPORT_SEND_MODES.includes(value as ErrorReportSendMode) ? value : ""} onChange={e => onChange(e.target.value as ErrorReportSendMode)}>
                {ERROR_REPORT_SEND_MODES.map(mode => (
                    <FormControlLabel key={mode} value={mode} control={<Radio size="small" />} sx={{ alignItems: "flex-start", mb: brief ? 0 : 0.5 }} label={
                        <Box sx={{ pt: 0.75 }}>
                            <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.modes[mode].title}</Typography>
                            {!brief && <Typography variant="caption" color="text.secondary">{L.modes[mode].description}</Typography>}
                        </Box>
                    } />
                ))}
            </RadioGroup>
            <Link component="button" type="button" variant="body2" onClick={() => setSample(v => !v)} sx={{ alignSelf: "flex-start" }}>
                {sample ? L.sample_hide : L.sample_show}
            </Link>
            <Collapse in={sample}>
                <Stack spacing={1}>
                    <Typography variant="caption" color="text.secondary">{L.sample_intro}</Typography>
                    <Box component="pre" sx={{ m: 0, p: 1.5, fontSize: 12, borderRadius: 1, bgcolor: "action.hover", overflow: "auto", maxHeight: 280 }}>
                        {JSON.stringify({ ...SAMPLE, comment: L.sample_comment }, null, 2)}
                    </Box>
                    <Typography variant="caption" color="text.secondary">{L.not_sent}</Typography>
                </Stack>
            </Collapse>
        </Stack>
    )
}

const ErrorReportForm = ({ value, onChange }: SectionFormProps) => {
    const L = useSetupLocale().customize.error_report
    const endpoint = typeof value.endpoint === "string" && value.endpoint ? value.endpoint : ERROR_REPORT_DEFAULT_ENDPOINT
    return (
        <Stack spacing={2}>
            {/* The explanation and how it is sent are in the "?" of the heading (help in sections/index.ts) */}
            <ErrorReportChoice brief value={value.send} onChange={send => onChange({ send })} />
            {value.send === "users" && (
                <Alert severity="info">
                    {L.endpoint.replace("{endpoint}", endpoint)}
                    {endpoint === ERROR_REPORT_DEFAULT_ENDPOINT && <Box component="span" sx={{ display: "block" }}>{L.endpoint_not_open}</Box>}
                </Alert>
            )}
        </Stack>
    )
}

export default ErrorReportForm
