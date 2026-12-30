import { getDialog } from "@_components/useDialog"
import { useStyleEditorLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Chip, CircularProgress, FormControlLabel, ListItemText, MenuItem, Switch, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from "@mui/material"
import _ from "ansuko"
import type { Draft } from "immer"
import { FindStyleProperty, IsLayerType } from "kazamap-shared/style"
import { useState } from "react"
import { type GeomKind, initialStyle } from "../layer/default_layers"
import { dataExpression, isNumericColumn, modeOf } from "./expressions"
import { SpecTooltip, ValueInput } from "./inputs"
import { useStyleEditorData } from "./layer_data"
import { ClassifyForm } from "./modes"
import { inputKindOf } from "./properties"
import {
    DEFAULT_FALLBACK_HEIGHT, HEATMAP_KINDS, HEIGHT_KINDS, REPRESENTATIONS, type Representation, freshLayers, heatmapLayers, heightOf, mainClassify, mainIndexes,
    isFlat, representationOf, setHeight, setMainColor, singleColorOf,
} from "./representation"
import { type StyleEditorStore, type SubLayer, setProperty } from "./state"

// Header and panel of the representation: at the top of the UI tab a segmented button "Single color | Steps | Categories | Heat" is shown with the current representation selected.
// The panel below changes the often-used things of that representation in place (color, column, palette, number of steps, opacity, width). Per-property fixed | zoom | data is left to the detail view.
// - Single color <-> steps <-> categories only replace the color of the main sublayer (no confirmation; undo restores it). Switching to or from heat, or when there is no main sublayer, rebuilds the set (with confirmation).
// - Steps and categories place the split form with auto (every change builds from statistics and updates the map; on error the map stays as before).
// - Height is an axis separate from the representation, and the panel is shown only for polygon layers. Turning the switch on and choosing a column makes the main polygon a fill-extrusion; turning it off returns it to flat.

/** Number properties shown in the panel (per id of the main sublayer; heatmap is heatmap). */
const BASIC_FIELDS: Record<string, string[]> = {
    fill: ["opacity"],
    outline: ["width"],
    line: ["width"],
    circle: ["radius"],
    heatmap: ["radius", "intensity", "opacity"],
}

const styles = {
    card: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.75rem",
        borderRadius: "12px",
        marginTop: "0.5rem",
    },
    field: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        minHeight: "32px",
    },
    fieldLabel: {
        width: "88px",
        flexShrink: 0,
    },
    // In a narrow drawer (phone width) the heading shrinks (the width where the color sample, opacity and the #rrggbb text field sit side by side)
    fieldInput: {
        flex: 1,
        minWidth: "10rem",
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
} satisfies StyleSet

export const RepresentationPanel = ({ store, kind, color }: { store: StyleEditorStore, kind: GeomKind, color: string }) => {
    const { representation: L } = useStyleEditorLocale()
    const { layers, edit } = store
    const sub = layers as unknown as SubLayer[]
    const detected = representationOf(sub, kind)
    // From pressing steps / categories until painting with statistics (during that time the pressed one is still shown as selected).
    // rebuild: there is no main sublayer (heatmap, or its id was changed), so when painting, the set is rebuilt from the initial set (so that rebuilding and painting are one undo step)
    const [pending, setPending] = useState<{ representation: Representation, rebuild: boolean } | null>(null)
    if (pending && pending.representation === detected) { setPending(null) }
    const shown = pending?.representation ?? detected
    // The steps / categories form is recreated when the color changes outside the panel (undo, detail view, JSON), so that the form's values match the current expression.
    // An expression written from the panel (applied) is dropped after being matched once (when redo returns to the same expression after an undo, the form is recreated). A change outside the panel also clears the pressed marker (so that it does not remain after a statistics error)
    const mainColor = mainClassify(sub, kind).value
    const [applied, setApplied] = useState<unknown>(undefined)
    const [seen, setSeen] = useState({ color: mainColor, version: 0 })
    if (!_.isEqual(seen.color, mainColor)) {
        const mine = applied !== undefined && _.isEqual(mainColor, applied)
        setSeen({ color: mainColor, version: mine ? seen.version : seen.version + 1 })
        setApplied(undefined)
        if (!mine) { setPending(null) }
    }
    const options = REPRESENTATIONS.filter(r => r !== "heatmap" || HEATMAP_KINDS.includes(kind))

    // Whether the set may be rebuilt (confirm if it was changed from the initial style)
    const confirmReplace = async () => _.isEqual(layers, initialStyle(kind, color)) || await getDialog().confirm(L.confirm)
    const replace = async (next: SubLayer[]) => {
        if (!await confirmReplace()) { return false }
        edit(() => next)
        return true
    }
    const choose = async (r: Representation) => {
        if (r === shown) { return }
        if (r === "heatmap") {
            if (await replace(heatmapLayers(kind))) { setPending(null) }
            return
        }
        // If there is no main sublayer (heatmap, or its id was changed), return to the initial set (steps / categories are painted together when painting)
        const rebuild = mainIndexes(sub, kind).length === 0
        if (r === "single") {
            if (rebuild) {
                if (await replace(freshLayers(kind, color))) { setPending(null) }
                return
            }
            setPending(null)
            edit(setMainColor(kind, singleColorOf(sub, kind, color)))
            return
        }
        if (rebuild && !await confirmReplace()) { return }
        setPending({ representation: r, rebuild })
    }

    return (
        <Box sx={{ mb: 1 }}>
            <Typography variant="caption" component="div" sx={{ color: "text.secondary", lineHeight: 2 }}>{L.title}</Typography>
            <ToggleButtonGroup
                exclusive
                fullWidth
                size="small"
                value={shown}
                onChange={(_e, v: Representation | null) => { if (v) { void choose(v) } }}
                aria-label={L.title}
            >
                {options.map(r => (
                    <Tooltip key={r} title={L.hints[r]} describeChild>
                        <ToggleButton value={r} sx={{ py: 0.5, px: 0.5, width: "auto", flex: "1 0 auto", whiteSpace: "nowrap" }}>{L[r]}</ToggleButton>
                    </Tooltip>
                ))}
            </ToggleButtonGroup>
            <Box style={styles.card} sx={{ bgcolor: "surface.low" }}>
                {shown === null && <Alert severity="info" sx={{ py: 0 }}>{L.custom}</Alert>}
                {shown === "single" && <SingleColor store={store} kind={kind} />}
                {(shown === "breaks" || shown === "categories") && (
                    <ClassifyCard key={`${shown}:${seen.version}`} store={store} kind={kind} color={color} representation={shown} fresh={detected !== shown} rebuild={!!pending?.rebuild} onApplied={setApplied} />
                )}
                {shown !== null && <BasicFields store={store} kind={kind} heatmap={shown === "heatmap"} />}
            </Box>
            {HEIGHT_KINDS.includes(kind) && shown !== "heatmap" && mainIndexes(sub, kind).length > 0 && <HeightCard store={store} kind={kind} />}
        </Box>
    )
}

/** Single color (written to all main sublayers at once). */
const SingleColor = ({ store, kind }: { store: StyleEditorStore, kind: GeomKind }) => {
    const { representation: L } = useStyleEditorLocale()
    const sub = store.layers as unknown as SubLayer[]
    const first = sub[mainIndexes(sub, kind)[0]]
    const type = first && IsLayerType(first.type) ? first.type : null
    const prop = type ? FindStyleProperty(type, "color") : undefined
    if (!first || !prop) { return null }
    return (
        <Box style={styles.field}>
            <SpecTooltip property={prop}>
                <Typography variant="body2" style={styles.fieldLabel}>{L.color}</Typography>
            </SpecTooltip>
            <Box style={styles.fieldInput}>
                <ValueInput kind="color" def={prop.def} value={first.color} onChange={(v, coalesce) => { if (typeof v === "string") { store.edit(setMainColor(kind, v), coalesce ? "representation:color" : null) } }} />
            </Box>
        </Box>
    )
}

/** Steps / categories: the split form (auto). With fresh it paints once when opened (switched from a single color or another representation). */
const ClassifyCard = ({ store, kind, color, representation, fresh, rebuild, onApplied }: {
    store: StyleEditorStore
    kind: GeomKind
    color: string
    representation: "breaks" | "categories"
    fresh: boolean
    /** When painting, rebuild from the initial set (there is no main sublayer). */
    rebuild: boolean
    /** The expression written from the panel (to tell it from changes made outside the panel). */
    onApplied: (color: unknown) => void
}) => {
    const { representation: L } = useStyleEditorLocale()
    const sub = store.layers as unknown as SubLayer[]
    // Start from the expression and split at the time of opening (when switched, the previous representation's expression is not carried over)
    const [current] = useState(() => fresh ? { value: undefined, ramp: null, saved: undefined } : mainClassify(sub, kind))
    return (
        <>
            <ClassifyForm
                ramp={current.ramp}
                saved={current.saved}
                kind="color"
                def={undefined}
                value={current.value}
                interpolated
                methods={representation === "breaks" ? ["quantile", "equal", "jenks"] : ["unique"]}
                auto
                applyOnMount={fresh}
                onApply={(ramp, _stats, meta) => {
                    const expression = dataExpression(ramp)
                    onApplied(expression)
                    const paint = setMainColor(kind, expression, meta)
                    store.edit(rebuild ? () => { const next = freshLayers(kind, color); paint(next as Draft<SubLayer[]>); return next } : paint)
                }}
            />
            <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.undo_hint}</Typography>
        </>
    )
}

/** Opacity, width and size (per main sublayer; if not a fixed value, a chip "Edit in detail"). */
const BasicFields = ({ store, kind, heatmap }: { store: StyleEditorStore, kind: GeomKind, heatmap: boolean }) => {
    const { representation: L } = useStyleEditorLocale()
    const sub = store.layers as unknown as SubLayer[]
    const indexes = heatmap ? sub.flatMap((l, i) => l.type === "heatmap" ? [i] : []) : mainIndexes(sub, kind)
    const fields = indexes.flatMap(i => (BASIC_FIELDS[sub[i].id] ?? []).map(key => ({ index: i, key })))
    return (
        <>
            {fields.map(({ index, key }) => {
                const layer = sub[index]
                const prop = IsLayerType(layer.type) ? FindStyleProperty(layer.type, key) : undefined
                if (!prop) { return null }
                const value = layer[key]
                const mode = modeOf(value)
                const label = L.fields[`${layer.id}:${key}` as keyof typeof L.fields] ?? key
                return (
                    <Box key={`${index}:${key}`} style={styles.field}>
                        <SpecTooltip property={prop}>
                            <Typography variant="body2" style={styles.fieldLabel}>{label}</Typography>
                        </SpecTooltip>
                        <Box style={styles.fieldInput}>
                            {mode === "fixed"
                                ? <ValueInput kind={inputKindOf(prop.def)} def={prop.def} value={value} onChange={(v, coalesce) => store.edit(setProperty(index, key, v), coalesce ? `${index}:${key}` : null)} />
                                : <Tooltip title={L.in_details}><Chip size="small" variant="outlined" label={mode === "zoom" ? L.zoom : L.expression} /></Tooltip>}
                        </Box>
                    </Box>
                )
            })}
        </>
    )
}

/** Tightens the input (the same as the split form in modes.tsx). */
const fieldSx = { "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }
/** Value used to show a height expression made in the detail view (whose column cannot be read) in the select (a form that does not collide with column names). */
const CUSTOM_HEIGHT = "kazamap:custom"

/** Order of height column candidates: columns whose name contains height (such as measuredHeight) come first. If there is exactly one such column, it is chosen when extruding. */
/** Whether a column name looks like height (the English height, and a word of the screen language; representation.height.column_word in the locale file). */
const isHeightName = (name: string, word: string) => {
    const n = name.toLowerCase()
    return n.includes("height") || (!!word && n.includes(word.toLowerCase()))
}

/**
 * Height: the "extrude by height" switch, the height column, and the default height for features without a column value.
 * When the switch is turned on, if exactly one column looks like height it is extruded at once; otherwise it waits for a column to be chosen (flat in the meantime).
 * Turning it off returns to flat. It looks up the list before extrusion in the undo history and restores the fill-only properties that were dropped, a hand-set opacity and the outline visibility.
 */
const HeightCard = ({ store, kind }: { store: StyleEditorStore, kind: GeomKind }) => {
    const { representation: { height: L, expression }, data: LD } = useStyleEditorLocale()
    const data = useStyleEditorData()
    const sub = store.layers as unknown as SubLayer[]
    const current = heightOf(sub, kind)
    const [choosing, setChoosing] = useState(false)
    if (choosing && current !== null) { setChoosing(false) }
    const numeric = (data?.columns ?? []).filter(isNumericColumn)
    const heightLike = numeric.filter(c => isHeightName(c.name, L.column_word))
    const columns = [...heightLike, ...numeric.filter(c => !isHeightName(c.name, L.column_word))]
    const fallback = current?.fallback ?? DEFAULT_FALLBACK_HEIGHT
    const on = current !== null || choosing

    const toggle = (next: boolean) => {
        if (next) {
            if (heightLike.length === 1) { store.edit(setHeight(kind, heightLike[0].name, fallback)) } else { setChoosing(true) }
            return
        }
        setChoosing(false)
        if (current === null) { return }
        // From the list before extrusion (the undo history or the saved list), restore the dropped properties and the values changed by extrusion
        const before = store.findPast(l => isFlat(l, kind))
        store.edit(setHeight(kind, null, DEFAULT_FALLBACK_HEIGHT, before))
    }
    // An expression made in the detail view (whose column cannot be read) shows "expression" (not selectable), and choosing a column rebuilds it. Empty before choosing
    const value = current === null ? "" : current.column ?? CUSTOM_HEIGHT
    return (
        <Box style={styles.card} sx={{ bgcolor: "surface.low" }}>
            <FormControlLabel
                control={<Switch size="small" checked={on} onChange={(_e, v) => toggle(v)} />}
                label={<Typography variant="body2">{L.on}</Typography>}
            />
            {current !== null && current.column === null && <Alert severity="info" sx={{ py: 0 }}>{L.custom}</Alert>}
            {on && (data?.columnsLoading
                ? <CircularProgress size={16} aria-label={LD.loading} />
                : data?.columnsFailed
                    ? <Alert severity="error" sx={{ py: 0 }}>{LD.columns_failed}</Alert>
                    : columns.length === 0
                        ? <Alert severity="info" sx={{ py: 0 }}>{LD.no_columns}</Alert>
                        : (
                            <TextField
                                select
                                size="small"
                                label={L.column}
                                value={value}
                                onChange={e => store.edit(setHeight(kind, e.target.value, fallback))}
                                sx={fieldSx}
                            >
                                {value === CUSTOM_HEIGHT && <MenuItem dense disabled value={CUSTOM_HEIGHT}>{expression}</MenuItem>}
                                {columns.map(c => (
                                    <MenuItem key={c.name} dense value={c.name}>
                                        <ListItemText primary={c.name} secondary={c.type} slotProps={{ secondary: { sx: { fontSize: "0.6875rem" } } }} sx={{ my: 0 }} />
                                    </MenuItem>
                                ))}
                            </TextField>
                        ))}
            {current?.column && (
                <Tooltip title={L.fallback_hint} describeChild>
                    <TextField
                        size="small"
                        type="number"
                        label={L.fallback}
                        value={fallback}
                        onChange={e => {
                            const v = Number(e.target.value)
                            if (Number.isFinite(v) && v >= 0) { store.edit(setHeight(kind, current.column, v), "representation:height_fallback") }
                        }}
                        slotProps={{ htmlInput: { min: 0, step: 1 } }}
                        sx={fieldSx}
                    />
                </Tooltip>
            )}
            {current !== null && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.tilt_hint}</Typography>}
        </Box>
    )
}
