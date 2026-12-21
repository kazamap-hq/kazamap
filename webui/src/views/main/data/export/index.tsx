import { useDataExportLocale, useImportLocale, useLocaleKey } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Autocomplete, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, LinearProgress, ListSubheader,
    MenuItem, Radio, RadioGroup, Stack, TextField, Typography,
} from "@mui/material"
import { LICENSE_ATTENTION_CLASSES } from "kazamap-shared/ingest/scenarios"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import {
    DATA_EXPORT_COORDINATES, DATA_EXPORT_ENCODING_FORMATS, DATA_EXPORT_FORMATS, DATA_EXPORT_TABLE_FORMATS, DATA_EXPORT_WGS84_FORMATS,
    type DataExportArea, type DataExportCoordinates, type DataExportEncoding, type DataExportFormat, type DataExportHeader, type DataExportOptions,
    type DataExportRequest, type DataExportSource, type DataExportSplitLayout, type DataExportTableSource,
} from "kazamap-shared/types/data_export"
import { useContext, useMemo, useState } from "react"
import { CopyText } from "../../api_keys"
import { useTableSources } from "../../map/utils"
import { DataExportMapContext, ExportDownloadUrl, IsExportActive, IsExportDownloadable, LocalizedName, RegionCountError, useMyExports, useRegionCounts, useRegionMasters, useRegionValues, useStartExport } from "./api"
import { ExportErrorText, ExportItem } from "./my_exports"

// Data export dialog. Opened from the table toolbar, the query tab and the more menu of the layer section.
//   Choices: format (tabular and geographic listed separately), target (only when opened from a table: current view / all rows), range (no filter / map's current extent / region), geometry column, coordinates (tabular formats),
//   coordinate system, character encoding, header row, and how FileGDB is split. The attribution text is shown copyable, and category warnings are shown too (they do not block).
//   An export is a job (queued by the api). Once started, progress is shown under the dialog and continues after closing (downloadable from the header icon and My account).
//   The UI only warns (e.g. geographic formats with no geometry column can still be pressed; in the end the api and PG return the reason)

/** Format chosen last time (remembered on this device; the default if unreadable) */
const FORMAT_STORAGE_KEY = "kazamap.data_export.format"
const DEFAULT_FORMAT: DataExportFormat = "csv"
const SRID_MAX = 998999

const styles = {
    section: { display: "flex", flexDirection: "column", gap: "0.5rem" },
    field: { alignSelf: "flex-start", minWidth: "18rem", maxWidth: "100%" },
} satisfies StyleSet

const readStoredFormat = (): DataExportFormat => {
    try {
        const v = localStorage.getItem(FORMAT_STORAGE_KEY)
        return (DATA_EXPORT_FORMATS as readonly string[]).includes(v ?? "") ? v as DataExportFormat : DEFAULT_FORMAT
    } catch {
        return DEFAULT_FORMAT
    }
}

const storeFormat = (format: DataExportFormat) => {
    try {
        localStorage.setItem(FORMAT_STORAGE_KEY, format)
    } catch {
        // Failing to remember does not affect the export
    }
}

/** Export source and what the screen knows */
export interface DataExportTarget {
    /** Export source. When opened from a table, the current view (filter, sort, visible columns) */
    source: DataExportSource
    /** "All rows, all columns" when opened from a table */
    allSource?: DataExportTableSource
    /** Dialog title (name of the table or layer; "Query result" for a query) */
    name: string
    /** Table whose attribution and license category are shown (for layers and queries, the recorded source table; null if unknown) */
    tableUid?: string | null
    /** Candidates for the geometry column (the first is the default). Empty means no geometry */
    geometryColumns: string[]
    /** Layer: the geometry column belongs to the layer (not chosen, not sent) */
    geometryFixed?: boolean
}

type AreaKind = "none" | "map" | "region"
type SridChoice = "source" | "wgs84" | "custom"
interface PickedRegion { level: string, code: string, label: string }

export const DataExportDialog = ({ target, onClose }: { target: DataExportTarget, onClose: () => void }) => {
    const L = useDataExportLocale()
    const LI = useImportLocale()
    const localeKey = useLocaleKey()
    const getBounds = useContext(DataExportMapContext)
    const startExport = useStartExport()
    const exports = useMyExports(true)

    // Geographic formats cannot be chosen for a source without a geometry column (if the remembered format is geographic, go back to the default)
    const [format, setFormat] = useState<DataExportFormat>(() => {
        const stored = readStoredFormat()
        return target.geometryColumns.length > 0 || DATA_EXPORT_TABLE_FORMATS.includes(stored) ? stored : DEFAULT_FORMAT
    })
    const [targetKind, setTargetKind] = useState<"view" | "all">("view")
    const [areaKind, setAreaKind] = useState<AreaKind>("none")
    // The map extent is the one at the time "Map's current extent" was chosen (or fetched again)
    const [mapBoxes, setMapBoxes] = useState<LonLatBoxes | null>(null)
    const [master, setMaster] = useState<string | null>(null)
    const [level, setLevel] = useState<string | null>(null)
    const [regions, setRegions] = useState<PickedRegion[]>([])
    // Show only regions with data and their counts (counted only when chosen; for a condition whose counting was stopped, show only regions with data and no counts)
    const [withCounts, setWithCounts] = useState(false)
    const [countsCanceled, setCountsCanceled] = useState<string[]>([])
    const [geometryColumn, setGeometryColumn] = useState<string | null>(target.geometryColumns[0] ?? null)
    const [coordinates, setCoordinates] = useState<DataExportCoordinates | "none">("none")
    const [sridChoice, setSridChoice] = useState<SridChoice>("source")
    const [sridText, setSridText] = useState("")
    const [encoding, setEncoding] = useState<DataExportEncoding>("utf8")
    const [header, setHeader] = useState<DataExportHeader | null>(null)
    const [splitLayout, setSplitLayout] = useState<DataExportSplitLayout>("layers")
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [started, setStarted] = useState<string[]>([])
    // Request of the export started last (only while the settings are the same; once finished, the right button becomes Download)
    const [lastRun, setLastRun] = useState<{ uid: string, body: string } | null>(null)

    // Region masters (those of enabled packs). The default level is the first of the chosen master
    const masters = useRegionMasters(true)
    const masterDef = (masters.data ?? []).find(m => m.id === master) ?? masters.data?.[0] ?? null
    const levelId = level ?? masterDef?.levels[0]?.id ?? null
    const values = useRegionValues(areaKind === "region" ? masterDef?.id ?? null : null, areaKind === "region" ? levelId : null)
    const allOptions = useMemo(() => (values.data ?? []).map(v => ({ level: levelId!, code: v.code, label: LocalizedName(v.labels, localeKey) })), [values.data, levelId, localeKey])

    const source = targetKind === "all" && target.allSource ? target.allSource : target.source
    const sentGeometryColumn = !target.geometryFixed && geometryColumn && target.geometryColumns.length > 1 ? geometryColumn : undefined
    const hasGeometry = target.geometryColumns.length > 0
    const countKey = areaKind === "region" && withCounts && hasGeometry && masterDef && levelId
        ? { master: masterDef.id, level: levelId, source, ...(sentGeometryColumn ? { geometryColumn: sentGeometryColumn } : {}) }
        : null
    const countKeyText = JSON.stringify(countKey)
    const counts = useRegionCounts(countKey, !countsCanceled.includes(countKeyText))
    const present = counts.exists.data
    const options = useMemo(() => present ? allOptions.filter(o => present[o.code]) : allOptions, [allOptions, present])
    const countPhase = counts.exists.isFetching ? "finding" : counts.count.isFetching ? "counting" : null
    const countError = [counts.exists.error, counts.count.error].find(e => e instanceof RegionCountError) ?? null
    // Stop: while searching for regions with data, go back to all regions; while counting, show only regions with data and no counts
    const cancelCounts = () => {
        if (counts.exists.isFetching) { setWithCounts(false) } else { setCountsCanceled(c => [...c, countKeyText]) }
        void counts.cancel()
    }

    // Attribution and category warnings (same as the PMTiles export; other tables a query reads are unknown)
    const tableEntry = useTableSources().get(target.tableUid ?? "")
    const tableSource = tableEntry?.source ?? null
    const attribution = tableEntry?.attribution ?? null
    const [attributionCopied, setAttributionCopied] = useState(false)
    const licenseWarning = tableSource && LICENSE_ATTENTION_CLASSES.includes(tableSource.license_class)
        ? L.license_warning
            .replace("{title}", () => tableSource.title)
            .replace("{class}", LI.reference.license_classes[tableSource.license_class])
            .replace("{warning}", (LI.reference.license_warnings as Partial<Record<string, string>>)[tableSource.license_class] ?? "")
        : null

    const isTable = DATA_EXPORT_TABLE_FORMATS.includes(format)
    const wgs84Fixed = DATA_EXPORT_WGS84_FORMATS.includes(format) || (isTable && coordinates === "latlon")
    // The coordinate system is chosen only when geometry is written (geographic formats, WKT in table formats, etc.)
    const writesGeometry = isTable ? coordinates !== "none" : true
    const sridValue = Number(sridText)
    const sridValid = sridChoice !== "custom" || (sridText !== "" && Number.isInteger(sridValue) && sridValue > 0 && sridValue <= SRID_MAX)
    const defaultHeader: DataExportHeader = isTable ? "display" : "name"

    const area: DataExportArea | null = areaKind === "map" && mapBoxes ? { kind: "bbox", boxes: mapBoxes }
        : areaKind === "region" && masterDef && regions.length ? { kind: "region", master: masterDef.id, regions: regions.map(r => ({ level: r.level, code: r.code })) }
            : null
    const areaReady = areaKind === "none" || !!area

    const body = (): DataExportRequest => {
        const opts: DataExportOptions = {
            // Language for date formats etc. (the screen language; translations come from the language pack, and the api falls back to English)
            locale: localeKey,
            ...(sentGeometryColumn ? { geometry_column: sentGeometryColumn } : {}),
            ...(isTable && coordinates !== "none" ? { coordinates } : {}),
            ...(writesGeometry && !wgs84Fixed && sridChoice !== "source" ? { srid: sridChoice === "wgs84" ? 4326 : sridValue } : {}),
            ...(header ? { header } : {}),
            ...(DATA_EXPORT_ENCODING_FORMATS.includes(format) ? { encoding } : {}),
            ...(format === "filegdb" ? { split_layout: splitLayout } : {}),
        }
        return {
            source,
            ...(area ? { area } : {}),
            format,
            options: opts,
        }
    }

    const run = async () => {
        setBusy(true)
        setError(null)
        storeFormat(format)
        const req = body()
        const res = await startExport(req)
        setBusy(false)
        if (res.ok) {
            setStarted(s => [res.exportId, ...s])
            setLastRun({ uid: res.exportId, body: JSON.stringify(req) })
        } else {
            setError(res.reason === "failed" ? L.start_failed : ExportErrorText({ reason: res.reason, message: res.message }, L))
        }
    }

    const startedRecords = (exports.data ?? []).filter(r => started.includes(r.uid))
    // The export last started with the current settings. If finished and downloadable: "Download" and "Export again"; if running: "Exporting"
    const lastSame = !!lastRun && lastRun.body === JSON.stringify(body())
    const lastRecord = lastSame ? startedRecords.find(r => r.uid === lastRun!.uid) ?? null : null
    const lastDownloadable = !!lastRecord && IsExportDownloadable(lastRecord)
    // Counts as running also from acceptance until it reaches the list (lastRecord does not exist yet)
    const lastActive = busy || (lastSame && !lastRecord) || (!!lastRecord && IsExportActive(lastRecord))
    const change = <T,>(set: (v: T) => void) => (v: T) => { set(v); setError(null) }

    return (
        <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{L.title.replace("{name}", target.name)}</DialogTitle>
            <DialogContent>
                <Stack spacing={2.5} sx={{ pt: 0.5 }}>
                    {licenseWarning && <Alert severity="warning" sx={{ py: 0, whiteSpace: "pre-line" }}>{licenseWarning}</Alert>}
                    {attribution && (
                        <Alert
                            severity="info"
                            sx={{ py: 0 }}
                            action={(
                                <Button color="inherit" size="small" startIcon={<Icon.Copy />} sx={{ whiteSpace: "nowrap" }} onClick={() => void CopyText(attribution).then(setAttributionCopied)}>
                                    {attributionCopied ? LI.table_source.copied : LI.table_source.copy}
                                </Button>
                            )}
                        >
                            {L.attribution}
                            <Typography variant="body2" sx={{ wordBreak: "break-all", mt: 0.5 }}>{attribution}</Typography>
                        </Alert>
                    )}

                    <TextField select size="small" label={L.format} value={format} onChange={e => change(setFormat)(e.target.value as DataExportFormat)} style={styles.field}>
                        <ListSubheader>{L.format_groups.table}</ListSubheader>
                        {DATA_EXPORT_FORMATS.filter(f => DATA_EXPORT_TABLE_FORMATS.includes(f)).map(f => <MenuItem key={f} value={f}>{L.formats[f]}</MenuItem>)}
                        <ListSubheader>{L.format_groups.geo}</ListSubheader>
                        {DATA_EXPORT_FORMATS.filter(f => !DATA_EXPORT_TABLE_FORMATS.includes(f)).map(f => <MenuItem key={f} value={f} disabled={!hasGeometry}>{L.formats[f]}</MenuItem>)}
                    </TextField>
                    {format === "dxf" && <Alert severity="warning" sx={{ py: 0 }}>{L.dxf_warning}</Alert>}

                    {target.allSource && (
                        <Box style={styles.section}>
                            <Typography variant="subtitle2">{L.target.label}</Typography>
                            <RadioGroup value={targetKind} onChange={e => change(setTargetKind)(e.target.value as "view" | "all")}>
                                <FormControlLabel value="view" control={<Radio size="small" />} label={L.target.view} />
                                <FormControlLabel value="all" control={<Radio size="small" />} label={L.target.all} />
                            </RadioGroup>
                        </Box>
                    )}

                    <Box style={styles.section}>
                        <Typography variant="subtitle2">{L.area.label}</Typography>
                        <RadioGroup value={areaKind} onChange={e => {
                            const kind = e.target.value as AreaKind
                            if (kind === "map") { setMapBoxes(getBounds?.() ?? null) }
                            change(setAreaKind)(kind)
                        }}>
                            <FormControlLabel value="none" control={<Radio size="small" />} label={L.area.none} />
                            <FormControlLabel value="map" control={<Radio size="small" />} label={L.area.map} disabled={!getBounds} />
                            {!!masters.data?.length && <FormControlLabel value="region" control={<Radio size="small" />} label={L.area.region} />}
                        </RadioGroup>
                        {areaKind !== "none" && !hasGeometry && <Alert severity="warning" sx={{ py: 0 }}>{L.area.no_geometry}</Alert>}
                        {areaKind === "map" && (
                            <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
                                <Typography variant="caption" sx={{ color: "text.secondary", fontFamily: "monospace" }}>
                                    {mapBoxes ? mapBoxes.map(b => b.map(v => v.toFixed(4)).join(", ")).join(" / ") : L.area.map_none}
                                </Typography>
                                <Button size="small" startIcon={<Icon.Reload />} onClick={() => setMapBoxes(getBounds?.() ?? null)}>{L.area.map_again}</Button>
                            </Stack>
                        )}
                        {areaKind === "region" && masterDef && (
                            <Stack spacing={1.5}>
                                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
                                    {(masters.data?.length ?? 0) > 1 && (
                                        <TextField select size="small" label={L.area.master} value={masterDef.id} sx={{ minWidth: "10rem" }}
                                            onChange={e => { setMaster(e.target.value); setLevel(null); setRegions([]) }}>
                                            {masters.data!.map(m => <MenuItem key={m.id} value={m.id}>{LocalizedName(m.label, localeKey)}</MenuItem>)}
                                        </TextField>
                                    )}
                                    <TextField select size="small" label={L.area.level} value={levelId ?? ""} sx={{ minWidth: "10rem" }} onChange={e => setLevel(e.target.value)}>
                                        {masterDef.levels.map(l => <MenuItem key={l.id} value={l.id}>{LocalizedName(l.label, localeKey)}</MenuItem>)}
                                    </TextField>
                                </Stack>
                                {hasGeometry && (
                                    <FormControlLabel
                                        control={<Checkbox size="small" checked={withCounts} onChange={e => setWithCounts(e.target.checked)} />}
                                        label={L.area.with_counts}
                                    />
                                )}
                                {values.isError && <Alert severity="error" sx={{ py: 0 }}>{L.area.regions_failed}</Alert>}
                                {countError && <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>{`${L.area.counts_failed}\n${ExportErrorText(countError.error, L)}`}</Alert>}
                                {present && !countPhase && options.length === 0 && <Alert severity="info" sx={{ py: 0 }}>{L.area.no_regions_with_data}</Alert>}
                                <Autocomplete
                                    multiple
                                    size="small"
                                    options={options}
                                    value={regions}
                                    loading={values.isFetching}
                                    disabled={!!countPhase}
                                    // Changing the level keeps the chosen regions (regions of other levels may be mixed)
                                    onChange={(_e, v) => change(setRegions)(v)}
                                    getOptionLabel={o => o.label}
                                    isOptionEqualToValue={(a, b) => a.level === b.level && a.code === b.code}
                                    getOptionKey={o => `${o.level}:${o.code}`}
                                    filterSelectedOptions
                                    renderOption={({ key, ...props }, o) => (
                                        <li key={key} {...props}>
                                            <Box sx={{ flex: 1 }}>{o.label}</Box>
                                            {counts.count.data && (
                                                <Typography variant="caption" sx={{ color: "text.secondary", ml: 1, whiteSpace: "nowrap" }}>
                                                    {L.area.region_count.replace("{n}", (counts.count.data[o.code] ?? 0).toLocaleString())}
                                                </Typography>
                                            )}
                                        </li>
                                    )}
                                    renderInput={params => <TextField {...params} label={L.area.regions} placeholder={regions.length ? undefined : L.area.regions_empty} />}
                                />
                            </Stack>
                        )}
                    </Box>

                    {hasGeometry && !target.geometryFixed && target.geometryColumns.length > 1 && (
                        <TextField select size="small" label={L.geometry_column} value={geometryColumn ?? ""} onChange={e => change(setGeometryColumn)(e.target.value)} style={styles.field}>
                            {target.geometryColumns.map(c => <MenuItem key={c} value={c}>{c}</MenuItem>)}
                        </TextField>
                    )}

                    {isTable && hasGeometry && (
                        <TextField select size="small" label={L.coordinates.label} value={coordinates} style={styles.field}
                            onChange={e => change(setCoordinates)(e.target.value as DataExportCoordinates | "none")}>
                            <MenuItem value="none">{L.coordinates.none}</MenuItem>
                            {DATA_EXPORT_COORDINATES.map(c => <MenuItem key={c} value={c}>{L.coordinates[c]}</MenuItem>)}
                        </TextField>
                    )}

                    {hasGeometry && writesGeometry && (
                        wgs84Fixed ? <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.srid.fixed}</Typography> : (
                            <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start", flexWrap: "wrap", rowGap: 1 }}>
                                <TextField select size="small" label={L.srid.label} value={sridChoice} sx={{ minWidth: "14rem" }} onChange={e => change(setSridChoice)(e.target.value as SridChoice)}>
                                    <MenuItem value="source">{L.srid.source}</MenuItem>
                                    <MenuItem value="wgs84">{L.srid.wgs84}</MenuItem>
                                    <MenuItem value="custom">{L.srid.custom}</MenuItem>
                                </TextField>
                                {sridChoice === "custom" && (
                                    <TextField size="small" type="number" label={L.srid.code} value={sridText} onChange={e => change(setSridText)(e.target.value)}
                                        error={!sridValid} helperText={sridValid ? undefined : L.srid.invalid} sx={{ width: "10rem" }}
                                        slotProps={{ htmlInput: { min: 1, max: SRID_MAX, step: 1 } }} />
                                )}
                            </Stack>
                        )
                    )}

                    {DATA_EXPORT_ENCODING_FORMATS.includes(format) && (
                        <TextField select size="small" label={L.encoding.label} value={encoding} onChange={e => change(setEncoding)(e.target.value as DataExportEncoding)} style={styles.field}>
                            <MenuItem value="utf8">{L.encoding.utf8}</MenuItem>
                            <MenuItem value="cp932">{L.encoding.cp932}</MenuItem>
                        </TextField>
                    )}

                    <TextField select size="small" label={L.header.label} value={header ?? defaultHeader} onChange={e => change(setHeader)(e.target.value as DataExportHeader)} style={styles.field}>
                        <MenuItem value="display">{L.header.display}</MenuItem>
                        <MenuItem value="name">{L.header.name}</MenuItem>
                    </TextField>

                    {format === "filegdb" && (
                        <TextField select size="small" label={L.split_layout.label} value={splitLayout} onChange={e => change(setSplitLayout)(e.target.value as DataExportSplitLayout)} style={styles.field}>
                            <MenuItem value="layers">{L.split_layout.layers}</MenuItem>
                            <MenuItem value="files">{L.split_layout.files}</MenuItem>
                        </TextField>
                    )}

                    {countPhase && (
                        <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                            <CircularProgress size={16} />
                            <Typography variant="body2" sx={{ color: "text.secondary", flex: 1 }}>{L.area[countPhase]}</Typography>
                            <Button size="small" onClick={cancelCounts}>{L.area.count_cancel}</Button>
                        </Stack>
                    )}
                    {busy && <LinearProgress />}
                    {error && <Alert severity="error" onClose={() => setError(null)} sx={{ whiteSpace: "pre-line" }}>{error}</Alert>}
                    {started.length > 0 && <Alert severity="success" sx={{ py: 0 }}>{L.started}</Alert>}
                    {startedRecords.map(r => <ExportItem key={r.uid} record={r} />)}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{L.close}</Button>
                {lastDownloadable ? (
                    <>
                        <Button variant="outlined" onClick={() => void run()} disabled={busy || !areaReady || !sridValid}>{L.rerun}</Button>
                        <Button variant="contained" startIcon={<Icon.Download />} component="a" href={ExportDownloadUrl(lastRecord!.uid)} download>{L.download_file}</Button>
                    </>
                ) : (
                    <Button variant="contained" onClick={() => void run()} disabled={lastActive || !areaReady || !sridValid}
                        startIcon={lastActive ? <CircularProgress size={16} color="inherit" /> : undefined}>
                        {lastActive ? L.running : L.run}
                    </Button>
                )}
            </DialogActions>
        </Dialog>
    )
}
