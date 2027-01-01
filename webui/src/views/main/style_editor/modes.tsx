import { useStyleEditorLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, IconButton, ListItemText, MenuItem, Stack, TextField, Tooltip, Typography } from "@mui/material"
import {
    LAYER_STATS_MAX_CATEGORIES, LAYER_STATS_MAX_CLASSES, LAYER_STATS_MIN_CLASSES, type LayerColumn, type LayerStatsMethod, type LayerStatsResult,
} from "kazamap-shared/types/layers"
import _ from "ansuko"
import { useEffect, useRef, useState } from "react"
import {
    type DataRamp, type ZoomRamp, dataExpression, defaultableColumns, isCategoryColumn, isNumericColumn, numberRange, numberText, rampFromStats, useFormatNumber, valueAtZoom, zoomExpression,
} from "./expressions"
import { type ChangeValue, type SpecDef, ValueInput } from "./inputs"
import { LayerStatsError, useStyleEditorData } from "./layer_data"
import { BREAK_PALETTES, CATEGORY_PALETTES, OTHER_COLOR, type Palette, paletteById, paletteColors } from "./palettes"
import { ZOOM_MAX } from "./properties"
import type { ClassifyMeta } from "./state"

// Zoom and data modes of a property row. Reading and writing expressions is in expressions.ts; statistics come from layer_data.ts (POST /layers/:uid/stats).

/** Output types the mode components handle (color or number; other types have only the fixed mode and expression). */
export type OutputKind = "color" | "number"

const styles = {
    box: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        padding: "0.375rem 0.5rem",
        borderRadius: "4px",
        marginTop: "0.125rem",
    },
    stop: {
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
    },
    stopKey: {
        width: "72px",
        flexShrink: 0,
    },
    stopValue: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
    caseLabel: {
        width: "96px",
        flexShrink: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    track: {
        position: "relative",
        height: "18px",
        margin: "0.25rem 0.375rem",
    },
    trackLine: {
        position: "absolute",
        insetInline: 0,
        top: "8px",
        height: "2px",
        borderRadius: "1px",
    },
    trackStop: {
        position: "absolute",
        top: "4px",
        width: "10px",
        height: "10px",
        marginInlineStart: "-5px",
        borderRadius: "50%",
    },
    trackNow: {
        position: "absolute",
        top: 0,
        width: "2px",
        height: "18px",
        marginInlineStart: "-1px",
    },
    swatches: {
        display: "flex",
        height: "10px",
        flex: 1,
        minWidth: "60px",
        borderRadius: "2px",
        overflow: "hidden",
    },
} satisfies StyleSet

const fieldSx = { "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }
const NUMBER_DEF: SpecDef = { type: "number" }

/** Palette sample (the choices and the chosen one). */
export const PaletteSwatch = ({ palette, n = 5, reverse = false }: { palette: Palette, n?: number, reverse?: boolean }) => (
    <Box component="span" style={styles.swatches}>
        {paletteColors(palette, n, reverse).map((c, i) => <Box key={i} component="span" sx={{ flex: 1, bgcolor: c }} />)}
    </Box>
)

// ------------------------------------------------------------------ Zoom

/** Scale of zoom (the stops and the current zoom). */
const ZoomTrack = ({ ramp, zoom }: { ramp: ZoomRamp, zoom: number | null }) => {
    const at = (z: number) => `${Math.max(0, Math.min(ZOOM_MAX, z)) / ZOOM_MAX * 100}%`
    return (
        <Box style={styles.track}>
            <Box style={styles.trackLine} sx={{ bgcolor: "divider" }} />
            {ramp.stops.map(([z], i) => <Box key={i} style={{ ...styles.trackStop, insetInlineStart: at(z) }} sx={{ bgcolor: "primary.main" }} />)}
            {zoom !== null && <Box style={{ ...styles.trackNow, insetInlineStart: at(zoom) }} sx={{ bgcolor: "warning.main" }} />}
        </Box>
    )
}

/** Zoom mode: editing stops (zoom -> value), the interpolation type, and the scale of the current zoom. */
export const ZoomEditor = ({ ramp, kind, def, onChange }: { ramp: ZoomRamp, kind: OutputKind, def: SpecDef | undefined, onChange: ChangeValue }) => {
    const { zoom: L } = useStyleEditorLocale()
    const formatNumber = useFormatNumber()
    const data = useStyleEditorData()
    const zoom = data?.zoom ?? null
    const set = (next: ZoomRamp, coalesce = true) => onChange(zoomExpression(next), coalesce)
    const setStop = (i: number, stop: [number, string | number]) => set({ ...ramp, stops: ramp.stops.map((s, k) => k === i ? stop : s) })
    // Stops must be ascending, so a new one is inserted at its position in the list
    const addAt = (z: number) => {
        const rounded = Math.round(z * 10) / 10
        if (ramp.stops.some(([s]) => s === rounded)) { return }
        // An interpolated number is rounded to 2 decimals (so that long decimals do not appear in the input)
        const v = valueAtZoom(ramp, rounded)
        const stops = [...ramp.stops, [rounded, typeof v === "number" ? Math.round(v * 100) / 100 : v] as [number, string | number]].sort((a, b) => a[0] - b[0])
        set({ ...ramp, stops }, false)
    }
    const last = ramp.stops.at(-1)?.[0] ?? 0
    const exponential = ramp.interpolation.type === "exponential" ? ramp.interpolation.base : null
    return (
        <Box style={styles.box} sx={{ bgcolor: "action.hover" }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                <TextField
                    select
                    size="small"
                    label={L.interpolation}
                    value={ramp.interpolation.type}
                    onChange={e => set({ ...ramp, interpolation: e.target.value === "exponential" ? { type: "exponential", base: 1.5 } : { type: "linear" } }, false)}
                    sx={{ ...fieldSx, flex: 1 }}
                >
                    <MenuItem dense value="linear">{L.linear}</MenuItem>
                    <MenuItem dense value="exponential">{L.exponential}</MenuItem>
                </TextField>
                {exponential !== null && (
                    <Box sx={{ width: 84 }}>
                        <ValueInput kind="number" def={NUMBER_DEF} value={exponential} onChange={v => { if (typeof v === "number" && v > 0) { set({ ...ramp, interpolation: { type: "exponential", base: v } }) } }} />
                    </Box>
                )}
            </Stack>
            <ZoomTrack ramp={ramp} zoom={zoom} />
            {zoom !== null && (
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {L.current.replace("{z}", zoom.toFixed(1)).replace("{v}", (() => {
                        const v = valueAtZoom(ramp, zoom)
                        return typeof v === "number" ? formatNumber(v) : v
                    })())}
                </Typography>
            )}
            {ramp.stops.map(([z, v], i) => (
                <Box key={i} style={styles.stop}>
                    <Tooltip title={L.zoom}>
                        <Box style={styles.stopKey}>
                            <ValueInput kind="number" def={NUMBER_DEF} value={z} onChange={nz => { if (typeof nz === "number") { setStop(i, [nz, v]) } }} />
                        </Box>
                    </Tooltip>
                    <Box style={styles.stopValue}>
                        <ValueInput kind={kind} def={def} value={v} onChange={nv => { if (typeof nv === "string" || typeof nv === "number") { setStop(i, [z, nv]) } }} />
                    </Box>
                    <Tooltip title={L.remove}>
                        <span>
                            <IconButton size="small" aria-label={L.remove} disabled={ramp.stops.length <= 1} onClick={() => set({ ...ramp, stops: ramp.stops.filter((_s, k) => k !== i) }, false)}>
                                <Icon.Remove fontSize="inherit" />
                            </IconButton>
                        </span>
                    </Tooltip>
                </Box>
            ))}
            <Stack direction="row" spacing={1}>
                <Button size="small" startIcon={<Icon.Add fontSize="small" />} onClick={() => addAt(Math.min(ZOOM_MAX, last + 2))} sx={{ textTransform: "none" }}>{L.add}</Button>
                {zoom !== null && (
                    <Button size="small" startIcon={<Icon.Add fontSize="small" />} onClick={() => addAt(zoom)} sx={{ textTransform: "none" }}>
                        {L.add_current.replace("{z}", zoom.toFixed(1))}
                    </Button>
                )}
            </Stack>
        </Box>
    )
}

// ------------------------------------------------------------------ Data

const BREAK_METHODS: LayerStatsMethod[] = ["quantile", "equal", "jenks"]

/** Heading of a step (step: below x / a to b / x or more; interpolate: the value; match: the label). */
const useClassLabels = () => {
    const { data: L } = useStyleEditorLocale()
    const formatNumber = useFormatNumber()
    return (ramp: DataRamp): string[] => {
        if (ramp.shape === "match") { return ramp.cases.map(([label]) => String(label)) }
        if (ramp.shape === "interpolate") { return ramp.stops.map(([b]) => formatNumber(b)) }
        const b = ramp.stops.map(([x]) => formatNumber(x))
        if (b.length === 0) { return [L.all] }
        return [L.below.replace("{b}", b[0]), ...b.slice(1).map((x, i) => L.between.replace("{a}", b[i]).replace("{b}", x)), L.above.replace("{a}", b.at(-1)!)]
    }
}

/** Initial split (from the current expression and the remembered split; without them, quantiles for a numeric column and categories otherwise). */
interface Form {
    column: string
    method: LayerStatsMethod
    classes: number
    palette: string
    reverse: boolean
    from: number
    to: number
    continuous: boolean
    output: OutputKind
}

const initialForm = (
    ramp: DataRamp | null, saved: ClassifyMeta | undefined, columns: LayerColumn[], value: unknown, kind: OutputKind, def: SpecDef | undefined, allowed: LayerStatsMethod[],
): Form => {
    // If only categories can be chosen (the starting flow's "Categories"), choose a string column first
    const categoriesOnly = !allowed.some(m => BREAK_METHODS.includes(m))
    const candidates = defaultableColumns(columns)
    const column = columns.find(c => c.name === ramp?.column)
        ?? (categoriesOnly ? candidates.find(c => c.kind === "string") : candidates.find(isNumericColumn))
        ?? candidates[0]
    const numeric = !!column && isNumericColumn(column)
    // The remembered split is used only if it matches the form of the current expression (not if the expression was rewritten in JSON)
    const savedMethod = ramp && saved && (ramp.shape === "match") === (saved.method === "unique") ? saved.method : undefined
    const method: LayerStatsMethod = savedMethod ?? (ramp ? (ramp.shape === "match" ? "unique" : "quantile") : numeric ? "quantile" : "unique")
    const palettes = method === "unique" ? CATEGORY_PALETTES : BREAK_PALETTES
    const count = ramp ? (ramp.shape === "match" ? ramp.cases.length : ramp.shape === "step" ? ramp.stops.length + 1 : ramp.stops.length) : 5
    // Range of numeric outputs: from the current value (or the default / minimum) up to 4 times that (up to the upper limit if there is one)
    const base = typeof value === "number" ? value : typeof def?.default === "number" ? def.default : def?.minimum ?? 1
    const to = def?.maximum !== undefined ? Math.min(def.maximum, base > 0 ? base * 4 : def.maximum) : base > 0 ? base * 4 : 10
    return {
        column: column?.name ?? "",
        method,
        classes: Math.max(method === "unique" ? 1 : LAYER_STATS_MIN_CLASSES, Math.min(method === "unique" ? LAYER_STATS_MAX_CATEGORIES : LAYER_STATS_MAX_CLASSES, count)),
        palette: (savedMethod && palettes.find(p => p.id === saved?.palette) || palettes[0]).id,
        reverse: !!savedMethod && saved?.reverse === true,
        from: base,
        to,
        continuous: ramp?.shape === "interpolate",
        output: kind,
    }
}


/** Text of a statistics error. */
const useStatsErrorText = () => {
    const { data: L } = useStyleEditorLocale()
    return (e: unknown) => {
        const reason = e instanceof LayerStatsError ? e.reason : "load_failed"
        return reason in L.errors ? L.errors[reason as keyof typeof L.errors] : L.errors.load_failed
    }
}

/**
 * Form of the split (column, method, number of steps, palette / number range). Gets statistics, builds an expression and passes it to onApply (shared by the data mode and the starting flow).
 * - interpolated: a property that can be interpolated (smooth, that is interpolate, can be chosen)
 * - methods: the methods that can be chosen ("Steps" of the starting flow has only numeric methods, "Categories" only unique)
 */
type ClassifyFormProps = {
    ramp: DataRamp | null
    /** The remembered split (metadata of the sublayer; classifyOf in state.ts). */
    saved?: ClassifyMeta
    kind: OutputKind
    def: SpecDef | undefined
    value: unknown
    interpolated: boolean
    methods?: LayerStatsMethod[]
    /** meta is the split to remember (what cannot be known from the expression). */
    onApply: (ramp: DataRamp, stats: LayerStatsResult, meta: ClassifyMeta) => void
    applyLabel?: string
    /**
     * Does not show an apply button and applies on every change (the representation panel). Statistics are refetched only when the column, method or number of steps changes;
     * palette, reverse and smooth are rebuilt from the previous statistics. On error nothing is applied (the map stays as before). With applyOnMount it also applies once when opened.
     */
    auto?: boolean
    applyOnMount?: boolean
}

/** Delay from a change to applying (merges typing of the number of steps). */
const AUTO_APPLY_MS = 300

export const ClassifyForm = (props: ClassifyFormProps) => {
    const { data: L } = useStyleEditorLocale()
    const data = useStyleEditorData()
    const allowed = props.methods ?? [...BREAK_METHODS, "unique"]
    const allColumns = (data?.columns ?? []).filter(c => c.kind !== "other")
    // If only numeric methods can be chosen, only numeric columns; if only categories, only columns that can be categories (excluding float)
    const columns = !allowed.includes("unique") ? allColumns.filter(isNumericColumn)
        : !allowed.some(m => BREAK_METHODS.includes(m)) ? allColumns.filter(isCategoryColumn)
            : allColumns
    if (!data) { return null }
    if (data.columnsLoading) { return <CircularProgress size={16} aria-label={L.loading} /> }
    if (data.columnsFailed) { return <Alert severity="error" sx={{ py: 0 }}>{L.columns_failed}</Alert> }
    if (columns.length === 0) { return <Alert severity="info" sx={{ py: 0 }}>{L.no_columns}</Alert> }
    // Build the state after the columns are read (the initial value needs the columns)
    return <ClassifyFormBody {...props} columns={columns} allowed={allowed} stats={data.stats} />
}

const ClassifyFormBody = ({ ramp, saved, kind, def, value, interpolated, onApply, applyLabel, auto = false, applyOnMount = false, columns, allowed, stats: fetchStats }: ClassifyFormProps & {
    columns: LayerColumn[]
    allowed: LayerStatsMethod[]
    stats: (req: { column: string, method: LayerStatsMethod, classes: number }) => Promise<LayerStatsResult>
}) => {
    const { data: L } = useStyleEditorLocale()
    const errorText = useStatsErrorText()
    const [form, setForm] = useState<Form>(() => {
        const f = initialForm(ramp, saved, columns, value, kind, def, allowed)
        // A float category built earlier is reopened as steps (float is not used for categories)
        const c = columns.find(x => x.name === f.column)
        const options = allowed.filter(m => m === "unique" ? !c || isCategoryColumn(c) : !c || isNumericColumn(c))
        return options.includes(f.method) ? f : { ...f, method: options[0] ?? allowed[0] }
    })
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [info, setInfo] = useState<string | null>(null)
    const column = columns.find(c => c.name === form.column)
    const unique = form.method === "unique"
    const palettes = unique ? CATEGORY_PALETTES : BREAK_PALETTES
    const palette = palettes.find(p => p.id === form.palette) ?? palettes[0]
    const update = (patch: Partial<Form>) => setForm(f => ({ ...f, ...patch }))

    const methodsFor = (c: LayerColumn | undefined) => allowed.filter(m => m === "unique" ? !!c && isCategoryColumn(c) : !!c && isNumericColumn(c))
    const methodOptions = methodsFor(column)
    const chooseColumn = (name: string) => {
        const options = methodsFor(columns.find(x => x.name === name))
        // If the current method cannot be used, the first usable one (categories if not numeric, steps if float)
        const m = options.includes(form.method) ? form.method : options[0] ?? allowed[0]
        if ((m === "unique") !== unique) { chooseMethod(m, name) } else { update({ column: name, method: m }) }
    }
    const chooseMethod = (m: LayerStatsMethod, columnName = form.column) => {
        // Steps and categories differ in palette type and number range
        const kindChanged = (m === "unique") !== unique
        update({
            column: columnName,
            method: m,
            ...(kindChanged ? { palette: (m === "unique" ? CATEGORY_PALETTES : BREAK_PALETTES)[0].id, classes: m === "unique" ? 8 : 5 } : {}),
        })
    }
    const maxClasses = unique ? LAYER_STATS_MAX_CATEGORIES : LAYER_STATS_MAX_CLASSES
    const minClasses = unique ? 1 : LAYER_STATS_MIN_CLASSES

    // The statistics fetched last (with auto, they are not refetched when only the palette changes), and the number of the last apply started (to drop stale statistics that return late)
    const lastStats = useRef<{ key: string, stats: LayerStatsResult } | null>(null)
    const runSeq = useRef(0)
    // If it disappeared (recreated by undo or by switching the representation), do not paint with statistics that return late
    useEffect(() => () => { runSeq.current++ }, [])
    const apply = async (f: Form = form) => {
        const c = columns.find(x => x.name === f.column)
        if (!c) { return }
        const isUnique = f.method === "unique"
        const p = (isUnique ? CATEGORY_PALETTES : BREAK_PALETTES).find(x => x.id === f.palette) ?? (isUnique ? CATEGORY_PALETTES : BREAK_PALETTES)[0]
        const classes = Math.max(isUnique ? 1 : LAYER_STATS_MIN_CLASSES, Math.min(isUnique ? LAYER_STATS_MAX_CATEGORIES : LAYER_STATS_MAX_CLASSES, Math.round(f.classes)))
        const seq = ++runSeq.current
        setBusy(true)
        setError(null)
        setInfo(null)
        try {
            const key = JSON.stringify([c.name, f.method, classes])
            const stats = lastStats.current?.key === key ? lastStats.current.stats : await fetchStats({ column: c.name, method: f.method, classes })
            if (seq !== runSeq.current) { return }
            lastStats.current = { key, stats }
            const outputs = f.output === "color"
                ? (n: number) => paletteColors(p, n, f.reverse)
                : (n: number) => numberRange(f.from, f.to, n)
            const next = rampFromStats(stats, c, outputs, {
                continuous: f.continuous && !isUnique && interpolated,
                fallback: f.output === "color" ? OTHER_COLOR : f.from,
            })
            if (!next) {
                setError(L.empty)
                return
            }
            setInfo(stats.sampled ? L.sampled.replace("{n}", stats.count.toLocaleString()) : L.counted.replace("{n}", stats.count.toLocaleString()))
            onApply(next, stats, f.output === "color" ? { method: f.method, palette: p.id, reverse: f.reverse } : { method: f.method })
        } catch (e) {
            if (seq !== runSeq.current) { return }
            console.error("[STYLE_EDITOR]", "stats failed", e)
            setError(errorText(e))
        } finally {
            if (seq === runSeq.current) { setBusy(false) }
        }
    }
    // auto: when the form changes, apply after a short wait (when opened, only with applyOnMount)
    const applyRef = useRef(apply)
    useEffect(() => { applyRef.current = apply })
    const opened = useRef(form)
    useEffect(() => {
        if (!auto || (form === opened.current && !applyOnMount)) { return }
        const t = setTimeout(() => void applyRef.current(form), AUTO_APPLY_MS)
        return () => clearTimeout(t)
    }, [auto, applyOnMount, form])

    return (
        <Stack spacing={1}>
            <TextField select size="small" label={L.column} value={form.column} onChange={e => chooseColumn(e.target.value)} sx={fieldSx}>
                {columns.map(c => (
                    <MenuItem key={c.name} dense value={c.name}>
                        <ListItemText primary={c.name} secondary={c.type} slotProps={{ secondary: { sx: { fontSize: "0.6875rem" } } }} sx={{ my: 0 }} />
                    </MenuItem>
                ))}
            </TextField>
            <Stack direction="row" spacing={1}>
                <TextField select size="small" label={L.method} value={form.method} onChange={e => chooseMethod(e.target.value as LayerStatsMethod)} sx={{ ...fieldSx, flex: 1 }}>
                    {methodOptions.map(m => <MenuItem key={m} dense value={m}>{L.methods[m]}</MenuItem>)}
                </TextField>
                <TextField
                    size="small"
                    type="number"
                    label={unique ? L.categories : L.classes}
                    value={form.classes}
                    onChange={e => update({ classes: Number(e.target.value) })}
                    slotProps={{ htmlInput: { min: minClasses, max: maxClasses, step: 1 } }}
                    sx={{ ...fieldSx, width: 96 }}
                />
            </Stack>
            {form.output === "color" ? (
                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <TextField
                        select
                        size="small"
                        label={L.palette}
                        value={palette.id}
                        onChange={e => update({ palette: e.target.value })}
                        // The sample is lower than a line of text, so it is centered in the field (otherwise it sits at the top and overlaps the label)
                        sx={{ ...fieldSx, flex: 1, "& .MuiSelect-select": { display: "flex", alignItems: "center" } }}
                        slotProps={{ select: { renderValue: id => <PaletteSwatch palette={paletteById(id as string)} reverse={form.reverse} /> } }}
                    >
                        {palettes.map(p => (
                            <MenuItem key={p.id} dense value={p.id} sx={{ gap: 1 }}>
                                <PaletteSwatch palette={p} n={unique ? p.colors.length : 5} />
                            </MenuItem>
                        ))}
                    </TextField>
                    <FormControlLabel
                        control={<Checkbox size="small" checked={form.reverse} onChange={e => update({ reverse: e.target.checked })} />}
                        label={<Typography variant="caption">{L.reverse}</Typography>}
                        sx={{ mr: 0 }}
                    />
                </Stack>
            ) : (
                <Stack direction="row" spacing={1}>
                    <TextField size="small" type="number" label={L.from} value={form.from} onChange={e => update({ from: Number(e.target.value) })} sx={{ ...fieldSx, flex: 1 }} />
                    <TextField size="small" type="number" label={L.to} value={form.to} onChange={e => update({ to: Number(e.target.value) })} sx={{ ...fieldSx, flex: 1 }} />
                </Stack>
            )}
            {!unique && interpolated && (
                <FormControlLabel
                    control={<Checkbox size="small" checked={form.continuous} onChange={e => update({ continuous: e.target.checked })} />}
                    label={<Typography variant="caption">{L.continuous}</Typography>}
                />
            )}
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", minHeight: auto ? 20 : undefined }}>
                {!auto && (
                    <Button size="small" variant="outlined" disabled={busy || !column} onClick={() => void apply()} sx={{ textTransform: "none" }}>
                        {applyLabel ?? L.apply}
                    </Button>
                )}
                {busy && <CircularProgress size={16} aria-label={L.loading} />}
                {info && !busy && <Typography variant="caption" sx={{ color: "text.secondary" }}>{info}</Typography>}
            </Stack>
            {error && <Alert severity="error" sx={{ py: 0 }}>{error}</Alert>}
        </Stack>
    )
}

/**
 * Data mode: edits the steps (headings, boundaries, outputs) of the current expression. "Split again" shows the split form (rebuild from statistics).
 * If there is no expression yet (right after switching from fixed), start from the form. When rebuilt with the form, onClassify remembers the split too.
 */
export const DataEditor = ({ ramp, saved, kind, def, value, onChange, onClassify }: {
    ramp: DataRamp | null
    saved: ClassifyMeta | undefined
    kind: OutputKind
    def: SpecDef | undefined
    value: unknown
    onChange: ChangeValue
    onClassify: (value: unknown, meta: ClassifyMeta) => void
}) => {
    const { data: L } = useStyleEditorLocale()
    const labels = useClassLabels()
    const [formOpen, setFormOpen] = useState(!ramp)
    const interpolated = def?.expression?.interpolated === true
    const set = (next: DataRamp, coalesce = true) => onChange(dataExpression(next), coalesce)
    const output = (v: string | number, change: (v: string | number) => void) => (
        <ValueInput kind={kind} def={def} value={v} onChange={nv => { if (typeof nv === "string" || typeof nv === "number") { change(nv) } }} />
    )

    // The boundary field widens to the longest number (the text shown in the input) so that large numbers are not cut off. 8.5px per character (measured in the input's font) plus padding.
    // A limit is set, because widening too much would squash the color field (sample, opacity, text)
    const keyStyle = ramp && ramp.shape !== "match"
        ? { ...styles.stopKey, width: `${_.clamp(_.max(ramp.stops.map(([b]) => numberText(b).length)) ?? 0, 6, 12) * 8.5 + 36}px` }
        : styles.stopKey

    const rows = (() => {
        if (!ramp) { return null }
        const names = labels(ramp)
        if (ramp.shape === "match") {
            return [
                ...ramp.cases.map(([label, v], i) => (
                    <Box key={`c${i}`} style={styles.stop}>
                        <Typography variant="body2" style={styles.caseLabel} title={String(label)}>{names[i]}</Typography>
                        <Box style={styles.stopValue}>{output(v, nv => set({ ...ramp, cases: ramp.cases.map((c, k) => k === i ? [label, nv] : c) }))}</Box>
                    </Box>
                )),
                <Box key="other" style={styles.stop}>
                    <Typography variant="body2" style={styles.caseLabel} sx={{ color: "text.secondary" }}>{L.other}</Typography>
                    <Box style={styles.stopValue}>{output(ramp.fallback, nv => set({ ...ramp, fallback: nv }))}</Box>
                </Box>,
            ]
        }
        const breakInput = (b: number, change: (b: number) => void) => (
            // A number shown in exponent notation also shows the plain number on hover
            <Tooltip title={numberText(b) === String(b) ? L.break_hint : <>{L.break_hint}<br />{String(b)}</>}>
                <Box style={keyStyle}>
                    <ValueInput kind="number" def={NUMBER_DEF} value={b} onChange={nb => { if (typeof nb === "number") { change(nb) } }} />
                </Box>
            </Tooltip>
        )
        // Features whose value is NULL (only for expressions built from statistics; hand-written step / interpolate do not have it)
        const missingRow = ramp.missing === null ? [] : [
            <Box key="missing" style={styles.stop}>
                <Typography variant="body2" style={keyStyle} sx={{ color: "text.secondary" }}>{L.missing}</Typography>
                <Box style={styles.stopValue}>{output(ramp.missing, nv => set({ ...ramp, missing: nv }))}</Box>
            </Box>,
        ]
        if (ramp.shape === "interpolate") {
            return [
                ...ramp.stops.map(([b, v], i) => (
                    <Box key={i} style={styles.stop}>
                        {breakInput(b, nb => set({ ...ramp, stops: ramp.stops.map((s, k) => k === i ? [nb, v] : s) }))}
                        <Box style={styles.stopValue}>{output(v, nv => set({ ...ramp, stops: ramp.stops.map((s, k) => k === i ? [b, nv] : s) }))}</Box>
                    </Box>
                )),
                ...missingRow,
            ]
        }
        // step: the first step has no boundary (below x). From the second step the boundary (from that value up) can be edited
        return [
            <Box key="base" style={styles.stop}>
                <Typography variant="body2" style={keyStyle} sx={{ color: "text.secondary" }}>{names[0]}</Typography>
                <Box style={styles.stopValue}>{output(ramp.base, nv => set({ ...ramp, base: nv }))}</Box>
            </Box>,
            ...ramp.stops.map(([b, v], i) => (
                <Box key={i} style={styles.stop}>
                    {breakInput(b, nb => set({ ...ramp, stops: ramp.stops.map((s, k) => k === i ? [nb, v] : s) }))}
                    <Box style={styles.stopValue}>{output(v, nv => set({ ...ramp, stops: ramp.stops.map((s, k) => k === i ? [b, nv] : s) }))}</Box>
                </Box>
            )),
            ...missingRow,
        ]
    })()

    return (
        <Box style={styles.box} sx={{ bgcolor: "action.hover" }}>
            {ramp && (
                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <Typography variant="caption" sx={{ flex: 1, color: "text.secondary" }} noWrap>
                        {L.summary.replace("{column}", ramp.column).replace("{shape}", L.shapes[ramp.shape])}
                    </Typography>
                    <Button size="small" onClick={() => setFormOpen(o => !o)} sx={{ textTransform: "none", flexShrink: 0 }}>{L.reclassify}</Button>
                </Stack>
            )}
            {formOpen && (
                <ClassifyForm
                    ramp={ramp}
                    saved={saved}
                    kind={kind}
                    def={def}
                    value={value}
                    interpolated={interpolated}
                    onApply={(next, _stats, meta) => { onClassify(dataExpression(next), meta); setFormOpen(false) }}
                />
            )}
            {rows}
        </Box>
    )
}
