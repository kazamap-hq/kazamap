import { useLocaleKey, useStyleEditorLocale } from "@_src/locales/helper"
import { ListSubheader, MenuItem, TextField, ToggleButton, ToggleButtonGroup, Tooltip } from "@mui/material"
import { DefaultFontFor, ServedFonts } from "kazamap-shared/types/map"
import { useState } from "react"
import { useMapSettings } from "../map/utils"
import { type ChangeValue, ValueInput } from "./inputs"
import { defaultableColumns } from "./expressions"
import { columnOf, fontOf } from "./properties"
import { useStyleEditorData } from "./layer_data"

// Input components for labels (symbol): text-field is a column or fixed text; text-font is chosen from the distributed fonts.
// Values the components cannot handle (other expressions, font expressions) are shown by the row as the ordinary "expression" JSON field (labelInputOf in properties.ts returns null).

const selectSx = { "& .MuiSelect-select": { py: 0.5, fontSize: "0.8125rem" } }

/** text-field: a switch between column | text, and a column select or a text input. */
export const TextFieldInput = ({ value, onChange }: { value: unknown, onChange: ChangeValue }) => {
    const { label: L } = useStyleEditorLocale()
    const data = useStyleEditorData()
    const column = columnOf(value)
    // Stay in text mode when it is empty in text mode (right after removing the column)
    const [textMode, setTextMode] = useState(() => typeof value === "string")
    const mode = column !== null ? "column" : textMode || typeof value === "string" ? "text" : "column"
    const columns = data?.columns ?? []
    return (
        <>
            {mode === "column"
                ? (
                    <TextField
                        select
                        size="small"
                        fullWidth
                        value={column ?? ""}
                        onChange={e => onChange(["get", e.target.value])}
                        slotProps={{ select: { displayEmpty: true } }}
                        sx={selectSx}
                    >
                        <MenuItem value="" disabled dense>{L.choose_column}</MenuItem>
                        {/* If the current value is not in the tile columns (the column was renamed), it is still shown as the selected value */}
                        {column !== null && !columns.some(c => c.name === column) && <MenuItem value={column} dense>{column}</MenuItem>}
                        {columns.map(c => <MenuItem key={c.name} value={c.name} dense>{c.name}</MenuItem>)}
                    </TextField>
                )
                : <ValueInput kind="string" def={undefined} value={typeof value === "string" ? value : undefined} onChange={onChange} />}
            <ToggleButtonGroup
                size="small"
                exclusive
                value={mode}
                onChange={(_e, v: "column" | "text" | null) => {
                    if (!v || v === mode) { return }
                    setTextMode(v === "text")
                    const first = defaultableColumns(columns)[0]
                    onChange(v === "text" ? "" : first ? ["get", first.name] : undefined)
                }}
                sx={{ flexShrink: 0, "& .MuiToggleButton-root": { py: 0, px: 0.75, fontSize: "0.6875rem", textTransform: "none", lineHeight: 1.8 } }}
            >
                {(["column", "text"] as const).map(m => (
                    <Tooltip key={m} title={L.hints[m]}>
                        <ToggleButton value={m}>{L[m]}</ToggleButton>
                    </Tooltip>
                ))}
            </ToggleButtonGroup>
        </>
    )
}

/** text-font: the distributed fonts (GET /system/map fonts; weight variants are listed per font). If empty, the default font is used. */
export const FontInput = ({ value, onChange }: { value: unknown, onChange: ChangeValue }) => {
    const { label: L } = useStyleEditorLocale()
    const locale = useLocaleKey()
    const settings = useMapSettings().data
    const font = fontOf(value)
    const fallback = DefaultFontFor(settings, locale)
    const served = ServedFonts(settings)
    const labelOf = (labels: Record<string, string>) => labels[locale] ?? labels.en_US ?? Object.values(labels)[0]
    return (
        <TextField
            select
            size="small"
            fullWidth
            value={font ?? ""}
            onChange={e => onChange(e.target.value ? [e.target.value] : undefined)}
            slotProps={{ select: { displayEmpty: true } }}
            sx={selectSx}
        >
            <MenuItem value="" dense sx={{ color: "text.secondary" }}>
                {fallback ? L.font_default.replace("{font}", fallback) : L.no_fonts}
            </MenuItem>
            {font !== null && !served.includes(font) && (
                <MenuItem value={font} dense sx={{ color: "error.main" }}>{L.font_not_served.replace("{font}", font)}</MenuItem>
            )}
            {(settings?.fonts ?? []).flatMap(def => [
                <ListSubheader key={`h:${def.id}`} sx={{ lineHeight: "28px", fontSize: "0.75rem" }}>{labelOf(def.label)}</ListSubheader>,
                ...def.fonts.map(f => <MenuItem key={`${def.id}:${f}`} value={f} dense>{f}</MenuItem>),
            ])}
        </TextField>
    )
}
