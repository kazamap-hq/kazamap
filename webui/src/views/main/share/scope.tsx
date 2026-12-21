import { useShareLocale } from "@_src/locales/helper"
import { ToggleButton, ToggleButtonGroup } from "@mui/material"
import type { Scope } from "./scope_filter"

// "Saved / Shared" toggle for the lists. Shows one of the two lists. Shared stays clickable when empty (the list says nothing is shared yet,
// so users learn the feature exists).
// The layer list also has All first (withAll: saved and shared; for admins other users' layers too). Labels are short since there are three.

export const ShareScopeToggle = ({ kind, value, onChange, withAll = false, tour }: {
    kind: "map" | "layer"
    value: Scope
    onChange: (scope: Scope) => void
    /** Puts All first */
    withAll?: boolean
    /** Tutorial anchor (data-tour) */
    tour?: string
}) => {
    const L = useShareLocale().scope[kind]
    return (
        <ToggleButtonGroup
            size="small"
            exclusive
            fullWidth
            data-tour={tour}
            value={value}
            onChange={(_e, v: Scope | null) => { if (v) { onChange(v) } }}
            sx={{ "& .MuiToggleButton-root": { py: 0.5, px: 1.25, fontSize: "0.8125rem" } }}
        >
            {withAll && <ToggleButton value="all">{L.all}</ToggleButton>}
            <ToggleButton value="mine">{L.mine}</ToggleButton>
            <ToggleButton value="shared">{L.shared}</ToggleButton>
        </ToggleButtonGroup>
    )
}
