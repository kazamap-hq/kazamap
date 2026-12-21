import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Dialog, IconButton, LinearProgress, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
    IMPORT_DEFAULT_GEOMETRY_COLUMN, IMPORT_LIVE_SUFFIX, IsReservedImportColumn, ParseTableGeometryRequest,
    type ImportLocatedMunicipality, type ImportTargets, type TableGeometryErrorReason, type TableGeometryResult,
} from "kazamap-shared/types/import"
import { LocateReference } from "kazamap-shared/ingest/srid"
import { MasterOf } from "kazamap-shared/plugin/registry"
import type { QueryColumn } from "kazamap-shared/types/queries"
import type { TableDetail, TableSample } from "kazamap-shared/types/tables"
import { useEffect, useMemo, useState } from "react"
import { Group, Panel, Separator } from "react-resizable-panels"
import { QueryGrid } from "../query/grid"
import { GeometrySettings } from "./geometry_settings"
import { ImportMap } from "./import_map"
import { AvailableGeometryModes, BuildTableGeometryRequest, DefaultCodeJoinKind, type GeometryMode, type ImportFormState, ImportIssueReason, PackText, SridLabel } from "./plan"
import { CanLocate, ImportPreview, type PreviewResult } from "./preview"
import { useGeometryAssist } from "./use_geometry_assist"
import { SubmitErrorOf, type SubmitError } from "./use_import_state"
import { ErrorReportNumber } from "@_components/error_report"

// Screen for adding a geometry to an existing table later. Opened from the Info tab.
// Loads the table's first rows (GET /tables/:uid/sample) into the browser's DuckDB, checks them with the same guess, SRID candidates and map
// as the import screen, then POSTs /tables/:uid/geometry. Only tables imported by kazamap can be targeted (the API makes the final decision).

type Geometry = ImportFormState["geometry"]

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
    },
    header: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem 0.25rem 1rem",
        minHeight: "44px",
    },
    panel: {
        height: "100%",
        minWidth: 0,
        minHeight: 0,
    },
    settings: {
        height: "100%",
        display: "flex",
        flexDirection: "column",
    },
    settingsBody: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
    },
    footer: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.75rem 1rem",
    },
    grid: {
        height: "100%",
        display: "flex",
        flexDirection: "column",
    },
} satisfies StyleSet

const separatorSx = (orientation: "horizontal" | "vertical") => ({
    flexShrink: 0,
    ...(orientation === "horizontal" ? { width: "4px" } : { height: "4px" }),
    bgcolor: "divider",
})

/** Ways to build a geometry from string columns (those that can be added later; native only when a geometry column has an unknown SRID) */
const ADD_MODES = (): GeometryMode[] => AvailableGeometryModes().filter(m => ["xy", "wkt", "wkb", "geojson", "code_join", "geocode"].includes(m))

/** Base table name (when opened from the _live view of an append table, _live is removed) */
const baseNameOf = (detail: TableDetail) => detail.table_type === "mview" && detail.table_name.endsWith(IMPORT_LIVE_SUFFIX)
    ? detail.table_name.slice(0, -IMPORT_LIVE_SUFFIX.length)
    : detail.table_name

const AddGeometryBody = ({ detail, mode, onClose }: { detail: TableDetail; mode: "add" | "srid"; onClose: () => void }) => {
    const L = useImportLocale()
    const LA = L.add_geometry
    const { GetFirst, PostFirst, PostRows } = UseApiManager()
    const queryClient = useQueryClient()
    const unknownSrid = (detail.geom_columns ?? []).filter(g => !g.srid).map(g => g.name)
    const append = detail.has_live || detail.table_type === "mview"

    const sample = useQuery({
        queryKey: ["table", detail.uid, "sample"],
        queryFn: () => GetFirst<TableSample>(`tables/${encodeURIComponent(detail.uid)}/sample`).then(r => r ?? null),
        staleTime: 0,
        gcTime: 0,
    })
    // Reference data (code_join and SRID scoring)
    const targets = useQuery({ queryKey: ["imports", "targets"], queryFn: () => GetFirst<ImportTargets>("imports/targets").then(r => r ?? null) })
    const [preview] = useState(() => new ImportPreview(new File([], detail.table_name)))
    const [loaded, setLoaded] = useState<{ result: PreviewResult, rows: unknown[][] } | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    useEffect(() => () => { void preview.close() }, [preview])
    useEffect(() => {
        if (!sample.data) { return }
        let cancelled = false
        preview.loadSample(sample.data)
            .then(async result => { const rows = await preview.gridRows(); if (!cancelled) { setLoaded({ result, rows }) } })
            .catch(e => { if (!cancelled) { setLoadError(e instanceof Error ? e.message : String(e)) } })
        return () => { cancelled = true }
    }, [preview, sample.data])

    const existing = (detail.columns ?? []).map(c => c.name)
    const freeName = (base: string) => {
        let name = base
        for (let k = 2; existing.includes(name); k++) { name = `${base}_${k}` }
        return name
    }
    const [geometry, setGeometryState] = useState<Geometry>(() => mode === "srid" && unknownSrid[0]
        ? { mode: "native", x: null, y: null, source: null, srid: "", sridConfirmed: false, column: unknownSrid[0], code: DefaultCodeJoinKind() }
        : { mode: "xy", x: null, y: null, source: null, srid: "", sridConfirmed: false, column: freeName(IMPORT_DEFAULT_GEOMETRY_COLUMN), code: DefaultCodeJoinKind() })
    const setGeometry = (fn: (g: Geometry) => Geometry) => {
        setSubmitError(null)
        setGeometryState(fn)
    }
    const result = loaded?.result ?? null
    const assist = useGeometryAssist({
        preview,
        result,
        // There is only one way to read the data (the sample)
        readKey: "sample",
        geometry,
        // The guess is the default only when the method is "none", so when the xy columns are empty they are filled by the guess
        setGeometry: fn => setGeometry(g => {
            const next = fn(g.mode === "xy" && !g.x && !g.y ? { ...g, mode: "none" } : g)
            return next.mode === "none" ? g : next
        }),
        fileSrid: null,
        hintTexts: [detail.table_name, detail.table_schema],
        autoGuess: mode === "add",
        locate: CanLocate(targets.data?.references[LocateReference() ?? ""])
            ? points => PostRows<ImportLocatedMunicipality | null>("imports/locate", { points })
            : undefined,
    })
    /** Sample values (used to see how many rows code_join can join) */
    const valuesOf = (source: string) => {
        const i = (result?.columns ?? []).findIndex(c => c.name === source)
        return i < 0 ? [] : (loaded?.rows ?? []).map(r => r[i]).filter(v => v !== null && v !== undefined && v !== "").map(String)
    }

    const request = useMemo(() => BuildTableGeometryRequest(geometry), [geometry])
    const parsed = useMemo(() => ParseTableGeometryRequest(request), [request])
    const issues = parsed.ok ? [] : parsed.issues
    const [submitting, setSubmitting] = useState(false)
    const [submitError, setSubmitError] = useState<SubmitError | null>(null)
    const [done, setDone] = useState<TableGeometryResult | null>(null)
    const issue = (path: string) => {
        if (path === "geometry.column" && geometry.mode !== "native" && existing.includes(geometry.column.trim())) { return LA.reasons.column_exists }
        const i = issues.find(x => x.path.join(".") === path) ?? submitError?.issues.find(x => x.path.join(".") === path)
        return i ? ImportIssueReason(L, i) : undefined
    }
    const canSubmit = parsed.ok && !!result && !submitting && !done && !assist.confirmNeeded && !issue("geometry.column")
        && (geometry.mode !== "xy" || (!!geometry.x && !!geometry.y))

    const submit = async () => {
        setSubmitting(true)
        setSubmitError(null)
        try {
            const res = await PostFirst<TableGeometryResult>(`tables/${encodeURIComponent(detail.uid)}/geometry`, request)
            if (!res) { throw new Error("no result") }
            setDone(res)
            // The structure changed (columns, geometry column, status): reload the table list, details and map layers
            for (const uid of [detail.uid, res.table_uid, res.live_uid]) {
                if (uid) { void queryClient.invalidateQueries({ queryKey: ["table", uid] }) }
            }
            void queryClient.invalidateQueries({ queryKey: ["tables"] })
        } catch (e) {
            setSubmitError(SubmitErrorOf(L, e))
        } finally {
            setSubmitting(false)
        }
    }

    const sources = (result?.columns ?? []).filter(c => !c.geometry && !IsReservedImportColumn(c.name)).map(c => c.name)
    const gridColumns = useMemo<QueryColumn[]>(() => (result?.columns ?? []).map(c => ({
        name: c.name, type: c.geometry ? "geometry" : c.inferred, type_oid: 0, kind: c.inferred === "double precision" ? "float" : "other",
    })), [result])
    const notices: string[] = []
    if (assist.confirmNeeded) { notices.push(L.map.confirm) }
    if (assist.ghosts?.features.length) { notices.push(L.map.ghosts) }
    if (assist.needsSrid && geometry.mode !== "none") { notices.push(L.map.no_srid) }
    if (assist.features?.invalid) { notices.push(FormatText(LA.invalid, { n: assist.features.invalid })) }
    if (assist.featuresError) { notices.push(L.map.failed.replace("{message}", assist.featuresError)) }
    const reason = submitError?.reason as TableGeometryErrorReason | null | undefined

    return (
        <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
            <Box style={styles.header} sx={{ borderBottom: 1, borderColor: "divider", bgcolor: "background.paper" }}>
                <Icon.AddGeometry fontSize="small" />
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{mode === "srid" ? LA.title_srid : LA.title}</Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }} noWrap>{`${detail.table_schema}.${baseNameOf(detail)}`}</Typography>
                <Box sx={{ flex: 1 }} />
                <IconButton size="small" onClick={onClose} aria-label="close"><Icon.Close fontSize="small" /></IconButton>
            </Box>
            <Box style={{ flex: 1, minHeight: 0 }}>
                <Group orientation="horizontal">
                    <Panel id="settings" defaultSize="34%" minSize="320px" style={styles.panel}>
                        <Box style={styles.settings} sx={{ bgcolor: "background.paper" }}>
                            <Box style={styles.settingsBody}>
                                <Box sx={{ px: 2, pt: 1.5, display: "flex", flexDirection: "column", gap: 1 }}>
                                    <Typography variant="body2">{mode === "srid" ? LA.hint_srid.replace("{column}", geometry.column) : LA.hint}</Typography>
                                    {append && <Typography variant="caption" sx={{ color: "text.secondary" }}>{LA.append_note.replace("{name}", baseNameOf(detail))}</Typography>}
                                    {sample.data && (
                                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(LA.sample, { n: sample.data.values.length })}</Typography>
                                    )}
                                    {(sample.isError || loadError) && <Alert severity="error" sx={{ py: 0 }}>{loadError ?? String(sample.error)}</Alert>}
                                </Box>
                                <GeometrySettings
                                    geometry={geometry}
                                    setGeometry={patch => setGeometry(g => ({ ...g, ...patch }))}
                                    modes={mode === "srid" ? ["native"] : ADD_MODES()}
                                    sources={sources}
                                    nativeColumns={mode === "srid" ? unknownSrid : undefined}
                                    fileSrid={null}
                                    issue={issue}
                                    guess={assist.inspected ? assist.inspected.guess : undefined}
                                    candidates={assist.candidates}
                                    confirmNeeded={assist.confirmNeeded}
                                    references={targets.data?.references}
                                    valuesOf={valuesOf}
                                />
                            </Box>
                            <Box style={styles.footer} sx={{ borderTop: 1, borderColor: "divider" }}>
                                {done && (
                                    <Alert severity="success" sx={{ py: 0 }} action={<Button size="small" onClick={onClose}>OK</Button>}>
                                        {LA.done.replace("{column}", done.column).replace("{type}", done.geom_type).replace("{srid}", SridLabel(L, done.srid))}
                                        {done.null_geometry_rows > 0 && (
                                            <Typography variant="caption" component="div">{FormatText(LA.done_null, { n: done.null_geometry_rows })}</Typography>
                                        )}
                                        {done.code_join_master && (
                                            <Typography variant="caption" component="div">
                                                {L.job.summary.code_join_master.replace("{master}", PackText(L, MasterOf(done.code_join_master.master)?.label) || done.code_join_master.master)
                                                    .replace("{version}", done.code_join_master.pack_version)}
                                            </Typography>
                                        )}
                                    </Alert>
                                )}
                                {submitError && (
                                    <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>
                                        {reason && Object.hasOwn(LA.reasons, reason) ? LA.reasons[reason as keyof typeof LA.reasons] : LA.failed}
                                        {submitError.message && <Typography variant="caption" component="div">{submitError.message}</Typography>}
                                        <ErrorReportNumber report={submitError.report} hint />
                                    </Alert>
                                )}
                                {submitting && (
                                    <Box>
                                        <LinearProgress />
                                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{LA.submitting}</Typography>
                                    </Box>
                                )}
                                <Button variant="contained" startIcon={<Icon.AddGeometry />} disabled={!canSubmit} onClick={submit}>
                                    {mode === "srid" ? LA.submit_srid : LA.submit}
                                </Button>
                            </Box>
                        </Box>
                    </Panel>
                    <Box component={Separator} sx={separatorSx("horizontal")} />
                    <Panel id="view" defaultSize="66%" minSize="20%" style={styles.panel}>
                        <Group orientation="vertical">
                            <Panel id="map" defaultSize="65%" minSize="15%" style={styles.panel}>
                                <ImportMap
                                    preview={preview}
                                    features={assist.features}
                                    ghosts={assist.ghosts}
                                    notices={notices}
                                    loading={sample.isFetching || !loaded || assist.featuresLoading}
                                    fitKey={detail.uid}
                                />
                            </Panel>
                            <Box component={Separator} sx={separatorSx("vertical")} />
                            <Panel id="grid" defaultSize="35%" minSize="64px" style={styles.panel}>
                                <Box style={styles.grid} sx={{ bgcolor: "background.paper" }}>
                                    <QueryGrid columns={gridColumns} rows={loaded?.rows ?? []} resetKey={detail.uid} />
                                </Box>
                            </Panel>
                        </Group>
                    </Panel>
                </Group>
            </Box>
        </Box>
    )
}

/** Screen for adding a geometry later (full-screen dialog). mode: add (build from columns) / srid (decide the SRID of a geometry column whose SRID is unknown) */
export const AddGeometryDialog = ({ detail, mode, open, onClose }: { detail: TableDetail; mode: "add" | "srid"; open: boolean; onClose: () => void }) => (
    <Dialog fullScreen open={open} onClose={onClose}>
        {open && <AddGeometryBody detail={detail} mode={mode} onClose={onClose} />}
    </Dialog>
)
