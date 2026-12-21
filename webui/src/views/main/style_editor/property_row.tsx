import { useStyleEditorLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Chip, IconButton, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from "@mui/material"
import type { StyleIssue } from "kazamap-shared/style"
import { useState } from "react"
import { type PropertyMode, firstOutput, modeOf, parseData, parseZoom, zoomExpression } from "./expressions"
import { type ChangeValue, JsonInput, type RowProperty, type SpecDef, SpecTooltip, ValueInput } from "./inputs"
import { FontInput, TextFieldInput } from "./label_inputs"
import { DataEditor, type OutputKind, ZoomEditor } from "./modes"
import { inputKindOf, labelInputOf } from "./properties"
import type { ClassifyMeta } from "./state"

// One property row: the heading (hover shows the official spec name and description), a switch at the right for the three modes (fixed | zoom | data), and reset to default.
// An expression that fits none of the modes is edited with the "expression" chip and the small JSON field. Problems are shown in red.
// The label's text-field (a column or text) and text-font (distributed fonts) use dedicated components (label_inputs.tsx; expressions they cannot handle become the ordinary "expression").

const styles = {
    row: {
        display: "flex",
        flexDirection: "column",
        gap: "0.125rem",
        padding: "0.25rem 0",
    },
    head: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        minHeight: "32px",
    },
    // In a narrow drawer (phone width) the heading shrinks (the width where the color sample, opacity and the #rrggbb text field sit side by side)
    input: {
        flex: 1,
        minWidth: "10rem",
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
    modes: {
        display: "flex",
        justifyContent: "flex-end",
    },
} satisfies StyleSet

type SwitchMode = Exclude<PropertyMode, "expression">

/** Modes that can be chosen (from the spec's expression definition; only those whose output is a color or a number. Others are fixed and expression). */
const modesOf = (def: SpecDef | undefined, kind: string): SwitchMode[] => {
    if (!["color", "number"].includes(kind)) { return [] }
    const parameters = def?.expression?.parameters ?? []
    return [
        "fixed",
        ...(def?.expression?.interpolated && parameters.includes("zoom") ? ["zoom" as const] : []),
        ...(parameters.includes("feature") && def?.["property-type"] === "data-driven" ? ["data" as const] : []),
    ]
}

/** Starting value when switching from fixed (the fixed value, the first output of an expression, or the spec default). */
const startValue = (value: unknown, def: SpecDef | undefined, kind: OutputKind): string | number => {
    const v = typeof value === "string" || typeof value === "number" ? value : firstOutput(value)
    if (v !== undefined) { return v }
    if (typeof def?.default === "string" || typeof def?.default === "number") { return def.default }
    return kind === "color" ? "#3b82f6" : def?.minimum ?? 1
}

/** Starting stops of the zoom mode (z10 -> z16; the number is tripled so that a change is visible, kept within the spec range). */
const startZoom = (v: string | number, def: SpecDef | undefined) => {
    if (typeof v !== "number") { return zoomExpression({ interpolation: { type: "linear" }, stops: [[10, v], [16, v]] }) }
    const clamp = (n: number) => Math.min(def?.maximum ?? Infinity, Math.max(def?.minimum ?? -Infinity, n))
    const high = clamp(v === 0 ? 1 : v * 3)
    // If it cannot be tripled at the upper limit (such as opacity 1), the start is 1/3 and the current value is at z16 (the sum v + 1 used to exceed the spec range)
    if (high === v) { return zoomExpression({ interpolation: { type: "linear" }, stops: [[10, clamp(v / 3)], [16, v]] }) }
    return zoomExpression({ interpolation: { type: "linear" }, stops: [[10, v], [16, high]] })
}

export const PropertyRow = ({ property, value, onChange, issues, classify, onClassify }: {
    property: RowProperty
    value: unknown
    onChange: ChangeValue
    issues: readonly StyleIssue[]
    /** Remembered split of the data mode (metadata). */
    classify?: ClassifyMeta
    /** Puts the expression built from statistics together with the split in the data mode (without it, only the expression goes through onChange). */
    onClassify?: (value: unknown, meta: ClassifyMeta) => void
}) => {
    const L = useStyleEditorLocale()
    const kind = inputKindOf(property.def)
    const modes = modesOf(property.def, kind)
    const detected = modeOf(value)
    // In the data mode the value does not change until statistics are fetched and an expression is built (so the form is kept open)
    const [wantData, setWantData] = useState(false)
    const mode: PropertyMode = wantData && detected !== "data" ? "data" : detected
    if (wantData && detected === "data") { setWantData(false) }
    const outputKind = kind as OutputKind

    const switchTo = (next: SwitchMode) => {
        if (next === mode) { return }
        setWantData(next === "data")
        if (next === "fixed") {
            onChange(detected === "fixed" ? value : firstOutput(value))
        } else if (next === "zoom") {
            onChange(startZoom(startValue(value, property.def, outputKind), property.def))
        }
    }

    const zoom = mode === "zoom" ? parseZoom(value) : null
    const data = mode === "data" ? parseData(value) : null
    const label = labelInputOf(property.spec, value)
    const expression = mode === "expression" && !label
    return (
        <Box style={styles.row}>
            <Box style={styles.head}>
                <SpecTooltip property={property}>
                    <Typography variant="body2" component="span" sx={{ color: issues.length ? "error.main" : value === undefined ? "text.secondary" : "text.primary" }}>
                        {property.key}
                    </Typography>
                </SpecTooltip>
                <Box style={styles.input}>
                    {expression && <Tooltip title={L.expression_hint}><Chip size="small" variant="outlined" color="secondary" label={L.expression} /></Tooltip>}
                    {label === "text-field" && <TextFieldInput value={value} onChange={onChange} />}
                    {label === "text-font" && <FontInput value={value} onChange={onChange} />}
                    {!label && mode === "fixed" && kind !== "json" && <ValueInput kind={kind} def={property.def} value={value} onChange={onChange} />}
                    {!label && mode !== "fixed" && <Box sx={{ flex: 1 }} />}
                    {modes.length > 1 && mode !== "fixed" && (
                        <ModeSwitch modes={modes} mode={mode} onChange={switchTo} />
                    )}
                </Box>
                <Tooltip title={L.reset}>
                    <span>
                        <IconButton size="small" aria-label={L.reset} disabled={value === undefined && !wantData} onClick={() => { setWantData(false); onChange(undefined) }}>
                            <Icon.Reset fontSize="inherit" />
                        </IconButton>
                    </span>
                </Tooltip>
            </Box>
            {/* In the fixed mode the component wants the width, so the switch goes at the right end below the component */}
            {modes.length > 1 && mode === "fixed" && (
                <Box style={styles.modes}><ModeSwitch modes={modes} mode={mode} onChange={switchTo} /></Box>
            )}
            {zoom && <ZoomEditor ramp={zoom} kind={outputKind} def={property.def} onChange={onChange} />}
            {mode === "data" && (
                <DataEditor
                    key={data ? "ramp" : "new"}
                    ramp={data}
                    saved={classify}
                    kind={outputKind}
                    def={property.def}
                    value={value}
                    onChange={onChange}
                    onClassify={onClassify ?? (v => onChange(v))}
                />
            )}
            {!label && (expression || kind === "json") && (
                <JsonInput value={value} onChange={onChange} placeholder={property.def?.default !== undefined ? JSON.stringify(property.def.default) : undefined} />
            )}
            {issues.map((i, n) => (
                <Typography key={n} variant="caption" sx={{ color: "error.main", wordBreak: "break-word" }}>{i.message}</Typography>
            ))}
        </Box>
    )
}

/** Switch fixed | zoom | data (none is selected for an expression). */
const ModeSwitch = ({ modes, mode, onChange }: { modes: SwitchMode[], mode: PropertyMode, onChange: (m: SwitchMode) => void }) => {
    const { modes: L } = useStyleEditorLocale()
    return (
        <ToggleButtonGroup
            size="small"
            exclusive
            value={mode === "expression" ? null : mode}
            onChange={(_e, v: SwitchMode | null) => { if (v && modes.includes(v)) { onChange(v) } }}
            sx={{ flexShrink: 0, "& .MuiToggleButton-root": { py: 0, px: 0.75, fontSize: "0.6875rem", textTransform: "none", lineHeight: 1.8 } }}
        >
            {modes.map(m => (
                <Tooltip key={m} title={L.hints[m]}>
                    <ToggleButton value={m}>{L[m]}</ToggleButton>
                </Tooltip>
            ))}
        </ToggleButtonGroup>
    )
}
