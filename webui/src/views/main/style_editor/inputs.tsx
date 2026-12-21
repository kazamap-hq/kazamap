import { useStyleEditorLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box, MenuItem, Slider, Switch, TextField, Tooltip } from "@mui/material"
import { evaluate } from "@humanwhocodes/momoa"
import _ from "ansuko"
import { Color } from "kazamap-shared/style"
import { type ReactNode, useState } from "react"
import { numberText } from "./expressions"
import { parseJson5, unquoteKeys } from "./json5"
import { type InputKind, docOf } from "./properties"
import { useRafCallback } from "./state"
import { colorString, rgbaOf } from "./color_value"

// Input components of the style editor for the "fixed" mode. A component is chosen from the spec type (inputKindOf in properties.ts).
// Clearing a value returns it to the spec default (the default is shown as the input's placeholder). Rows (heading and mode switch) are in property_row.tsx.

/** Spec definition the component looks at (one property of latest). */
export interface SpecDef {
    type?: string
    doc?: string
    default?: unknown
    minimum?: number
    maximum?: number
    /** Choices of an enum. */
    values?: Record<string, { doc?: string }>
    /** Element type and length of an array. */
    value?: string
    length?: number
    /** What can be written as an expression (interpolated: can be interpolated; parameters: zoom / feature, etc.). */
    expression?: { interpolated?: boolean, parameters?: string[] }
    /** Data-driven etc. (whether to show the data mode). */
    "property-type"?: string
}

/** Property passed to a row (a StyleProperty, or a key directly under the layer such as minzoom shaped the same way). */
export interface RowProperty {
    /** Key of the kazamap format (the heading). */
    key: string
    /** Official name in the spec (shown on hover). */
    spec: string
    def: SpecDef | undefined
}

/** Changes the value. With coalesce, consecutive changes are merged into one change (typing, dragging). */
export type ChangeValue = (value: unknown, coalesce?: boolean) => void

const styles = {
    // In a narrow drawer (phone width) the heading shrinks first (truncated with an ellipsis; the name can be read in the tooltip)
    label: {
        width: "112px",
        flexShrink: 1,
        minWidth: "3rem",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        cursor: "help",
    },
    swatch: {
        width: "28px",
        height: "28px",
        padding: 0,
        border: "none",
        background: "none",
        cursor: "pointer",
        flexShrink: 0,
    },
    tooltipSpec: {
        fontFamily: "monospace",
        fontWeight: 600,
    },
} satisfies StyleSet

const inputSx = { "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }
const monoSx = { "& .MuiInputBase-input": { py: 0.5, fontSize: "0.75rem", fontFamily: "monospace" } }

type Parsed<T> = { ok: true, value: T } | { ok: false }

/**
 * Text of an input (keeps a half-typed value). When the value changes from outside (undo, JSON tab), it is rewritten only if it differs from the value the current text represents.
 */
const useTextValue = <T,>(value: T, format: (v: T) => string, parse: (s: string) => Parsed<T>) => {
    const [text, setText] = useState(() => format(value))
    const [seen, setSeen] = useState(value)
    if (seen !== value) {
        setSeen(value)
        const p = parse(text)
        if (!p.ok || !_.isEqual(p.value, value)) { setText(format(value)) }
    }
    return [text, setText] as const
}

// ------------------------------------------------------------------ Components

const parseJson = (s: string): Parsed<unknown> => {
    if (!s.trim()) { return { ok: true, value: undefined } }
    try {
        return { ok: true, value: evaluate(parseJson5(s)) as unknown }
    } catch {
        return { ok: false }
    }
}

/** Small JSON field (for expressions and spec types that have no component). JSON5 like the JSON tab (keys unquoted). Emptying it removes the value. */
export const JsonInput = ({ value, onChange, placeholder }: { value: unknown, onChange: ChangeValue, placeholder?: string }) => {
    const L = useStyleEditorLocale()
    const [text, setText] = useTextValue(value, v => v === undefined ? "" : unquoteKeys(JSON.stringify(v)), parseJson)
    const parsed = parseJson(text)
    return (
        <TextField
            size="small"
            fullWidth
            multiline
            maxRows={6}
            value={text}
            placeholder={placeholder}
            error={!parsed.ok}
            helperText={parsed.ok ? undefined : L.json_invalid}
            onChange={e => {
                setText(e.target.value)
                const p = parseJson(e.target.value)
                if (p.ok) { onChange(p.value, true) }
            }}
            sx={monoSx}
        />
    )
}

const parseNumber = (s: string): Parsed<number | undefined> => {
    if (!s.trim()) { return { ok: true, value: undefined } }
    const n = Number(s)
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false }
}

/** Number (with a slider too if the spec has a minimum and maximum; the slider is throttled with requestAnimationFrame). */
const NumberInput = ({ def, value, onChange }: { def: SpecDef | undefined, value: number | undefined, onChange: ChangeValue }) => {
    const [text, setText] = useTextValue(value, v => v === undefined ? "" : numberText(v), parseNumber)
    const [dragging, setDragging] = useState<number | null>(null)
    const raf = useRafCallback((v: number) => onChange(v, true))
    const min = def?.minimum
    const max = def?.maximum
    const ranged = min !== undefined && max !== undefined
    const step = ranged ? (max - min <= 1 ? 0.01 : max - min <= 24 ? 0.1 : 1) : 0.5
    const fallback = typeof def?.default === "number" ? def.default : min ?? 0
    return (
        <>
            {ranged && (
                <Slider
                    size="small"
                    min={min}
                    max={max}
                    step={step}
                    value={dragging ?? value ?? fallback}
                    onChange={(_e, v) => { setDragging(v); raf.call(v) }}
                    onChangeCommitted={() => { raf.flush(); setDragging(null) }}
                    // With neither a value nor a default (maxzoom, etc.) the thumb position means nothing, so it is shown faintly
                    sx={{ flex: 1, minWidth: 0, mx: 0.5, opacity: value === undefined && dragging === null && def?.default === undefined ? 0.35 : 1 }}
                />
            )}
            <TextField
                size="small"
                type="number"
                value={dragging !== null ? String(dragging) : text}
                placeholder={def?.default !== undefined ? String(def.default) : undefined}
                error={!parseNumber(text).ok}
                onChange={e => {
                    setText(e.target.value)
                    const p = parseNumber(e.target.value)
                    if (p.ok) { onChange(p.value, true) }
                }}
                // A number shown in exponent notation becomes the plain number on focus (so that it can be selected and copied); it goes back to the short form on blur
                onFocus={() => { if (value !== undefined && text === numberText(value)) { setText(String(value)) } }}
                onBlur={() => {
                    const p = parseNumber(text)
                    if (p.ok && p.value !== undefined) { setText(numberText(p.value)) }
                }}
                slotProps={{ htmlInput: { min, max, step } }}
                sx={{ ...inputSx, width: ranged ? 84 : "100%" }}
            />
        </>
    )
}

const parseColor = (s: string): Parsed<string | undefined> =>
    !s.trim() ? { ok: true, value: undefined } : Color.parse(s.trim()) ? { ok: true, value: s.trim() } : { ok: false }

/** Color (with alpha: picker, opacity slider and a CSS color input). */
const ColorInput = ({ def, value, onChange }: { def: SpecDef | undefined, value: string | undefined, onChange: ChangeValue }) => {
    const L = useStyleEditorLocale()
    const [text, setText] = useTextValue(value, v => v ?? "", parseColor)
    // With neither a value nor a default (the outline-color of fill becomes the fill color), it is shown faintly so that it does not look black
    const unknown = !rgbaOf(value) && !rgbaOf(def?.default)
    const shown = rgbaOf(value) ?? rgbaOf(def?.default) ?? [0, 0, 0, 1]
    const [r, g, b, a] = shown
    const raf = useRafCallback((v: string) => onChange(v, true))
    const [dragAlpha, setDragAlpha] = useState<number | null>(null)
    return (
        <>
            <Tooltip title={L.color_pick}>
                <input
                    type="color"
                    aria-label={L.color_pick}
                    value={colorString([r, g, b], 1)}
                    onChange={e => {
                        const c = rgbaOf(e.target.value)
                        if (c) { raf.call(colorString(c, a)) }
                    }}
                    onBlur={raf.flush}
                    style={{ ...styles.swatch, opacity: unknown ? 0.25 : Math.max(0.15, a) }}
                />
            </Tooltip>
            <Tooltip title={L.color_alpha}>
                <Slider
                    size="small"
                    min={0}
                    max={1}
                    step={0.01}
                    value={dragAlpha ?? a}
                    aria-label={L.color_alpha}
                    onChange={(_e, v) => { setDragAlpha(v); raf.call(colorString([r, g, b], v)) }}
                    onChangeCommitted={() => { raf.flush(); setDragAlpha(null) }}
                    // In a narrow drawer (phone width) it shrinks before the color text field
                    sx={{ width: 56, flexShrink: 1, minWidth: 24, mx: 0.5 }}
                />
            </Tooltip>
            <TextField
                size="small"
                value={text}
                placeholder={typeof def?.default === "string" ? def.default : undefined}
                error={!parseColor(text).ok}
                onChange={e => {
                    setText(e.target.value)
                    const p = parseColor(e.target.value)
                    if (p.ok) { onChange(p.value, true) }
                }}
                // Keep a width at which #rrggbbaa can be read (if squeezed, the value is not visible)
                sx={{ ...monoSx, flex: 1, minWidth: "5.5rem" }}
            />
        </>
    )
}

const parseNumbers = (length: number | undefined) => (s: string): Parsed<number[] | undefined> => {
    if (!s.trim()) { return { ok: true, value: undefined } }
    const values = s.split(/[,\s]+/).filter(Boolean).map(Number)
    return values.every(Number.isFinite) && (length === undefined || values.length === length) ? { ok: true, value: values } : { ok: false }
}

/** List of numbers (comma separated; line-dasharray, translate, etc.). */
const NumbersInput = ({ def, value, onChange }: { def: SpecDef | undefined, value: number[] | undefined, onChange: ChangeValue }) => {
    const L = useStyleEditorLocale()
    const length = def?.length
    const parse = parseNumbers(length)
    const [text, setText] = useTextValue(value, v => v?.join(", ") ?? "", parse)
    const ok = parse(text).ok
    return (
        <TextField
            size="small"
            fullWidth
            value={text}
            placeholder={Array.isArray(def?.default) ? (def.default as number[]).join(", ") : undefined}
            error={!ok}
            helperText={ok ? undefined : length ? L.numbers_invalid_length.replace("{n}", String(length)) : L.numbers_invalid}
            onChange={e => {
                setText(e.target.value)
                const p = parse(e.target.value)
                if (p.ok) { onChange(p.value, true) }
            }}
            sx={monoSx}
        />
    )
}

const StringInput = ({ def, value, onChange }: { def: SpecDef | undefined, value: string | undefined, onChange: ChangeValue }) => (
    <TextField
        size="small"
        fullWidth
        value={value ?? ""}
        placeholder={typeof def?.default === "string" ? def.default : undefined}
        onChange={e => onChange(e.target.value === "" ? undefined : e.target.value, true)}
        sx={inputSx}
    />
)

const EnumInput = ({ def, value, onChange }: { def: SpecDef | undefined, value: string | undefined, onChange: ChangeValue }) => {
    const values = Object.entries(def?.values ?? {})
    return (
        <TextField
            select
            size="small"
            fullWidth
            value={value ?? (typeof def?.default === "string" ? def.default : "")}
            onChange={e => onChange(e.target.value)}
            sx={inputSx}
        >
            {values.map(([v, d]) => (
                <MenuItem key={v} value={v} dense title={d.doc}>{v}</MenuItem>
            ))}
        </TextField>
    )
}

const BooleanInput = ({ def, value, onChange }: { def: SpecDef | undefined, value: boolean | undefined, onChange: ChangeValue }) => (
    <Switch size="small" checked={value ?? def?.default === true} onChange={e => onChange(e.target.checked)} />
)

/** Component per spec type (a JSON field if the value type does not match). */
export const ValueInput = ({ kind, def, value, onChange }: { kind: InputKind, def: SpecDef | undefined, value: unknown, onChange: ChangeValue }) => {
    const unset = value === undefined
    switch (kind) {
        case "color":
            if (unset || typeof value === "string") { return <ColorInput def={def} value={value as string | undefined} onChange={onChange} /> }
            break
        case "number":
            if (unset || typeof value === "number") { return <NumberInput def={def} value={value as number | undefined} onChange={onChange} /> }
            break
        case "enum":
            if (unset || typeof value === "string") { return <EnumInput def={def} value={value as string | undefined} onChange={onChange} /> }
            break
        case "boolean":
            if (unset || typeof value === "boolean") { return <BooleanInput def={def} value={value as boolean | undefined} onChange={onChange} /> }
            break
        case "string":
            if (unset || typeof value === "string") { return <StringInput def={def} value={value as string | undefined} onChange={onChange} /> }
            break
        case "numbers":
            if (unset || (Array.isArray(value) && value.every(v => typeof v === "number"))) {
                return <NumbersInput def={def} value={value as number[] | undefined} onChange={onChange} />
            }
            break
    }
    return <JsonInput value={value} onChange={onChange} placeholder={def?.default !== undefined ? JSON.stringify(def.default) : undefined} />
}

/** Heading hover: the official spec name and description (the spec vocabulary is not hidden). */
export const SpecTooltip = ({ property, children }: { property: RowProperty, children: ReactNode }) => (
    <Tooltip
        placement="left"
        title={
            <Box>
                <Box style={styles.tooltipSpec}>{property.spec}</Box>
                {docOf(property.def) && <Box sx={{ mt: 0.5 }}>{docOf(property.def)}</Box>}
            </Box>
        }
    >
        <Box component="span" style={styles.label}>{children}</Box>
    </Tooltip>
)
