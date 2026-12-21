import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Autocomplete, Box, Button, Checkbox, Chip, Collapse, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, LinearProgress,
    MenuItem, Stack, Switch, TextField, Typography,
} from "@mui/material"
import _ from "ansuko"
import { ScenarioTitle } from "kazamap-shared/ingest/scenarios"
import { ScenarioOf, RasterReaders } from "kazamap-shared/plugin/registry"
import { IMPORT_EXCLUDE_ROWS, IMPORT_SOURCE_COLUMN, IMPORT_SPLIT_VERTICES_MAX, IMPORT_SPLIT_VERTICES_MIN } from "kazamap-shared/types/import"
import { WorldMeshCountInBBox, type WorldMeshLevel } from "kazamap-shared/plugin/global/world_mesh"
import { useState } from "react"
import { bboxOf } from "../query/state"
import { AiAssist } from "./ai_assist"
import { GeometrySettings, To4326Switch } from "./geometry_settings"
import { type InputReadOverride, InputReadKeysOf } from "./multi_plan"
import { SridStatusLine } from "./map_dialog"
import { ApplyColumnPreset, AvailableGeometryModes, CanSplit, CanTo4326, DefaultSplit, HEADER_ROW_OPTIONS, type ImportSplitForm, ImportIssueReason, IsSkippedSystemSource, NATIVE_FORMATS, PackText, UsesSourceUid } from "./plan"
import { PREVIEW_ENCODINGS } from "./preview"
import { ColumnPresetNotices, ColumnsEditor, ExternalWriteChoice, ExternalWriteOf, IfExistsChoice, Item, KeyColumnsField, MeshLevelSelect, NEW_SCHEMA, NewSchemaValue, TableModeChoice } from "./settings"
import { type ImportState, TEXT_FORMATS } from "./use_import_state"

// Parts of the right pane of the import screen: the settings of the selected destination (destination table).
// Laid out as tabs of the detail of step 3 (detail_view.tsx): Basic = table name, write mode, table structure, merging several files / Columns = column settings /
// Position = position info, spatial reference system, world grid square / Reading and SQL use the parts of settings.tsx and transform.tsx directly from detail_view.tsx.
// For a file with a single input it is the destination of the form; for a list, the destination selected on the left (settings are per destination; only the items changed become that destination's override)

// Ways of writing to an existing table (not "do not import" and not "not chosen yet")
const WRITES_EXISTING: (string | null)[] = ["replace", "append"]

const styles = {
    head: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.75rem 1rem",
    },
    headRow: {
        display: "flex",
        alignItems: "flex-start",
        flexWrap: "wrap",
        gap: "0.5rem",
    },
    notices: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.5rem 1rem",
    },
} satisfies StyleSet

type ExistingOption = ImportState["existingTables"][number]

/**
  * Table name field (with candidates of existing tables imported by kazamap; choosing one also sets the schema).
  * commitOnBlur: decides when typing ends (leaving the field or Enter) (for a list: so that a name that matches another destination while still typing does not merge them)
 */
const TableNameInput = ({ value, options, onCommit, onPick, commitOnBlur, error, helperText }: {
    value: string
    options: ExistingOption[]
    onCommit: (v: string) => void
    onPick: (t: ExistingOption) => void
    commitOnBlur: boolean
    error: boolean
    helperText?: string
}) => {
    const L = useImportLocale()
    const [text, setText] = useState(value)
        // Follow changes from outside (compared with the previous value while rendering)
    const [prev, setPrev] = useState(value)
    if (prev !== value) {
        setPrev(value)
        setText(value)
    }
    const commit = (v: string) => { if (v !== value) { onCommit(v) } }
    return (
        <Autocomplete
            freeSolo
            size="small"
            sx={{ flex: 1, minWidth: "12rem" }}
            options={options}
            groupBy={t => t.schema}
            getOptionLabel={t => typeof t === "string" ? t : t.table}
            getOptionKey={t => typeof t === "string" ? t : t.key}
            value={null}
            inputValue={text}
            onInputChange={(_e, v, reason) => {
                if (reason !== "input" && reason !== "clear") { return }
                setText(v)
                if (!commitOnBlur) { onCommit(v) }
            }}
            onChange={(_e, v) => {
                if (v && typeof v !== "string") { setText(v.table); onPick(v) }
                else if (typeof v === "string") { commit(v) }
            }}
            renderInput={params => (
                <TextField
                    {...params}
                    label={L.pane.table_label}
                    error={error}
                    helperText={helperText}
                    onBlur={() => { if (commitOnBlur) { commit(text) } }}
                    slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps?.htmlInput, style: { fontFamily: "monospace", fontWeight: 700 } } }}
                />
            )}
        />
    )
}

/** Table name row (schema, name, write mode badge). When a new schema is chosen, the field for its name */
export const TargetHeader = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const M = L.multi
    const { target, form, base, listMode, active } = s
    if (!target || !form || !base) { return null }
    const schemas = s.targets.data?.schemas ?? []
    const canCreate = !!s.targets.data?.can_create_schema
        // List: the row's schema (the whole's default if none). A new schema can be created per destination, and a new schema being created for another destination can also be chosen
    const creates = listMode ? target.newSchema : form.create_schema
    const schemaValue = !listMode ? target.schemaChoice ?? "" : creates ? NewSchemaValue(target.schema) : target.schema
    const newSchemaLabel = (name: string) => L.fields.new_schema_named.replace("{name}", name || "…")
        // New schemas that can be chosen (an empty name being typed counts only for this destination)
    const newSchemas = listMode ? _.uniq([...s.newSchemas, ...creates ? [target.schema] : []]) : []
        // Validation of a destination that creates a schema (list; name shape, etc.)
    const creator = listMode && creates ? s.dests.find(g => g.createsSchema && g.schema === target.schema) : undefined
    const schemaIssue = (i => i ? ImportIssueReason(L, i) : undefined)(creator?.validation.byPath.get("target.schema"))
        // The new schema name is the same as an existing schema (if it can be chosen, choose it; if not = a kazamap schema or one that cannot be CREATEd in, change the name)
    const nameTaken = !creates || !target.schema ? null : schemas.includes(target.schema) ? M.schema_exists
        : (s.targets.data?.existing_schemas ?? []).includes(target.schema) ? M.schema_reserved : null
    const tableIssue = listMode ? (!target.table.trim() ? L.steps.detail.name_required : undefined) : s.issue("target.table")
    const group = listMode ? s.activeGroup : s.dests[0]
        // External table: update by key, update by key + delete
    const externalWrite = group?.external && group.dest !== "new" ? ExternalWriteOf(group.dest, group.conflictKey) : null
    const badge = !group ? M.badges.off : group.problem === "not_imported" ? L.pane.badge_unwritable : group.problem === "exists" ? M.badges.exists
        : externalWrite === "upsert" || externalWrite === "sync" ? L.sync.external.writes[externalWrite] : M.badges[group.dest]
    return (
        <Box style={styles.head}>
            {s.targets.data && schemas.length === 0 && !canCreate && !s.externalSchemas.length && <Typography variant="body2" sx={{ color: "error.main" }}>{L.no_target}</Typography>}
            <Box style={styles.headRow}>
                <TextField
                    select
                    size="small"
                    label={L.fields.schema}
                    value={schemaValue}
                    onChange={e => s.setTargetSchema(e.target.value)}
                    sx={{ width: "9rem", flexShrink: 0 }}
                >
                    {schemas.map(n => <MenuItem key={n} value={n} dense>{n}</MenuItem>)}
                    {/* A schema that cannot be CREATEd in but has external tables that can be written to (only its existing tables can be written to) */}
                    {s.externalSchemas.map(n => <MenuItem key={n} value={n} dense>{L.pane.schema_existing_only.replace("{schema}", n)}</MenuItem>)}
                    {newSchemas.map(n => <MenuItem key={NewSchemaValue(n)} value={NewSchemaValue(n)} dense>{newSchemaLabel(n)}</MenuItem>)}
                    {canCreate && <MenuItem value={NEW_SCHEMA} dense>{L.fields.new_schema}</MenuItem>}
                </TextField>
                <TableNameInput
                    key={listMode ? active?.key ?? "" : "single"}
                    value={target.table}
                    options={s.existingTables}
                    commitOnBlur={listMode}
                    onCommit={v => s.setTargetTable(v)}
                    onPick={t => s.setTargetTable(t.table, t.schema)}
                    error={!!tableIssue}
                    helperText={tableIssue ?? (s.existingTables.length && !target.table ? L.sync.existing_hint : undefined)}
                />
                <Chip size="small" label={badge} color={group?.problem === "exists" || group?.problem === "not_imported" ? "warning" : group ? "primary" : "default"} variant="outlined" sx={{ mt: 1 }} />
                {/* View on the map (the map opens in a dialog only when checking) */}
                <Button size="small" startIcon={<Icon.Map />} onClick={() => s.openMap()} sx={{ mt: 0.5, flexShrink: 0 }}>{L.pane.open_map}</Button>
            </Box>
            {creates && (
                <TextField
                    size="small"
                    label={L.fields.new_schema_name}
                    value={target.schema}
                    onChange={e => s.renameTargetSchema(e.target.value)}
                    error={!!(listMode ? schemaIssue : s.issue("target.schema")) || !!nameTaken}
                    helperText={(listMode ? schemaIssue : s.issue("target.schema")) ?? nameTaken ?? (listMode ? M.schema_new_note : undefined)}
                    slotProps={{ formHelperText: { sx: { whiteSpace: "pre-line" } } }}
                />
            )}
        </Box>
    )
}

/**
  * Write mode: create a new table / if a table of the same name exists, do not import, replace or append (for a table that cannot be written to, use another name). A table that keeps history has a key.
  * An external table (not imported by kazamap) can be appended to, updated by key, or updated by key + delete (rows only)
 */
export const WriteModeItem = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const P = L.pane
    const { target, form, listMode } = s
    if (!target || !form) { return null }
    const ex = target.existing
    const group = listMode ? s.activeGroup : s.dests[0]
    const usesUid = listMode ? s.activeGroup?.usesUid ?? UsesSourceUid(form.columns) : !form.reference && UsesSourceUid(form.columns)
    const tableMode = ex?.external ? "plain" : ex?.imported && WRITES_EXISTING.includes(target.ifExists) ? ex.tableMode : form.table_mode
    const label = `${target.schema}.${target.table.trim()}`
    return (
        <Item title={P.items.how}>
            {form.reference ? <Typography variant="body2">{P.reference_how}</Typography>
                : !ex ? (
                    <Typography variant="body2">{tableMode === "append" ? P.new_table_append : P.new_table}</Typography>
                ) : ex.external ? (
                    <>
                        <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{FormatText(P.exists, { table: label, kind: P.table_kind.external })}</Typography>
                        <ExternalWriteChoice
                            ifExists={target.ifExists}
                            conflictKey={listMode ? group?.conflictKey ?? null : form.conflict_key ?? null}
                            detail={s.externalDetail}
                            onChange={s.setTargetWrite}
                            listMode={listMode}
                            keyIssue={(i => i ? ImportIssueReason(L, i) : undefined)(
                                group?.validation.issues.find(i => i.path[0] === "target" && i.path[1] === "conflict_key"))}
                        />
                    </>
                ) : !ex.imported ? (
                    <Alert severity="error" sx={{ py: 0 }} action={<Button size="small" onClick={() => s.setTargetTable(s.freeTableName)}>{P.rename_to.replace("{name}", s.freeTableName)}</Button>}>
                        <Typography variant="caption">{P.not_imported.replace("{table}", label)}</Typography>
                    </Alert>
                ) : (
                    <>
                        <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>{FormatText(P.exists, { table: label, kind: P.table_kind[ex.tableMode] })}</Typography>
                        <IfExistsChoice
                            existing={ex}
                            ifExists={target.ifExists}
                            onChange={s.setTargetIfExists}
                            usesUid={usesUid}
                            fit={form.fit_columns}
                            onFit={v => s.update(f => ({ ...f, fit_columns: v }))}
                            columnDiff={listMode ? null : s.columnDiff}
                            listMode={listMode}
                            geometryNone={form.geometry.mode === "none"}
                        />
                    </>
                )}
            {group?.createsSchema && listMode && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.multi.creates_schema}</Typography>}
            <TableKeysField s={s} />
        </Item>
    )
}

/**
  * Key field of a table that keeps history (under the write mode; not shown unless the table keeps history). The list's detail panel summarizes the write mode, so only this is shown
 */
export const TableKeysField = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const { target, form, listMode } = s
    if (!target || !form || form.reference) { return null }
    const ex = target.existing
    const group = listMode ? s.activeGroup : s.dests[0]
        // When writing to an existing table, use that table's shape (if it differs, the server rejects it with table_mode_mismatch)
    const writesExisting = !!ex?.imported && WRITES_EXISTING.includes(target.ifExists)
        // An external table is always plain (the history shape and the key field are not used; the key is chosen from the primary key / UNIQUE in the write mode choice)
    const tableMode = ex?.external ? "plain" : writesExisting ? ex.tableMode : form.table_mode
    if (tableMode !== "append") { return null }
    const usesUid = listMode ? s.activeGroup?.usesUid ?? UsesSourceUid(form.columns) : UsesSourceUid(form.columns)
    const keyOptions = listMode ? s.keyOptions : [...form.columns.filter(c => c.include).map(c => c.name), ...form.lookups.map(l => l.name)]
    const keys = listMode ? s.activeGroup?.keys ?? form.key_columns : form.key_columns
    return (
        <KeyColumnsField
            options={keyOptions}
            value={keys}
            onChange={s.setTargetKeys}
            required={writesExisting || form.schedule.enabled}
            usesUid={usesUid}
            error={listMode ? undefined : s.issue("key_columns") ?? s.issue("key_columns.0")}
            hint={listMode && form.source_column && (group?.inputs.length ?? 0) > 1 ? `${L.sync.key_hint} ${L.multi.key_no_source_column.replace("kz_source", IMPORT_SOURCE_COLUMN)}` : undefined}
        />
    )
}

/** The "Same as the table" option (does not collide with PREVIEW_ENCODINGS or the value of the header row) */
const SAME = "\u0000same"

/**
  * Per-file reading (source.input_reads of the Plan): encoding, number of header rows, skipped rows.
  * An item set to "Same as the table" follows the destination's reading settings (only the items that were changed are kept in the row)
 */
export const InputReadsDialog = ({ s, input, label, onClose }: { s: ImportState, input: string, label: string, onClose: () => void }) => {
    const L = useImportLocale()
    const M = L.multi
    const [reads, setReads] = useState<InputReadOverride>(() => s.multi?.rows.find(r => r.input === input)?.reads ?? {})
    const { form } = s
    if (!form) { return null }
    const keys = InputReadKeysOf(form.format)
    const set = <K extends keyof InputReadOverride>(key: K, value: InputReadOverride[K] | typeof SAME) =>
        setReads(r => value === SAME ? _.omit(r, key) as InputReadOverride : { ...r, [key]: value })
    const same = (value: string) => M.reads_same.replace("{value}", value)
    const headerLabel = (v: string) => v === "" ? L.fields.header_auto : v === "1" ? L.fields.header_yes : v === "0" ? L.fields.header_no : L.fields.header_n.replace("{n}", v)
    const excludeLabel = (v: readonly string[]) => v.length ? v.map(e => L.exclude_rows[e as keyof typeof L.exclude_rows]).join(L.list_separator) : M.reads_none
    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle>{M.reads_title.replace("{input}", label)}</DialogTitle>
            <DialogContent dividers>
                <Stack sx={{ gap: 2 }}>
                    <Typography variant="body2" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{M.reads_note}</Typography>
                    {keys.includes("encoding") && (
                        <TextField select size="small" label={L.fields.encoding} value={reads.encoding ?? SAME} onChange={e => set("encoding", e.target.value)}>
                            <MenuItem value={SAME} dense>{same(form.encoding ?? M.reads_detect)}</MenuItem>
                            {PREVIEW_ENCODINGS.map(e => <MenuItem key={e} value={e} dense>{e}</MenuItem>)}
                        </TextField>
                    )}
                    {keys.includes("header_rows") && (
                        <TextField select size="small" label={L.fields.header_rows} value={reads.header_rows ?? SAME} onChange={e => set("header_rows", e.target.value)}>
                            <MenuItem value={SAME} dense>{same(headerLabel(form.header_rows))}</MenuItem>
                            {["1", ...HEADER_ROW_OPTIONS, "0"].map(n => <MenuItem key={n} value={n} dense>{headerLabel(n)}</MenuItem>)}
                        </TextField>
                    )}
                    {keys.includes("exclude_rows") && (
                        <Box>
                            <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{L.fields.exclude_rows}</Typography>
                            <FormControlLabel
                                control={<Checkbox size="small" checked={!reads.exclude_rows} onChange={e => set("exclude_rows", e.target.checked ? SAME : form.exclude_rows)} />}
                                label={<Typography variant="body2">{same(excludeLabel(form.exclude_rows))}</Typography>}
                            />
                            {reads.exclude_rows && (
                                <Stack direction="row" sx={{ flexWrap: "wrap", columnGap: 1, pl: 3 }}>
                                    {IMPORT_EXCLUDE_ROWS.map(e => (
                                        <FormControlLabel
                                            key={e}
                                            control={<Checkbox
                                                size="small"
                                                checked={reads.exclude_rows!.includes(e)}
                                                onChange={ev => set("exclude_rows", IMPORT_EXCLUDE_ROWS.filter(x => x === e ? ev.target.checked : reads.exclude_rows!.includes(x)))}
                                            />}
                                            label={<Typography variant="body2">{L.exclude_rows[e]}</Typography>}
                                        />
                                    ))}
                                </Stack>
                            )}
                        </Box>
                    )}
                </Stack>
            </DialogContent>
            <DialogActions>
                {/* The per-file SQL (column mapping) is not cleared here */}
                <Button onClick={() => setReads(r => r.transform ? { transform: r.transform } : {})} disabled={Object.keys(_.omit(reads, ["transform"])).length === 0} sx={{ mr: "auto" }}>{M.reads_reset}</Button>
                <Button onClick={onClose}>{M.reads_cancel}</Button>
                <Button variant="contained" onClick={() => { s.setInputReads(input, reads); onClose() }}>{M.reads_apply}</Button>
            </DialogActions>
        </Dialog>
    )
}

/**
  * Position info: CRS state and "Fit on the map" (candidates are in the map dialog), and the method (GeometrySettings). For a table without coordinate columns, how to give a position and a sample of the columns found and the number that can be joined.
  * A destination that merges files of different CRS shows "Convert to 4326 and merge" (regardless of the CRS of the file being shown)
 */
export const PositionItem = ({ s, mixedSrids }: { s: ImportState, mixedSrids: number[] }) => {
    const L = useImportLocale()
    const P = L.pane
    const { form, shownResult } = s
    if (!form) { return null }
    const g = form.geometry
        // When the CRS cannot be decided from the file (there are candidates), "Fit on the map"; when decided, "Check on the map"
    const resolve = g.mode !== "none" && !!s.assist.candidates
    const pending = s.confirmNeeded || s.needsSrid
    const setGeometry = (patch: Partial<typeof g>) => s.update(f => ({ ...f, geometry: { ...f.geometry, ...patch } }))
    return (
        <Item title={P.items.position}>
            {s.sridStatus && (
                <Stack direction="row" sx={{ alignItems: "center", gap: 1 }}>
                    <Box sx={{ flex: 1, minWidth: 0 }}><SridStatusLine s={s} /></Box>
                    {g.mode !== "none" && (
                        <Button size="small" variant={resolve && pending ? "contained" : "text"} startIcon={<Icon.Map />} onClick={() => s.openMap()} sx={{ flexShrink: 0 }}>
                            {resolve ? P.resolve_map : P.check_map}
                        </Button>
                    )}
                </Stack>
            )}
            <GeometrySettings
                bare
                geometry={g}
                setGeometry={setGeometry}
                modes={AvailableGeometryModes().filter(m => m !== "native" || shownResult?.columns.some(c => c.geometry) || NATIVE_FORMATS.includes(form.format))}
                sources={(shownResult?.columns ?? []).filter(c => !c.geometry).map(c => c.name)}
                fileSrid={s.fileSrid.srid}
                issue={s.issue}
                guess={s.assist.inspected ? s.assist.inspected.guess : undefined}
                candidates={null}
                confirmNeeded={s.confirmNeeded}
                references={s.targets.data?.references}
                valuesOf={s.valuesOf}
                showColumnName={false}
                to4326={false}
            />
            {mixedSrids.length > 1 && (
                <Alert severity={g.to4326 ? "success" : "warning"} sx={{ py: 0 }}>
                    <Typography variant="caption" component="div" sx={{ whiteSpace: "pre-line" }}>{P.mixed_crs.replace("{srids}", mixedSrids.join(L.list_separator))}</Typography>
                    <To4326Switch geometry={g} setGeometry={setGeometry} hint={P.mixed_crs_hint} />
                </Alert>
            )}
        </Item>
    )
}

/** Columns: the line "Import N / M columns" and "Edit columns" (name, type, whether to import, normalization, name columns). defaultOpen: kept open (the Columns tab of step 3) */
export const ColumnsItem = ({ s, defaultOpen = false }: { s: ImportState, defaultOpen?: boolean }) => {
    const L = useImportLocale()
    const P = L.pane
    const [open, setOpen] = useState(defaultOpen)
    const { form, shownResult } = s
    if (!form) { return null }
    const usesUid = UsesSourceUid(form.columns)
    const included = form.columns.filter(c => c.include && !IsSkippedSystemSource(c.source, usesUid)).length
    const edited = s.listMode && !!s.active?.owner.override?.columns
    const naming = edited ? P.columns_case.edited : s.snake ? P.columns_case.lower : P.columns_case.source
    return (
        <Item title={P.items.columns}>
            <Stack direction="row" sx={{ alignItems: "center", gap: 1 }}>
                <Typography variant="body2" sx={{ flex: 1 }}>
                    {FormatText(P.columns_summary, { n: included, total: form.columns.length, case: naming })}
                </Typography>
                <Button size="small" onClick={() => setOpen(o => !o)} endIcon={open ? <Icon.Collapse /> : <Icon.Expand />}>{open ? P.columns_close : P.columns_edit}</Button>
            </Stack>
            <Collapse in={open} unmountOnExit>
                <ColumnsEditor
                    bare
                    presetNotices={false}
                    form={form}
                    update={s.update}
                    preview={shownResult}
                    sample={s.sample}
                    samplesOf={s.samplesOf}
                    snake={s.snake}
                                        // For a list, the table of the destination being selected (can also be changed in the bulk settings)
                    onSnakeChange={s.listMode ? s.changeListSnake : s.changeSnake}
                    keepLabels={s.keepLabels}
                    onKeepLabelsChange={s.listMode ? s.changeListKeepLabels : s.setKeepLabels}
                    aliases={s.aliases}
                    translated={s.translated}
                    onDismissAlias={s.dismissAlias}
                    issue={s.issue}
                    presets={s.presets}
                    onApplyPreset={p => s.update(f => ApplyColumnPreset(f, p))}
                />
            </Collapse>
        </Item>
    )
}

/** Table structure (normal / keeps history; when writing to an existing table, that table's shape) */
export const TableStructureItem = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const { form, target } = s
    if (!form || !target || form.reference) { return null }
        // When writing to an existing table (a kazamap table or an external table), that table's shape (an external table is always a normal table)
    const writesExisting = !!(target.existing?.imported || target.existing?.external) && WRITES_EXISTING.includes(target.ifExists)
    return (
        <Item title={L.steps.detail.structure}>
            <TableModeChoice
                value={writesExisting ? target.existing!.tableMode : form.table_mode}
                onChange={v => s.update(f => ({ ...f, table_mode: v }))}
                disabled={writesExisting}
                table={target.table}
            />
        </Item>
    )
}

/**
  * Spatial reference system: the CRS of the files that go in, and conversion to 4326 (default ON; can be turned OFF per table).
  * When writing to an existing table, it follows that table's SRID (no switch is shown)
 */
export const SridItem = ({ s, srids }: { s: ImportState, srids: number[] }) => {
    const L = useImportLocale()
    const D = L.steps.detail
    const { form, target } = s
    if (!form || !target || form.reference) { return null }
    const g = form.geometry
    const setGeometry = (patch: Partial<typeof g>) => s.update(f => ({ ...f, geometry: { ...f.geometry, ...patch } }))
    const writesExisting = !!target.existing?.imported && WRITES_EXISTING.includes(target.ifExists)
    const existingSrid = writesExisting ? s.existingTables.find(t => t.schema === target.schema && t.table === target.table.trim())?.geometry.find(c => c.name === (g.column.trim() || "geom"))?.srid ?? 0 : 0
    const from = srids.length ? srids.map(n => `EPSG:${n}`).join(" · ") : null
        // Files of different CRS are merged, so the Plan converts to 4326 automatically. The display follows the Plan
    const auto = !!s.activeGroup?.warnings.includes("to4326_auto")
    const on = existingSrid > 0 ? existingSrid === 4326 : auto || !!g.to4326
    return (
        <Item title={D.srid_title}>
            {g.mode === "none" ? <Typography variant="body2" sx={{ color: "text.secondary" }}>{D.srid_none}</Typography> : (
                <Stack sx={{ gap: 0.5 }}>
                    <Typography variant="body2" sx={{ fontFamily: "monospace" }}>
                        {from ?? "—"}{on ? " ➔ EPSG:4326" : D.srid_keep}
                    </Typography>
                    {existingSrid > 0
                        ? <Typography variant="caption" sx={{ color: "text.secondary" }}>{D.to4326_existing.replace("{srid}", String(existingSrid))}</Typography>
                        : (CanTo4326(g, s.fileSrid.srid) || srids.length > 1 || g.mode === "native") && <To4326Switch geometry={auto ? { ...g, to4326: true } : g} setGeometry={setGeometry} />}
                </Stack>
            )}
        </Item>
    )
}

/**
  * Split by world grid square (split of the Plan; the "Other" tab): level, upper limit of vertices, and the names of the 2 columns to add. Not split for a table without position or one that keeps history
  * (when writing to an existing table, it looks at that table's shape). The row count depends on the shapes, so as a guide it shows the number of squares covered by the bounding box of each sample shape
  * (only for samples shown on the map = when the SRID is known. Shapes that become empty when cut by squares or are split by vertex count are not counted)
 */
export const SplitItem = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const D = L.steps.detail
    const { form, target } = s
    if (!form || form.reference || form.geometry.mode === "none") { return null }
    const writesExisting = !!target?.existing?.imported && WRITES_EXISTING.includes(target.ifExists)
    const can = CanSplit({ geometry: form.geometry, table_mode: writesExisting ? target!.existing!.tableMode : form.table_mode })
    const split = can ? form.split ?? null : null
    const sample = s.assist.features?.fc.features ?? []
    const guess = split && sample.length
                // A shape that crosses the antimeridian is the union of two boxes
        ? sample.reduce((n, f) => (boxes => n + (boxes ? Math.max(1, _.sumBy(boxes, b => WorldMeshCountInBBox(b, split.level as WorldMeshLevel))) : 0))(bboxOf({ type: "FeatureCollection", features: [f] } as Parameters<typeof bboxOf>[0])), 0)
        : null
    const set = (patch: Partial<ImportSplitForm>) => s.update(f => ({ ...f, split: { ...(f.split ?? DefaultSplit()), ...patch } }))
    const name = (key: "code_column" | "part_column") => (
        <TextField
            size="small"
            label={D[`split_${key}`]}
            value={split![key]}
            onChange={e => set({ [key]: e.target.value })}
            error={!!s.issue(`split.${key}`)}
            helperText={s.issue(`split.${key}`)}
            slotProps={{ htmlInput: { style: { fontFamily: "monospace" } } }}
        />
    )
    return (
        <Item title={D.split_title}>
            <FormControlLabel
                control={<Switch size="small" checked={!!split} disabled={!can} onChange={e => s.update(f => ({ ...f, split: e.target.checked ? f.split ?? DefaultSplit() : null }))} />}
                label={<Typography variant="body2">{D.split_switch}</Typography>}
            />
            <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{can ? D.split_hint : D.split_append}</Typography>
            {split && (
                <Stack sx={{ gap: 1.5, mt: 1 }}>
                    <MeshLevelSelect value={split.level} onChange={level => set({ level })} />
                    {guess !== null && (
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            {FormatText(D.split_estimate, { rows: sample.length, n: guess })}
                        </Typography>
                    )}
                    <TextField
                        size="small"
                        type="number"
                        label={D.split_max_vertices}
                        value={String(split.max_vertices)}
                        onChange={e => set({ max_vertices: Number(e.target.value) })}
                        error={!!s.issue("split.max_vertices")}
                        helperText={s.issue("split.max_vertices") ?? D.split_max_vertices_hint}
                        slotProps={{ htmlInput: { min: IMPORT_SPLIT_VERTICES_MIN, max: IMPORT_SPLIT_VERTICES_MAX } }}
                    />
                    {name("code_column")}
                    {name("part_column")}
                </Stack>
            )}
        </Item>
    )
}

/** Merging several files (when 2 or more files go into one table): whether to add kz_source (a column with the original file name) */
export const MergeItem = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const D = L.steps.detail
    const { form } = s
    const group = s.listMode ? s.activeGroup : null
    if (!form || !group || group.inputs.length < 2) { return null }
    return (
        <Item title={FormatText(D.merge_title, { n: group.inputs.length })}>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>{D.merge_hint}</Typography>
            {/* kz_source is not added to an external table, so the switch is not shown */}
            {!group.external && (
                <FormControlLabel
                    control={<Switch size="small" checked={!!form.source_column && !form.transform.trim()} disabled={group.tableMode === "append" || !!form.transform.trim()} onChange={e => s.update(f => ({ ...f, source_column: e.target.checked }))} />}
                    label={<Typography variant="body2">{L.pane.source_column.replace("kz_source", IMPORT_SOURCE_COLUMN)}</Typography>}
                />
            )}
        </Item>
    )
}

/** Notices at the top right: cannot be read, being uploaded, URL sample, imported as reference data, settings changed on this table (back to the guess) */
export const TopNotices = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const M = L.multi
    const { form, listMode } = s
    if (!form) { return null }
    const owner = listMode ? s.active?.owner : null
    return (
        <Box style={styles.notices}>
            {s.read?.error && s.read.key === s.readKey && <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>{s.read.error}</Alert>}
            {/* A format the server reads: wait for the preview until the upload finishes */}
            {s.staged && s.stagedProgress !== null && (
                <Alert severity="info" sx={{ py: 0 }}>
                    <Typography variant="caption" component="div">{L.staging.replace("{p}", String(Math.round(s.stagedProgress * 100)))}</Typography>
                    <LinearProgress variant="determinate" value={s.stagedProgress * 100} sx={{ my: 0.5 }} />
                    <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{L.staging_note} {L.upload_resume}</Typography>
                </Alert>
            )}
            {s.picked?.truncated && <Alert severity="info" sx={{ py: 0 }}>{L.url.head_only}</Alert>}
            {/* The scenario chosen at the entry did not match this file (missing columns or a different format) */}
            {s.scenarioMissed && (
                <Alert severity="warning" sx={{ py: 0 }} onClose={s.closeScenarioMissed}>{L.scenario_entry.missed.replace("{title}", s.scenarioMissed)}</Alert>
            )}
            {form.reference && (
                <Alert severity="success" sx={{ py: 0 }} action={<Button size="small" onClick={s.cancelReference}>{L.reference.use_plain}</Button>}>
                    {L.reference.using.replace("{title}", (p => p ? ScenarioTitle(p, L.pack_text_locale) : form.reference!.scenario)(ScenarioOf(form.reference.scenario)))}
                    {s.exists && <Typography variant="caption" component="div">{L.reference.replace}</Typography>}
                    {/* Confirmation of the terms of use (like the automatic fetch of open data, it cannot be sent until the checkbox is checked) */}
                    {s.needsLicenseConfirm && (
                        <FormControlLabel
                            control={<Checkbox size="small" checked={s.licenseConfirmed} onChange={e => s.setLicenseConfirmed(e.target.checked)} />}
                            label={<Typography variant="body2">{L.reference.license_confirm}</Typography>}
                        />
                    )}
                </Alert>
            )}
            {/* The applied whole scenario. A list shows it above the list of step 3 (WholeScenarioNotices), so this is only for a file with a single input */}
            {s.wholeScenario && !s.listMode && (
                <Alert severity="success" sx={{ py: 0 }} action={<Button size="small" onClick={s.cancelWholeScenario}>{L.user_scenario.use_plain}</Button>}>
                    {FormatText(L.user_scenario.whole_using, { title: s.wholeScenario.title, n: s.wholeScenario.applied })}
                    {s.wholeScenario.missed.length > 0 && (
                        <Typography variant="caption" component="div">{FormatText(L.user_scenario.whole_missed, { tables: s.wholeScenario.missed.join(L.list_separator) })}</Typography>
                    )}
                </Alert>
            )}
            {/* Importing with a saved scenario (settings can be changed; once changed, the scenario marker is not shown) */}
            {form.userScenario && (
                <Alert severity={s.userScenarioEdited ? "warning" : "success"} sx={{ py: 0 }} action={<Button size="small" onClick={s.cancelUserScenario}>{L.user_scenario.use_plain}</Button>}>
                    {(s.userScenarioEdited ? L.user_scenario.edited : L.user_scenario.using).replace("{title}", form.userScenario.title)}
                </Alert>
            )}
            {/* List: if this destination has its own settings (changed items), they can be reset to the guess */}
            {owner?.override && (
                <Alert severity="info" sx={{ py: 0 }} action={<Button size="small" onClick={s.resetActive}>{M.override_reset}</Button>}>
                    <Typography variant="caption">{M.override_set}</Typography>
                </Alert>
            )}
        </Box>
    )
}

/**
  * Notices (below the columns) and AI: raster readers of region packs, the range of xlsx, header rows, reference data, column presets, AI assist.
  * ai={false}: do not show the AI banner and column presets (the detail panel of step 3; AI is a button in each tab, presets are in the Columns tab)
 */
export const HintNotices = ({ s, ai = true }: { s: ImportState, ai?: boolean }) => {
    const L = useImportLocale()
    const { form, preview, shownResult, listMode } = s
    if (!form || !preview) { return null }
    const probe = shownResult?.probe
    return (
        <Box style={styles.notices}>
            {s.readerRaster && (
                <Alert severity="info" sx={{ py: 0 }} action={<Button size="small" onClick={() => s.startRaster(preview.file, s.readerRaster!)}>{L.hints.reader_raster_open}</Button>}>
                    {L.hints.reader_raster
                        .replace("{label}", PackText(L, RasterReaders().find(r => r.id === s.readerRaster!.format)?.label))
                        .replace("{classes}", s.readerRaster.entries.join(L.list_separator))}
                </Alert>
            )}
            {probe?.suggestedRange && form.range === probe.suggestedRange && (
                <Alert severity="info" sx={{ py: 0 }}>
                    {L.hints.xlsx_range.replace("{row}", String(probe.suggestedHeaderRow)).replace("{range}", probe.suggestedRange)}
                    {(probe.suggestedHeaderRows ?? 1) > 1 && ` ${L.hints.xlsx_header_rows.replace("{n}", String(probe.suggestedHeaderRows))}`}
                    {probe.suggestedExcludeRows.length > 0 && ` ${L.hints.xlsx_exclude.replace("{rows}", probe.suggestedExcludeRows.map(e => L.exclude_rows[e]).join(L.list_separator))}`}
                </Alert>
            )}
            {TEXT_FORMATS.includes(form.format) && (probe?.suggestedHeaderRows ?? 1) > 1 && form.header_rows === String(probe?.suggestedHeaderRows) && (
                <Alert severity="info" sx={{ py: 0 }}>{FormatText(L.hints.text_header_rows, { n: probe?.suggestedHeaderRows ?? "" })}</Alert>
            )}
            {/* Also shown for a list (importing as reference data imports the file being shown; cancelling goes back to the list) */}
            {s.referenceFile && !form.reference && !form.userScenario && (
                <Alert severity="info" sx={{ py: 0 }} action={<Button size="small" onClick={s.applyReference}>{L.reference.use}</Button>}>
                    {L.reference.detected.replace("{title}", ScenarioTitle(s.referenceFile, L.pack_text_locale))}
                </Alert>
            )}
            {/* Saved scenarios that match (listed newest first for the user to choose; never applied automatically) */}
            {s.userScenarioMatches.map(r => (
                <Alert key={r.uid} severity="info" sx={{ py: 0 }} action={<Button size="small" onClick={() => s.applyUserScenario(r)}>{L.user_scenario.use}</Button>}>
                    {FormatText(L.user_scenario.detected, { title: r.title, name: r.created_user_name ?? L.user_scenario.unknown_user })}
                </Alert>
            ))}
            {ai && !form.reference && <ColumnPresetNotices presets={s.presets} onApplyPreset={p => s.update(f => ApplyColumnPreset(f, p))} />}
            {ai && s.result && s.options && (
                <AiAssist
                    ai={s.targets.data?.ai}
                    reasons={s.assistReasons}
                    preview={preview}
                    options={s.options}
                    form={form}
                    result={s.result}
                    rawRows={s.rawRows}
                    onApply={s.applyAssist}
                    scope={listMode ? s.active?.key : undefined}
                    keepLabels={s.keepLabels}
                    fixedNames={s.fixedNames}
                />
            )}
        </Box>
    )
}
