import { useSettingsLocale } from "@_src/locales/helper"
import { DismissHint, HintDismissed, HintsEnabled, useHintsVersion, type HintKind } from "@_src/manager/hints"
import { Alert, Button, type AlertProps } from "@mui/material"
import { useState, type ReactNode } from "react"

// Guidance that is not shown every time. kind: "hint" is a usage hint; "constraint" explains a limit or specification.
// Each kind can be hidden in settings. "Do not show again" hides that id on this device for good.
// Do not use this for results of operations, errors or security warnings; use a plain <Alert> for those.
type Props = {
    kind: HintKind
    /** Key of the dismissed record (unique across screens; changing it shows the hint again). */
    id: string
    severity?: Exclude<AlertProps["severity"], "error">
    children: ReactNode
    sx?: AlertProps["sx"]
}

export const Hint = ({ kind, id, severity = "info", children, sx }: Props) => {
    useHintsVersion()
    const L = useSettingsLocale()
    const [closed, setClosed] = useState(false)
    if (!HintsEnabled(kind) || HintDismissed(kind, id) || closed) { return null }
    return (
        <Alert
            severity={severity}
            sx={{ py: 0, ...sx }}
            onClose={() => setClosed(true)}
            action={<Button size="small" color="inherit" onClick={() => DismissHint(kind, id)}>{L.hints.dismiss}</Button>}
        >
            {children}
        </Alert>
    )
}
