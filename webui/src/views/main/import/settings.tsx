import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Autocomplete,
    Box,
    Button,
    Checkbox,
    Chip,
    FormControlLabel,
    IconButton,
    ListItemIcon,
    ListItemText,
    Menu,
    Radio,
    RadioGroup,
    MenuItem,
    Stack,
    Switch,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    type Theme,
    Tooltip,
    Typography,
    useMediaQuery,
} from "@mui/material"
import {
    IMPORT_COLUMN_TYPES, ImportColumnNormalizers, IsValueNormalizer, NormalizerTypes, IMPORT_EXCLUDE_ROWS, IMPORT_SHEET_FORMATS, ImportTableFormats,
    IMPORT_TABLE_MODES, IMPORT_TABULAR_FORMATS,
    type ImportColumnNormalizer, type ImportColumnType, type ImportTableFormat, type ImportTableMode, type ImportTargets,
    IMPORT_IF_EXISTS, type ImportIfExists, IMPORT_COLUMNS, IsImportUidSource, TimeZoneSuffixOf,
} from "kazamap-shared/types/import"
import { IMPORT_SCHEDULE_PRESETS, type ImportSchedulePreset, IsScheduleCronPattern } from "kazamap-shared/types/import_schedule"
import { USER_SCENARIO_TITLE_MAX } from "kazamap-shared/types/user_scenarios"
import type { TableDetail } from "kazamap-shared/types/tables"
import { WORLD_MESH_LEVELS } from "kazamap-shared/plugin/global/world_mesh"
import { GDAL_FORMATS, SourceKeepsDateTimeType } from "kazamap-shared/ingest/duckdb_types"
import { PrepareDateFormatValue } from "kazamap-shared/ingest/date_format"
import { ColumnPresetColumnOf } from "kazamap-shared/ingest/column_presets"
import { LookupKey } from "kazamap-shared/ingest/lookup"
import { ApplyNormalizers } from "kazamap-shared/ingest/normalize"
import { type ReactNode, useState } from "react"
import { NormalizerOf, TableReaderOf } from "kazamap-shared/plugin/registry"
import type { ColumnPresetDef } from "kazamap-shared/plugin/types"
import { DateFormatDialog } from "./date_format_dialog"
import { CanFitColumns, type ColumnSetting, ColumnTimeZone, CompileColumnDateFormat, HEADER_ROW_OPTIONS, type ImportFormState, IsSkippedSystemSource, LocalTimeZone, NormalizerHint, NormalizerLabel, PackText, ReaderTableName, type UidColumnDiff, UsesSourceUid } from "./plan"
import { ENCODING_FORMATS, ENTRY_FORMATS, PREVIEW_ENCODINGS, type PreviewResult, UNSUPPORTED_PREVIEW_FORMATS } from "./preview"
import type { WholeScheduleState } from "./use_import_state"

// Import settings: parts for reading, columns and write mode. The state is held by use_import_state.ts (ImportFormState).
// When put into an item row (Item) of the right pane (settings_pane.tsx), use bare (no section box).

/** Value of "Create a new schema" in the schema field (a NUL cannot be used in a PG identifier, so it never collides; also used by the step 4 table detail (settings_pane.tsx)) */
export const NEW_SCHEMA = "\u0000new"
/** Schema field value: a new schema selectable from the list (one that other import targets create) */
export const NewSchemaValue = (name: string) => `${NEW_SCHEMA}:${name}`
/** The name when the schema field value is a new schema (null otherwise) */
export const NewSchemaOf = (value: string) => value.startsWith(`${NEW_SCHEMA}:`) ? value.slice(NEW_SCHEMA.length + 1) : null

/**
 * Switches normalization (the value reader number and a region pack's jp.date_ja etc. are mutually exclusive: only one). If the type does not fit when chosen,
 * numeric is used for number (reads both integers and decimals), and the definition's guessed type for a region pack's (date for the Japanese calendar).
 */
const toggleNormalize = (c: ColumnSetting, n: ImportColumnNormalizer): Partial<ColumnSetting> => {
    if (c.normalize.includes(n)) { return { normalize: c.normalize.filter(x => x !== n) } }
    const kept = IsValueNormalizer(n) ? c.normalize.filter(x => !IsValueNormalizer(x)) : c.normalize
    const normalize = ImportColumnNormalizers().filter(x => x === n || kept.includes(x))
    // A value reader is not used on the same column as a date format either
    const dateFormat = IsValueNormalizer(n) && c.date_format ? { date_format: undefined } : {}
    const types = NormalizerTypes(n)
    if (types && !(c.type && types.includes(c.type))) { return { normalize, ...dateFormat, type: n === "number" ? "numeric" : NormalizerOf(n)?.guessType ?? types[0] } }
    return { normalize, ...dateFormat }
}

/** Show options whose value is "" (automatic, guess, first sheet) (MUI select shows "" as blank by default) */
const EMPTY_SELECTABLE = { select: { displayEmpty: true }, inputLabel: { shrink: true } } as const

type Update = (fn: (s: ImportFormState) => ImportFormState) => void

const styles = {
    section: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        padding: "0.75rem 1rem 1rem",
    },
    columns: {
        display: "grid",
        // Let every column shrink to 0 so the type field is not cut off on a narrow screen
        gridTemplateColumns: "auto minmax(0, 1fr) minmax(0, 1.2fr) minmax(0, 1fr) auto",
        alignItems: "center",
        columnGap: "0.5rem",
        rowGap: "0.25rem",
    },
    cellText: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        minWidth: 0,
    },
    bare: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
    },
    item: {
        display: "grid",
        gridTemplateColumns: "5.5rem minmax(0, 1fr)",
        columnGap: "0.75rem",
        padding: "0.75rem 1rem",
    },
    itemNarrow: {
        gridTemplateColumns: "minmax(0, 1fr)",
        rowGap: "0.25rem",
    },
    itemBody: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        minWidth: 0,
    },
} satisfies StyleSet

/** Settings section (heading plus contents). With bare, no box and only the contents (to put into an item row of the right pane) */
export const Section = ({ title, aside, children, bare }: { title: string; aside?: ReactNode; children: ReactNode; bare?: boolean }) => bare ? <Box style={styles.bare}>{children}</Box> : (
    <Box sx={{ borderBottom: 1, borderColor: "divider" }}>
        <Stack direction="row" sx={{ alignItems: "center", px: 2, pt: 1.5 }}>
            <Typography variant="subtitle2" sx={{ flex: 1, fontWeight: 700 }}>{title}</Typography>
            {aside}
        </Stack>
        <Box style={styles.section}>{children}</Box>
    </Box>
)

/** Item row of the right pane (name on the left, contents on the right) */
export const Item = ({ title, children }: { title: string; children: ReactNode }) => {
    // On a narrow screen (below sm), put the name on top and the contents full width (same as Row of detail_view)
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("sm"))
    return (
        <Box style={narrow ? { ...styles.item, ...styles.itemNarrow } : styles.item} sx={{ borderBottom: 1, borderColor: "divider" }}>
            <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary", pt: 0.5 }}>{title}</Typography>
            <Box style={styles.itemBody}>{children}</Box>
        </Box>
    )
}

/**
 * Reading (format, encoding, sheet, range, header, .shp inside a zip, layer). hideInputs: do not choose the files and layers inside a zip (chosen in the list).
 * hideEncoding: do not show the encoding (the read settings tab of the detail panel; the encoding is shown above as a file setting).
 */
export const ReadSettings = ({ form, update, preview, bare, hideInputs, hideEncoding }: {
    form: ImportFormState; update: Update; preview: PreviewResult | null; bare?: boolean; hideInputs?: boolean; hideEncoding?: boolean
}) => {
    const L = useImportLocale()
    const probe = preview?.probe
    const set = <K extends keyof ImportFormState>(key: K, value: ImportFormState[K]) => update(s => ({ ...s, [key]: value }))
    const reader = TableReaderOf(form.format)
    /** Number of files of the chosen kind for a reader format (from the server's catalog; 0 if unknown) */
    const readerFiles = reader ? probe?.layers.find(l => l.name === (form.layer ?? probe.layers[0]?.name))?.fileCount ?? 0 : 0
    return (
        <Section title={L.sections.source} bare={bare}>
            <TextField select size="small" label={L.fields.format} value={form.format} onChange={e => set("format", e.target.value as ImportTableFormat)}>
                {/* Formats that cannot be previewed are also shown (so the field is not empty when decided from the zip contents), but cannot be chosen */}
                {ImportTableFormats().map(f => (
                    <MenuItem key={f} value={f} dense disabled={UNSUPPORTED_PREVIEW_FORMATS.includes(f)}>
                        {Object.hasOwn(L.formats, f) ? L.formats[f as keyof typeof L.formats] : PackText(L, TableReaderOf(f)?.label)}
                    </MenuItem>
                ))}
            </TextField>
            {ENCODING_FORMATS.includes(form.format) && !hideEncoding && (
                <TextField
                    select
                    size="small"
                    label={L.fields.encoding}
                    value={form.encoding ?? probe?.encoding ?? "utf-8"}
                    onChange={e => set("encoding", e.target.value)}
                >
                    {PREVIEW_ENCODINGS.map(e => <MenuItem key={e} value={e} dense>{e}</MenuItem>)}
                </TextField>
            )}
            {!hideInputs && ENTRY_FORMATS.includes(form.format) && (probe?.entries.length ?? 0) > 1 && (
                <TextField select size="small" label={L.fields.entry} value={form.entry ?? probe?.entry ?? ""} onChange={e => set("entry", e.target.value)}>
                    {probe!.entries.map(n => <MenuItem key={n} value={n} dense>{n}</MenuItem>)}
                </TextField>
            )}
            {!hideInputs && GDAL_FORMATS.includes(form.format) && (probe?.layers.length ?? 0) > 1 && (
                <TextField select size="small" label={reader ? L.fields.reader_class : L.fields.layer} value={form.layer ?? probe!.layers[0].name} onChange={e => {
                    const layer = e.target.value
                    // For the table name of a reader format (Basic Map Information (Kiban Chizu Joho)), follow the kind unless changed by hand (fgd_blda -> fgd_rdedg)
                    update(s => {
                        const before = ReaderTableName(s.format, s.layer ?? probe!.layers[0].name)
                        return { ...s, layer, ...(before !== null && s.table === before ? { table: ReaderTableName(s.format, layer)! } : {}) }
                    })
                }}>
                    {probe!.layers.map(l => {
                        const name = reader ? reader.classLabel(l.name, L.pack_text_locale) : l.name
                        return <MenuItem key={l.name} value={l.name} dense>{l.featureCount === null ? name : `${name} (${l.featureCount.toLocaleString()})`}</MenuItem>
                    })}
                </TextField>
            )}
            {/* Region pack reader (Basic Map Information): the preview covers only the first mesh. If 2 or more are known, the count is also shown. */}
            {reader && <Typography variant="caption" sx={{ color: "text.secondary" }}>{readerFiles > 1 ? FormatText(L.hints.reader_partial_count, { n: readerFiles }) : L.hints.reader_partial}</Typography>}
            {IMPORT_SHEET_FORMATS.includes(form.format) && (
                <>
                    {(probe?.sheets.length ?? 0) > 1 && (
                        <TextField select size="small" label={L.fields.sheet} value={form.sheet ?? ""} onChange={e => update(s => ({ ...s, sheet: e.target.value || null, range: "", header_rows: "" }))} slotProps={EMPTY_SELECTABLE}>
                            <MenuItem value="" dense>{L.fields.sheet_first}</MenuItem>
                            {probe!.sheets.map(n => <MenuItem key={n} value={n} dense>{n}</MenuItem>)}
                        </TextField>
                    )}
                    <TextField
                        size="small"
                        label={L.fields.range}
                        value={form.range}
                        onChange={e => set("range", e.target.value)}
                        helperText={L.fields.range_hint}
                    />
                </>
            )}
            {IMPORT_TABULAR_FORMATS.includes(form.format) && (
                <TextField select size="small" label={L.fields.header_rows} value={form.header_rows} onChange={e => set("header_rows", e.target.value as ImportFormState["header_rows"])} slotProps={EMPTY_SELECTABLE}>
                    <MenuItem value="" dense>{L.fields.header_auto}</MenuItem>
                    <MenuItem value="1" dense>{L.fields.header_yes}</MenuItem>
                    {HEADER_ROW_OPTIONS.map(n => <MenuItem key={n} value={n} dense>{L.fields.header_n.replace("{n}", n)}</MenuItem>)}
                    <MenuItem value="0" dense>{L.fields.header_no}</MenuItem>
                </TextField>
            )}
            {IMPORT_TABULAR_FORMATS.includes(form.format) && (
                <Box>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.fields.exclude_rows}</Typography>
                    <Stack direction="row" sx={{ flexWrap: "wrap", columnGap: 1 }}>
                        {IMPORT_EXCLUDE_ROWS.map(e => (
                            <FormControlLabel
                                key={e}
                                control={<Checkbox
                                    size="small"
                                    checked={form.exclude_rows.includes(e)}
                                    onChange={ev => set("exclude_rows", IMPORT_EXCLUDE_ROWS.filter(x => x === e ? ev.target.checked : form.exclude_rows.includes(x)))}
                                />}
                                label={<Typography variant="body2">{L.exclude_rows[e]}</Typography>}
                            />
                        ))}
                    </Stack>
                    {(Number(form.header_rows) > 1 || form.exclude_rows.length > 0) && (
                        <Typography variant="caption" component="div" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{L.fields.layout_hint}</Typography>
                    )}
                </Box>
            )}
        </Section>
    )
}

/** Guide for column presets that apply (National Land Numerical Information etc.) */
export const ColumnPresetNotices = ({ presets, onApplyPreset }: { presets: ColumnPresetDef[], onApplyPreset: (preset: ColumnPresetDef) => void }) => {
    const L = useImportLocale()
    return presets.map(p => (
        <Alert
            key={p.id}
            severity="info"
            sx={{ py: 0 }}
            action={<Button size="small" onClick={() => onApplyPreset(p)}>{L.column_preset.apply}</Button>}
        >
            <Typography variant="caption">{L.column_preset.detected.replace("{title}", PackText(L, p.title))}</Typography>
        </Alert>
    ))
}

/** Menu of normalization per column (with the date/time format at the end; type is the column type (guessed too), values are sample values) */
const NormalizeButton = ({ column, type, values, sourceDateTyped, onChange, disabled }: {
    column: ColumnSetting
    type: ImportColumnType | null
    values: () => (string | null)[]
    /** Whether the source value is already a date/time type (no format applied; IsDateTimeDuckType) */
    sourceDateTyped: boolean
    onChange: (patch: Partial<ColumnSetting>) => void
    disabled: boolean
}) => {
    const L = useImportLocale()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    const [dateFormatOpen, setDateFormatOpen] = useState(false)
    const active = column.normalize.length > 0 || !!column.date_format
    const label = `${L.column_headers.normalize}: ${column.source}`
    // Number of samples that do not match the format (only when the handling of non-matching values is "fail"; a warning marker, the import is not stopped)
    const mismatch = (() => {
        if (!column.date_format || sourceDateTyped || (column.date_format.unmatched ?? "error") !== "error") { return 0 }
        const f = CompileColumnDateFormat(column, type)
        return f ? values().filter(v => v !== null && PrepareDateFormatValue(v) !== "" && f.match(v).pattern === null).length : 0
    })()
    const activeLabels = [
        ...column.normalize.map(n => NormalizerLabel(L, n)),
        ...column.date_format ? [L.date_format.menu_set.replace("{patterns}", column.date_format.patterns.join(L.list_separator))] : [],
        ...mismatch ? [L.date_format.mismatch.replace("{n}", String(mismatch))] : [],
    ]
    return (
        <>
            <Tooltip title={active ? activeLabels.join(L.list_separator) : L.column_headers.normalize}>
                <span>
                    <IconButton size="small" aria-label={label} disabled={disabled} color={mismatch ? "warning" : active ? "primary" : "default"} onClick={e => setAnchor(e.currentTarget)}>
                        <Icon.Normalize fontSize="small" />
                    </IconButton>
                </span>
            </Tooltip>
            <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
                {ImportColumnNormalizers().map(n => (
                    <MenuItem key={n} dense onClick={() => onChange(toggleNormalize(column, n))}>
                        <ListItemIcon><Checkbox size="small" edge="start" checked={column.normalize.includes(n)} tabIndex={-1} disableRipple sx={{ p: 0 }} /></ListItemIcon>
                        <ListItemText primary={NormalizerLabel(L, n)} secondary={NormalizerHint(L, n)} />
                    </MenuItem>
                ))}
                <MenuItem dense onClick={() => { setAnchor(null); setDateFormatOpen(true) }}>
                    <ListItemIcon><Checkbox size="small" edge="start" checked={!!column.date_format} tabIndex={-1} disableRipple sx={{ p: 0 }} /></ListItemIcon>
                    <ListItemText
                        primary={L.date_format.menu}
                        secondary={column.date_format ? column.date_format.patterns.join(L.list_separator) : L.date_format.menu_hint}
                    />
                </MenuItem>
            </Menu>
            {dateFormatOpen && <DateFormatDialog column={column} type={type} values={sourceDateTyped ? [] : values()} sourceDateTyped={sourceDateTyped} onApply={onChange} onClose={() => setDateFormatOpen(false)} />}
        </>
    )
}

/** Time zone choices (IANA names; empty for old browsers without Intl = only the typed name) */
const TIME_ZONES: string[] = (() => {
    try {
        const zones = Intl.supportedValuesOf("timeZone")
        return zones.includes("UTC") ? zones : ["UTC", ...zones]
    } catch {
        return []
    }
})()

/**
 * Time zone of a timestamptz column (the zone used to read values without one). Same size as the type field.
 * If the value states one (detected: +09:00 at the end of a sample value, etc.), that is used, so the detected one is shown in a field that cannot be changed
 * (the Plan gets the default time zone, used for rows without one).
 */
const ColumnTimeZoneField = ({ column, detected, onChange, error }: { column: ColumnSetting, detected: string[] | null, onChange: (timezone: string) => void, error?: string }) => {
    const L = useImportLocale()
    const inputSx = { "& .MuiInputBase-root": { py: 0 }, "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }
    const ariaLabel = `${L.column_timezone.label}: ${column.source}`
    if (detected) {
        const shown = detected.length ? detected.join(L.list_separator) : L.column_timezone.auto
        return (
            <TextField
                size="small"
                fullWidth
                disabled
                value={shown}
                title={`${L.column_timezone.auto}: ${shown}`}
                slotProps={{ htmlInput: { "aria-label": ariaLabel } }}
                sx={inputSx}
            />
        )
    }
    return (
        <Autocomplete
            size="small"
            disableClearable
            options={TIME_ZONES}
            value={ColumnTimeZone(column) ?? LocalTimeZone()}
            onChange={(_e, v) => onChange(v)}
            renderInput={params => (
                <TextField
                    {...params}
                    error={!!error}
                    title={error ?? `${L.column_timezone.label}: ${ColumnTimeZone(column) ?? LocalTimeZone()}`}
                    slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, "aria-label": ariaLabel } }}
                />
            )}
            sx={inputSx}
        />
    )
}

/**
 * Column settings (import, name, type, normalization) and name columns for value codes (lookups). sample is an example value per column, presets are the column presets that apply (National Land Numerical Information etc.).
 * presetNotices: show the preset guide (not shown in the right pane because the guide is shown elsewhere).
 */
export const ColumnsEditor = ({ form, update, preview, sample, samplesOf, snake, onSnakeChange, keepLabels, onKeepLabelsChange, aliases, translated, onDismissAlias, issue, presets, onApplyPreset, bare, presetNotices = true }: {
    form: ImportFormState
    update: Update
    preview: PreviewResult | null
    sample: Map<string, unknown>
    /** Sample values per column (grid rows; candidates for the date format dialog; one sample if absent) */
    samplesOf?: (source: string) => (string | null)[]
    snake: boolean
    /** Switch to make column names snake_case (not shown if absent; in a list it is shown above the list as a global default) */
    onSnakeChange?: (v: boolean) => void
    /** "Keep original name" (not shown if absent; in a list it is shown above the list as a global setting) */
    keepLabels?: boolean
    onKeepLabelsChange?: (v: boolean) => void
    /** Columns applied under an alias to columns of an existing table (source column name -> destination column name). The destination column name is shown in the name field and can be removed. */
    aliases?: Map<string, string>
    /** Automatic AI English translation applied to columns of a new table (source column name -> column name). The translation is shown in the name field (if rewritten, that name is used). */
    translated?: Map<string, string>
    onDismissAlias?: (source: string) => void
    issue: (path: string) => string | undefined
    presets: ColumnPresetDef[]
    onApplyPreset: (preset: ColumnPresetDef) => void
    bare?: boolean
    presetNotices?: boolean
}) => {
    const L = useImportLocale()
    const inferred = new Map((preview?.columns ?? []).map(c => [c.name, c.inferred]))
    const timeZones = new Map((preview?.columns ?? []).flatMap(c => c.timeZones ? [[c.name, c.timeZones] as const] : []))
    const setColumn = (i: number, patch: Partial<ColumnSetting>) =>
        update(s => ({ ...s, columns: s.columns.map((c, j) => j === i ? { ...c, ...patch } : c) }))
    // The file's kz_uid column is used as the row ID (name and type cannot be chosen). When used, kazamap columns such as kz_id are not imported.
    const usesUid = UsesSourceUid(form.columns)
    const included = form.columns.filter(c => c.include && !IsSkippedSystemSource(c.source, usesUid)).length
    const allIncluded = form.columns.every(c => c.include)
    return (
        <Section
            title={L.sections.columns}
            aside={<Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(L.columns_count, { n: included, total: form.columns.length })}</Typography>}
            bare={bare}
        >
            {presetNotices && <ColumnPresetNotices presets={presets} onApplyPreset={onApplyPreset} />}
            {(onSnakeChange || onKeepLabelsChange) && <Stack direction="row" sx={{ flexWrap: "wrap", columnGap: 1 }}>
                {onSnakeChange && <FormControlLabel
                    control={<Switch size="small" checked={snake} onChange={e => onSnakeChange(e.target.checked)} />}
                    label={<Typography variant="body2">{L.fields.snake}</Typography>}
                />}
                {onKeepLabelsChange && <Tooltip title={L.fields.keep_labels_hint}>
                    <FormControlLabel
                        control={<Switch size="small" checked={!!keepLabels} onChange={e => onKeepLabelsChange(e.target.checked)} />}
                        label={<Typography variant="body2">{L.fields.keep_labels}</Typography>}
                    />
                </Tooltip>}
            </Stack>}
            <Box style={styles.columns}>
                <Checkbox
                    size="small"
                    checked={allIncluded}
                    indeterminate={included > 0 && !allIncluded}
                    onChange={e => update(s => ({ ...s, columns: s.columns.map(c => ({ ...c, include: e.target.checked })) }))}
                    slotProps={{ input: { "aria-label": L.column_headers.include } }}
                    sx={{ p: 0.5 }}
                />
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.column_headers.source}</Typography>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.column_headers.name}</Typography>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.column_headers.type}</Typography>
                <Box />
                {form.columns.map((c, i) => {
                    const nameError = issue(`columns.${i}.name`)
                    const typeError = issue(`columns.${i}.normalize`)
                    const raw = sample.get(c.source)
                    // For normalized columns, the sample also shows the normalized value (JS version; golden tests confirm it gives the same result as SQL)
                    const value = raw === undefined || raw === null ? null : String(raw)
                    const normalized = value !== null && c.normalize.length ? ApplyNormalizers(value, c.normalize) : value
                    // The date format is applied after normalization (same order as read.ts).
                    // The format is not applied to columns whose source value is already a date/time type (same as read.ts).
                    const dateTyped = SourceKeepsDateTimeType(form.format, preview?.columns.find(p => p.name === c.source)?.duckType ?? "VARCHAR")
                    const dateFormat = dateTyped ? null : CompileColumnDateFormat(c, c.type ?? inferred.get(c.source) ?? null)
                    const read = dateFormat && normalized !== null ? dateFormat.apply(normalized) ?? "NULL" : normalized
                    const shown = value === null ? "NULL" : read !== null && read !== value ? `${value} → ${read}` : value
                    const presetLabel = presets.map(p => ColumnPresetColumnOf(p, c.source)?.label).find(Boolean)
                    const isUid = IsImportUidSource(c.source)
                    const skipped = IsSkippedSystemSource(c.source, usesUid)
                    const on = c.include && !skipped
                    // For kz_uid, only whether to use it as the row ID or not (unchecking assigns a new ID)
                    const fixed = !on || isUid
                    // Time zone written in the value (for a column guessed as timestamptz, collected by preread; for others, +09:00 at the end of a sample value, etc.). null if none.
                    const sampleTz = TimeZoneSuffixOf(read ?? value ?? "")
                    const detectedTz = inferred.get(c.source) === "timestamptz" ? timeZones.get(c.source) ?? [] : sampleTz ? [sampleTz] : null
                    const note = isUid ? (c.include ? L.sync.uid_row : L.sync.uid_unused) : skipped ? L.sync.uid_skipped : null
                    const alias = on ? aliases?.get(c.source) : undefined
                    return [
                        <Checkbox key={`i${i}`} size="small" checked={on} disabled={skipped} onChange={e => setColumn(i, { include: e.target.checked })} sx={{ p: 0.5 }} slotProps={{ input: { "aria-label": `${L.column_headers.include}: ${c.source}` } }} />,
                        <Box key={`s${i}`} style={styles.cellText} title={[c.source, note, presetLabel, `${L.column_headers.sample}: ${shown}`].filter(Boolean).join("\n")}>
                            <Typography variant="body2" noWrap sx={{ color: on ? "text.primary" : "text.disabled" }}>{c.source}</Typography>
                            <Typography variant="caption" noWrap component="div" sx={{ color: note && on ? "primary.main" : "text.disabled" }}>{note ?? (presetLabel ? `${presetLabel} · ${shown}` : shown)}</Typography>
                        </Box>,
                        <Box key={`n${i}`} sx={{ display: "flex", flexDirection: "column", gap: 0.25, minWidth: 0 }}>
                            <TextField
                                size="small"
                                value={isUid ? IMPORT_COLUMNS.uid : alias ?? (on ? translated?.get(c.source) : undefined) ?? c.name}
                                disabled={fixed}
                                // When the applied name is rewritten, import with that name (the match is dropped)
                                onChange={e => { if (alias !== undefined) { onDismissAlias?.(c.source) } setColumn(i, { name: e.target.value }) }}
                                error={!!nameError}
                                title={nameError}
                                slotProps={{ htmlInput: { "aria-label": `${L.column_headers.name}: ${c.source}` } }}
                                sx={{ "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                            />
                            {alias !== undefined && <Chip
                                size="small"
                                color="success"
                                variant="outlined"
                                label={L.fields.alias_matched}
                                title={L.fields.alias_matched_hint}
                                onDelete={onDismissAlias ? () => onDismissAlias(c.source) : undefined}
                                sx={{ alignSelf: "flex-start", height: 18, fontSize: "0.6875rem" }}
                            />}
                        </Box>,
                        <TextField
                            key={`t${i}`}
                            select
                            size="small"
                            value={c.type ?? ""}
                            disabled={fixed}
                            error={!!typeError}
                            title={typeError}
                            onChange={e => setColumn(i, { type: (e.target.value || null) as ImportColumnType | null })}
                            slotProps={{ ...EMPTY_SELECTABLE, htmlInput: { "aria-label": `${L.column_headers.type}: ${c.source}` } }}
                            sx={{ "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                        >
                            <MenuItem value="" dense>{L.type_inferred.replace("{type}", inferred.get(c.source) ?? "text")}</MenuItem>
                            {IMPORT_COLUMN_TYPES.map(t => <MenuItem key={t} value={t} dense>{t}</MenuItem>)}
                        </TextField>,
                        <NormalizeButton
                            key={`z${i}`}
                            column={c}
                            type={c.type ?? inferred.get(c.source) ?? null}
                            values={() => samplesOf?.(c.source) ?? (value === null ? [] : [value])}
                            sourceDateTyped={dateTyped}
                            disabled={fixed}
                            onChange={patch => setColumn(i, patch)}
                        />,
                        // For a timestamptz column (guessed too), the time zone goes under the type field of the next row
                        ...(on && (c.type ?? inferred.get(c.source)) === "timestamptz" ? [
                            <Box key={`tz${i}`} sx={{ gridColumn: "4 / 5", pb: 0.5 }}>
                                <ColumnTimeZoneField
                                    column={c}
                                    detected={detectedTz}
                                    onChange={timezone => setColumn(i, { timezone })}
                                    error={issue(`columns.${i}.timezone`)}
                                />
                            </Box>,
                            // Fill the rest of the row (the normalization field) so the next column's row does not shift
                            <Box key={`tzr${i}`} />,
                        ] : []),
                    ]
                })}
                {/* Geometry column built from position (if it were not shown, it would look as if it disappears). The name is the same value as "Geometry column name" of the position tab. */}
                {form.geometry.mode !== "none" && [
                    <Checkbox key="gi" size="small" checked disabled sx={{ p: 0.5 }} slotProps={{ input: { "aria-label": `${L.column_headers.include}: ${L.steps.panel.geom_source}` } }} />,
                    <Box key="gs" style={styles.cellText}>
                        <Typography variant="body2" noWrap>{L.steps.panel.geom_source}</Typography>
                        <Typography variant="caption" noWrap component="div" sx={{ color: "text.disabled" }}>{(L.geometry_modes as Record<string, string>)[form.geometry.mode] ?? form.geometry.mode}</Typography>
                    </Box>,
                    <TextField
                        key="gn"
                        size="small"
                        value={form.geometry.column}
                        placeholder="geom"
                        onChange={e => update(s => ({ ...s, geometry: { ...s.geometry, column: e.target.value } }))}
                        error={!!issue("geometry.column")}
                        title={issue("geometry.column")}
                        slotProps={{ htmlInput: { "aria-label": `${L.column_headers.name}: ${L.steps.panel.geom_source}` } }}
                        sx={{ "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                    />,
                    <Typography key="gt" variant="body2" sx={{ fontSize: "0.8125rem", pl: 1 }}>geometry</Typography>,
                    <Box key="gz" />,
                ]}
            </Box>
            {form.lookups.length > 0 && (
                <Box>
                    <Typography variant="caption" sx={{ fontWeight: 700 }}>{L.lookups.title}</Typography>
                    <Typography variant="caption" component="div" sx={{ color: "text.secondary", mb: 0.5 }}>{L.lookups.hint}</Typography>
                    {form.lookups.map((l, i) => {
                        const raw = sample.get(l.source)
                        const duckType = preview?.columns.find(c => c.name === l.source)?.duckType ?? "VARCHAR"
                        const named = raw === undefined || raw === null ? null : l.values[LookupKey(String(raw), duckType)] ?? null
                        const nameError = issue(`lookups.${i}.name`)
                        return (
                            <Stack key={`${l.source}:${i}`} direction="row" spacing={1} sx={{ alignItems: "center", mb: 0.5 }}>
                                <TextField
                                    size="small"
                                    value={l.name}
                                    onChange={e => update(s => ({ ...s, lookups: s.lookups.map((x, j) => j === i ? { ...x, name: e.target.value } : x) }))}
                                    error={!!nameError}
                                    title={nameError}
                                    slotProps={{ htmlInput: { "aria-label": `${L.lookups.name}: ${l.source}` } }}
                                    sx={{ width: "40%", "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                                />
                                <Box style={styles.cellText} sx={{ flex: 1 }}>
                                    <Typography variant="caption" noWrap component="div">
                                        {FormatText(L.lookups.from, { source: l.source, n: Object.keys(l.values).length })}
                                    </Typography>
                                    {raw !== undefined && raw !== null && (
                                        <Typography variant="caption" noWrap component="div" sx={{ color: "text.disabled" }}>{`${String(raw)} → ${named ?? L.lookups.not_found}`}</Typography>
                                    )}
                                </Box>
                                <Tooltip title={L.lookups.remove}>
                                    <IconButton size="small" aria-label={`${L.lookups.remove}: ${l.name}`} onClick={() => update(s => ({ ...s, lookups: s.lookups.filter((_x, j) => j !== i) }))}>
                                        <Icon.Remove fontSize="small" />
                                    </IconButton>
                                </Tooltip>
                            </Stack>
                        )
                    })}
                </Box>
            )}
        </Section>
    )
}

/** Table with the same name (as far as the list shows) */
export interface ExistingTable {
    uid: string
    /** Table imported by kazamap (type = 'kazamap' in tables_info) */
    imported: boolean
    /**
     * Writable external table (a table or partitioned table that kazamap did not import). Written with DML only (append, update by key).
     * If it is neither imported nor external (a view, MVIEW, etc.), it cannot be written.
     */
    external: boolean
    /** If <name>_live (kazamap's MVIEW) exists, append (an external table is always plain) */
    tableMode: ImportTableMode
}

/** Levels of the world grid square (1 to 6; used by split and by making a raster into data) */
export const MeshLevelSelect = ({ value, onChange, label }: { value: number, onChange: (level: number) => void, label?: string }) => {
    const L = useImportLocale()
    return (
        <TextField select size="small" label={label ?? L.mesh_levels.label} value={value} onChange={e => onChange(Number(e.target.value))}>
            {WORLD_MESH_LEVELS.map(l => <MenuItem key={l.level} value={l.level}>{L.mesh_levels.levels[l.level]}</MenuItem>)}
        </TextField>
    )
}

/** Choices of the schedule frequency (cron is IMPORT_SCHEDULE_PRESETS; anything else is written directly under "Other") */
const SCHEDULE_PRESET_KEYS = Object.keys(IMPORT_SCHEDULE_PRESETS) as ImportSchedulePreset[]
const CUSTOM_SCHEDULE = "custom"

/**
 * How to write when a table with the same name exists (do not import, replace, append; only for tables kazamap imported) and its description.
 * Whether to fit columns to the file (replace or append of a plain table; CanFitColumns).
 * When re importing by the file's kz_uid, the difference from the table's columns (columnDiff; as far as known; without kz_uid it is shown as a step 4 warning).
 */
export const IfExistsChoice = ({ existing, ifExists, onChange, usesUid, fit, onFit, columnDiff, geometryNone, listMode = false }: {
    existing: ExistingTable
    /** null means not chosen yet in the list (none pressed). error in the list means "do not import" = the file checks of that import target are off. */
    ifExists: ImportIfExists | null
    onChange: (v: ImportIfExists) => void
    usesUid: boolean
    fit: boolean
    onFit: (v: boolean) => void
    columnDiff: UidColumnDiff | null
    /** Setting that does not build geometry (rebuilding also loses the geometry column) */
    geometryNone: boolean
    /** List ("do not import" turns off the file's check) */
    listMode?: boolean
}) => {
    const L = useImportLocale()
    const S = L.sync
    const D = S.uid_diff
    // Write mode for an existing table (replace, append). null if not importing or not chosen yet
    const writes = ifExists === "replace" || ifExists === "append" ? ifExists : null
    // Fit columns to the file (plain only): append adds columns, replace rebuilds
    const canFit = CanFitColumns(existing.tableMode, writes)
    const fits = canFit && fit
    const rebuilds = fits && writes === "replace"
    // When rebuilding, if geometry is not built, the geometry column is also lost (when writing in place the geometry column stays, so it is not listed)
    const removed = columnDiff ? [...columnDiff.missing, ...(rebuilds && geometryNone ? columnDiff.geometry : [])] : []
    const diffLines: { text: string, color: string }[] = columnDiff && usesUid && writes ? [
        ...(columnDiff.unknown.length ? [{
            text: (rebuilds ? D.rebuilt_added : fits ? D.added : existing.tableMode === "plain" ? D.unknown : D.unknown_append).replace("{columns}", columnDiff.unknown.join(", ")),
            color: fits ? "text.secondary" : "error.main",
        }] : []),
        ...(removed.length ? [{ text: (rebuilds ? D.rebuilt_removed : D.missing).replace("{columns}", removed.join(", ")), color: rebuilds ? "warning.main" : "text.secondary" }] : []),
        ...(columnDiff.types.length && !rebuilds ? [{
            text: D.types.replace("{columns}", columnDiff.types.map(t => D.type_item.replace("{name}", t.name).replace("{file}", t.file).replace("{table}", t.table)).join(", ")),
            color: "warning.main",
        }] : []),
    ] : []
    return (
        <Box>
            <ToggleButtonGroup
                size="small"
                exclusive
                fullWidth
                value={ifExists}
                onChange={(_e, v: ImportIfExists | null) => { if (v && IMPORT_IF_EXISTS.includes(v)) { onChange(v) } }}
                sx={{ "& .MuiToggleButton-root": { textTransform: "none", py: 0.5 } }}
            >
                {IMPORT_IF_EXISTS.map(m => <ToggleButton key={m} value={m}>{S.if_exists[m]}</ToggleButton>)}
            </ToggleButtonGroup>
            <Typography variant="caption" component="div" sx={{ color: writes || (listMode && ifExists === "error") ? "text.secondary" : "warning.main", mt: 0.5, whiteSpace: "pre-line" }}>
                {!writes ? (listMode && ifExists === "error" ? S.skipped : S.exists_choose)
                    : fits ? (usesUid || writes === "replace" ? S.uid_fit_hints[writes] : S.fit_append_hint)
                        : (usesUid ? S.uid_hints : S.if_exists_hints)[`${existing.tableMode}_${writes}`]}
            </Typography>
            {/* A table imported by kazamap, so choosing this also rewrites the table definition (the default does not change) */}
            {canFit && (
                <FormControlLabel
                    sx={{ display: "flex", ml: 0, mt: 0.5 }}
                    control={<Checkbox size="small" checked={fit} onChange={e => onFit(e.target.checked)} sx={{ p: 0.5 }} />}
                    label={<Typography variant="body2">{S.uid_fit}</Typography>}
                />
            )}
            {diffLines.map(l => (
                <Typography key={l.text} variant="caption" component="div" sx={{ color: l.color, mt: 0.5 }}>{l.text}</Typography>
            ))}
        </Box>
    )
}

/** How to write to an external table: do not import, append (INSERT without a key), update by key (ON CONFLICT), update by key and delete (DELETE rows whose key is not in the file) */
const EXTERNAL_WRITES = ["error", "insert", "upsert", "sync"] as const
type ExternalWrite = (typeof EXTERNAL_WRITES)[number]

/** Screen's way of writing -> if_exists and whether there is a key (insert is an append without a key, upsert an append with a key, sync is replace) */
export const ExternalWriteOf = (ifExists: ImportIfExists | null, key: string[] | null): ExternalWrite | null =>
    ifExists === null ? null : ifExists === "error" ? "error" : ifExists === "replace" ? "sync" : key === null ? "insert" : "upsert"

/**
 * How to write to an existing table that kazamap did not import (external table), and its description. Only rows are written (no adding columns, rebuilding or TRUNCATE).
 * The key is chosen from the table's primary key / UNIQUE (detail.conflict_keys) (only append if there is none). Deleting is an explicit choice with a description.
 * If privileges look missing, only a warning is shown (PG decides in the end). detail: undefined while reading, null if it cannot be read.
 */
export const ExternalWriteChoice = ({ ifExists, conflictKey, detail, onChange, listMode = false, keyIssue }: {
    ifExists: ImportIfExists | null
    conflictKey: string[] | null
    detail: TableDetail | null | undefined
    onChange: (v: ImportIfExists, key: string[] | null) => void
    listMode?: boolean
    /** Validation problem of the key (target.conflict_key), e.g. not among the imported columns, after renaming or dropping columns in step 3 */
    keyIssue?: string
}) => {
    const L = useImportLocale()
    const S = L.sync
    const E = S.external
    const candidates = detail?.conflict_keys ?? []
    // The chosen key (only if it fits the candidates)
    const sameKey = (a: string[], b: string[]) => a.length === b.length && a.every(c => b.includes(c))
    const key = conflictKey?.length ? candidates.find(k => sameKey(k, conflictKey)) ?? null : null
    // If update by key is chosen but the key does not fit the candidates (empty, or another table's key), treat it as not chosen yet (pressing sets the key)
    const chosen = ExternalWriteOf(ifExists, conflictKey)
    const write = (chosen === "upsert" || chosen === "sync") && detail && !key ? null : chosen
    const keyOf = (w: ExternalWrite) => w === "insert" || w === "error" ? null : key ?? candidates[0] ?? []
    const choose = (w: ExternalWrite) => onChange(w === "error" ? "error" : w === "sync" ? "replace" : "append", keyOf(w))
    const isPrimary = (k: string[]) => detail?.primary_kind === "primary_key" && !!detail.primary_columns && sameKey(k, detail.primary_columns)
    const keyLabel = (k: string[]) => `${k.join(", ")}${isPrimary(k) ? E.primary_suffix : E.unique_suffix}`
    // Some key columns allow NULL (UNIQUE): with update by key and delete, rows with an empty key are also deleted
    const nullableKey = !!key && key.some(c => detail?.columns?.find(x => x.name === c)?.not_null === false)
    // Required privileges (per way of writing). Not checked if privileges are unknown.
    const privileges = detail?.privileges
    const missing = !privileges || !write || write === "error" ? [] : [
        ...!privileges.insert ? ["INSERT"] : [],
        ...write !== "insert" && !privileges.update ? ["UPDATE"] : [],
        // Comparing values for update by key (IS DISTINCT FROM) and deciding rows to delete read the table
        ...write !== "insert" && !privileges.select ? ["SELECT"] : [],
        ...write === "sync" && !privileges.delete ? ["DELETE"] : [],
    ]
    const hint = !write || write === "error" ? (listMode && write === "error" ? S.skipped : E.choose)
        : write === "insert" ? E.hints.insert : E.hints[write].replace("{key}", key?.join(", ") || "…")
    return (
        <Box>
            <ToggleButtonGroup
                size="small"
                exclusive
                fullWidth
                value={write}
                onChange={(_e, v: ExternalWrite | null) => { if (v && EXTERNAL_WRITES.includes(v)) { choose(v) } }}
                sx={{ "& .MuiToggleButton-root": { textTransform: "none", py: 0.5 } }}
            >
                {EXTERNAL_WRITES.map(w => (
                    <ToggleButton key={w} value={w} disabled={(w === "upsert" || w === "sync") && !candidates.length}>{E.writes[w]}</ToggleButton>
                ))}
            </ToggleButtonGroup>
            <Typography variant="caption" component="div" sx={{ color: write && write !== "error" ? "text.secondary" : listMode && write === "error" ? "text.secondary" : "warning.main", mt: 0.5, whiteSpace: "pre-line" }}>
                {hint}
            </Typography>
            {detail !== undefined && !candidates.length && <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.5 }}>{E.no_key}</Typography>}
            {(write === "upsert" || write === "sync") && candidates.length > 1 && (
                <TextField
                    select
                    size="small"
                    fullWidth
                    label={S.key_columns}
                    value={key ? candidates.findIndex(k => sameKey(k, key)) : ""}
                    onChange={e => onChange(write === "sync" ? "replace" : "append", candidates[Number(e.target.value)] ?? [])}
                    sx={{ mt: 1 }}
                >
                    {candidates.map((k, i) => <MenuItem key={k.join("\u0000")} value={i} dense>{keyLabel(k)}</MenuItem>)}
                </TextField>
            )}
            {(write === "upsert" || write === "sync") && candidates.length === 1 && (
                <Typography variant="body2" sx={{ mt: 0.5 }}>{E.key.replace("{key}", keyLabel(candidates[0]))}</Typography>
            )}
            {(write === "upsert" || write === "sync") && keyIssue && (
                <Typography variant="caption" component="div" sx={{ color: "error.main", mt: 0.5 }}>{keyIssue}</Typography>
            )}
            {write === "sync" && (
                <Alert severity="warning" sx={{ py: 0, mt: 0.5 }}>
                    <Typography variant="caption">{[E.sync_warning, ...nullableKey ? [E.sync_null] : []].join(" ")}</Typography>
                </Alert>
            )}
            {missing.length > 0 && (
                <Typography variant="caption" component="div" sx={{ color: "warning.main", mt: 0.5 }}>{E.privileges.replace("{privileges}", missing.join(", "))}</Typography>
            )}
            {write && write !== "error" && <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.5, whiteSpace: "pre-line" }}>{E.dml_only}</Typography>}
        </Box>
    )
}

/** Table shape (normal table / keeps history). When writing to an existing table, that table's shape (cannot be changed). */
export const TableModeChoice = ({ value, onChange, disabled, table }: { value: ImportTableMode; onChange: (v: ImportTableMode) => void; disabled: boolean; table: string }) => {
    const L = useImportLocale()
    return (
        <Box>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.fields.table_mode}</Typography>
            <ToggleButtonGroup
                size="small"
                exclusive
                fullWidth
                value={value}
                disabled={disabled}
                onChange={(_e, v: ImportTableMode | null) => { if (v && IMPORT_TABLE_MODES.includes(v)) { onChange(v) } }}
                sx={{ "& .MuiToggleButton-root": { textTransform: "none", py: 0.5 } }}
            >
                {IMPORT_TABLE_MODES.map(m => <ToggleButton key={m} value={m}>{L.table_modes[m]}</ToggleButton>)}
            </ToggleButtonGroup>
            <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.5 }}>
                {L.table_mode_hints[value].replace("{name}", table || "…")}
            </Typography>
        </Box>
    )
}

/** Key to match rows of a table that keeps history (column names after import). When matching by the file's kz_uid, no key is needed. */
export const KeyColumnsField = ({ options, value, onChange, required, usesUid, error, hint }: {
    options: string[]
    value: string[]
    onChange: (v: string[]) => void
    required: boolean
    usesUid: boolean
    error?: string
    hint?: string
}) => {
    const L = useImportLocale()
    const S = L.sync
    if (usesUid) { return <Typography variant="caption" sx={{ color: "text.secondary" }}>{S.uid_key.replace("kz_uid", IMPORT_COLUMNS.uid)}</Typography> }
    return (
        <Autocomplete
            multiple
            freeSolo
            size="small"
            options={options}
            value={value}
            onChange={(_e, v) => onChange(v)}
            renderInput={params => (
                <TextField
                    {...params}
                    label={required ? `${S.key_columns} *` : S.key_columns}
                    error={!!error || (required && value.length === 0)}
                    helperText={error ?? hint ?? S.key_hint}
                    slotProps={{ ...params.slotProps, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                />
            )}
        />
    )
}

/**
 * Schedule (Sync tables; URL imports only). Shown in the "Schedule" tab of the table detail.
 * list: a list (registered with the same interval for each import target; the write mode is per target, so the description is combined into one).
 */
export const ScheduleSettings = ({ form, update, targets, list, whole = null, appendNoKey = false, external = false }: {
    form: ImportFormState
    update: Update
    targets: ImportTargets
    list?: boolean
    /** Whether the whole list (URL zip) is one schedule (null does not let the user choose = per table) */
    whole?: WholeScheduleState | null
    /** There is an append without a key to an external table (with a schedule rows would overlap; a warning, not blocking) */
    appendNoKey?: boolean
    /** A single-input file whose destination is an external table (the description says "update by key" etc.) */
    external?: boolean
}) => {
    const L = useImportLocale()
    const S = L.sync
    const effectiveIfExists = form.schedule.enabled && form.if_exists === "error" ? "replace" : form.if_exists
    const schedulePreset = SCHEDULE_PRESET_KEYS.find(k => IMPORT_SCHEDULE_PRESETS[k] === form.schedule.pattern) ?? CUSTOM_SCHEDULE
    const wholeOn = !!whole && !whole.blocked && form.schedule.whole !== false
    return (
        <Box>
            <FormControlLabel
                control={<Switch size="small" checked={form.schedule.enabled} onChange={e => update(s => ({ ...s, schedule: { ...s.schedule, enabled: e.target.checked } }))} />}
                label={<Typography variant="body2">{S.schedule}</Typography>}
            />
            {form.schedule.enabled && (
                <Stack spacing={1} sx={{ mt: 0.5 }}>
                    <TextField
                        select
                        size="small"
                        label={S.frequency}
                        value={schedulePreset}
                        onChange={e => {
                            const v = e.target.value as ImportSchedulePreset | typeof CUSTOM_SCHEDULE
                            update(s => ({ ...s, schedule: { ...s.schedule, pattern: v === CUSTOM_SCHEDULE ? s.schedule.pattern : IMPORT_SCHEDULE_PRESETS[v] } }))
                        }}
                    >
                        {SCHEDULE_PRESET_KEYS.map(k => <MenuItem key={k} value={k} dense>{S.frequencies[k]}</MenuItem>)}
                        <MenuItem value={CUSTOM_SCHEDULE} dense>{S.frequencies.custom}</MenuItem>
                    </TextField>
                    {schedulePreset === CUSTOM_SCHEDULE && (
                        <TextField
                            size="small"
                            label={S.cron}
                            value={form.schedule.pattern}
                            onChange={e => update(s => ({ ...s, schedule: { ...s.schedule, pattern: e.target.value } }))}
                            error={!IsScheduleCronPattern(form.schedule.pattern)}
                            // The time zone is the one decided in the AI draft, otherwise the browser's (same as the registration)
                            helperText={S.cron_hint.replace("{tz}", form.schedule.timezone ?? LocalTimeZone())}
                            slotProps={{ formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                        />
                    )}
                    {whole && (
                        <Box>
                            <RadioGroup
                                value={wholeOn ? "whole" : "table"}
                                onChange={e => update(s => ({ ...s, schedule: { ...s.schedule, whole: e.target.value === "whole" } }))}
                            >
                                <FormControlLabel value="whole" disabled={!!whole.blocked} control={<Radio size="small" />} label={<Typography variant="body2">{S.schedule_scope_whole}</Typography>} />
                                <FormControlLabel value="table" control={<Radio size="small" />} label={<Typography variant="body2">{S.schedule_scope_table}</Typography>} />
                            </RadioGroup>
                            {whole.blocked && (
                                <Typography variant="caption" component="div" sx={{ color: "warning.main", whiteSpace: "pre-line", overflowWrap: "anywhere" }}>
                                    {FormatText(S.whole_blocked, { reason: S.whole_blocked_reasons[whole.blocked.reason] })}
                                    {whole.blocked.items.length ? FormatText(L.paren, { text: whole.blocked.items.slice(0, 5).join(L.list_separator) + (whole.blocked.items.length > 5 ? FormatText(L.multi.results_more, { n: whole.blocked.items.length - 5 }) : "") }) : ""}
                                </Typography>
                            )}
                        </Box>
                    )}
                    {wholeOn
                        ? (
                            <TextField
                                size="small"
                                label={S.schedule_whole_name}
                                value={form.schedule.name ?? ""}
                                placeholder={whole && !whole.blocked ? whole.title : undefined}
                                onChange={e => update(s => ({ ...s, schedule: { ...s.schedule, name: e.target.value } }))}
                                helperText={"uid" in (whole && !whole.blocked ? whole.scenario : {}) ? S.schedule_whole_reuse : S.schedule_whole_name_hint}
                                disabled={!!whole && !whole.blocked && "uid" in whole.scenario}
                                slotProps={{ htmlInput: { maxLength: USER_SCENARIO_TITLE_MAX }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                            />
                        )
                        : list
                        ? <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{S.schedule_scenario_list}</Typography>
                        : (
                            <TextField
                                size="small"
                                label={S.schedule_scenario_name}
                                value={form.schedule.name ?? ""}
                                onChange={e => update(s => ({ ...s, schedule: { ...s.schedule, name: e.target.value } }))}
                                helperText={S.schedule_scenario_hint}
                                slotProps={{ htmlInput: { maxLength: USER_SCENARIO_TITLE_MAX }, formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                            />
                        )}
                    <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>
                        {[
                            wholeOn ? S.schedule_hint_whole : list ? S.schedule_hint_list : S.schedule_hint.replace("{mode}", (w => external && w && w !== "error" ? S.external.writes[w] : S.if_exists[effectiveIfExists])(ExternalWriteOf(form.if_exists, form.conflict_key ?? null))),
                            targets.sync.max_failures > 0 ? FormatText(S.schedule_stop, { n: targets.sync.max_failures }) : null,
                            targets.sync.notify ? S.schedule_notify : null,
                        ].filter(Boolean).join(" ")}
                    </Typography>
                    {appendNoKey && <Alert severity="warning" sx={{ py: 0 }}><Typography variant="caption" sx={{ whiteSpace: "pre-line" }}>{S.external.schedule_append}</Typography></Alert>}
                </Stack>
            )}
        </Box>
    )
}
