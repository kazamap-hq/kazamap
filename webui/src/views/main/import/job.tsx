import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, LinearProgress, Paper, Stack, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { GeocodeCoarseLevelLabels, GeocodeLevelLabel, GeocoderFor, OrderedGeocodeLevels } from "kazamap-shared/ingest/geocode"
import type { WorldMeshLevel } from "kazamap-shared/plugin/global/world_mesh"
import { MasterOf, ScenarioOf } from "kazamap-shared/plugin/registry"
import { IMPORT_FINISHED_STATUSES, type ImportTargets } from "kazamap-shared/types/import"
import { useState } from "react"
import { NotFoundView } from "../not_found"
import { ExcludedEntriesText, UnconfirmedSridText } from "./done_view"
import { ImportFailureActions } from "./failure_report"
import { useImportJobQuery } from "./job_query"
import { ImportErrorText, ImportSyncText, PackText } from "./plan"
import { RasterResult } from "./raster"
import { SaveTableScenarioButton } from "./user_scenarios"
import { CanSaveScenario } from "./user_scenarios_query"

// Progress and result of an import. Polls GET /imports/:id every second until it finishes.
// On success it can be opened in the table view. On failure the reason is turned into text and the server's message is added (so that "I don't know what was wrong" does not happen)

const formatBytes = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`

export const ImportJob = ({ importId, onOpenTable, onAgain, onFix, onAskAi, unconfirmedSrid, usedScenario }: {
    importId: string
        /** Opens in the table view (/table/:uid) */
    onOpenTable: (uid: string) => void
        /** Imports another file */
    onAgain: () => void
        /** Fixes the settings with the same file (on failure or cancel; absent when opened directly by URL because there is no chosen file) */
    onFix?: () => void
        /** Opens the AI side sheet on failure (only when AI is available; it opens with a fixed sentence) */
    onAskAi?: (prompt: string) => void
        /** Sent from step 3 without fixing the datum (the SRID that was read). undefined means it was fixed or was not sent from this screen */
    unconfirmedSrid?: number | null
        /** uid of the saved scenario applied to the import sent from this screen (the default for overwriting in "Keep as a scenario") */
    usedScenario?: string | null
}) => {
    const L = useImportLocale()
    const { Get, GetFirst, Delete } = UseApiManager()
    const [openError, setOpenError] = useState(false)

        // A missing job or someone else's job is a 404 (null). When opened directly by URL, show "not found"
    const job = useImportJobQuery(importId)
    const record = job.data
        // Number of days reports are kept (same query as the import screen)
    const targets = useQuery({ queryKey: ["imports", "targets"], queryFn: () => GetFirst<ImportTargets>("imports/targets").then(r => r ?? null) })
    const [downloading, setDownloading] = useState(false)
        /** List of addresses that could not be matched (CSV; GET /imports/unmatched/:id; not put in the DB, it is in the report storage) */
    const downloadUnmatched = async () => {
        setDownloading(true)
        try {
            const res = await Get<Blob, true>(`imports/unmatched/${encodeURIComponent(importId)}`, undefined, { responseRaw: true, responseType: "blob" })
            const url = URL.createObjectURL(res.data)
            const a = document.createElement("a")
            a.href = url
            a.download = `geocode_unmatched_${importId}.csv`
            a.click()
            URL.revokeObjectURL(url)
        } catch {
            setOpenError(true)
        } finally {
            setDownloading(false)
        }
    }
    const finished = !!record && IMPORT_FINISHED_STATUSES.includes(record.status)

        // Opens with only the uid (the table view calls GET /tables/:uid; if it is not visible, it shows "not found" there)
    const open = (uid: string | null | undefined) => { if (uid) { onOpenTable(uid) } }

    const cancel = async () => {
        try {
            await Delete(`imports/${encodeURIComponent(importId)}`, undefined, { validateStatus: s => [200, 202, 409].includes(s) })
        } catch (e) {
            console.error("IMPORT_CANCEL", e)
        }
        await job.refetch()
    }

    const progress = record?.progress
    const ratio = progress?.stage === "downloading"
        ? (progress.total_bytes ? Math.min(1, (progress.processed_bytes ?? 0) / progress.total_bytes) : null)
        : progress?.total_rows ? Math.min(1, (progress.processed_rows ?? 0) / progress.total_rows) : null
    const summary = record?.summary
    const append = record?.plan.kind === "table" && record.plan.table_mode === "append"
        // Files excluded on the screen and the "imported with a guessed CRS" marker come from the record (Plan)
    const excluded = record?.plan.source.type === "upload" ? ExcludedEntriesText(L, record.plan.source.excluded_entries ?? []) : null
    const estimatedSrid = unconfirmedSrid !== undefined ? unconfirmedSrid
        : record?.plan.kind === "table" && record.plan.estimated?.srid ? (record.plan.geometry as { srid?: number | null } | undefined)?.srid ?? null : undefined
        /** The raster values were made into a table: table, row count, estimate (there is no polygonize), how they were gathered, stage */
    const rasterTable = summary?.raster_table && record?.plan.kind === "raster" && record.plan.table
        ? FormatText(summary.raster_table.estimated_rows !== null ? L.job.summary.raster_table_estimated : L.job.summary.raster_table, {
            table: `${record.target_schema}.${record.target_table}`,
            estimated: summary.raster_table.estimated_rows ?? 0,
            rows: record.row_count ?? 0, method: L.raster.method_names[summary.raster_table.method],
            level: L.mesh_levels.levels[record.plan.table.level as WorldMeshLevel],
        })
        : null
        /** An existing table was split: source table, visible rows, split rows, stage */
    const splitTable = summary?.split_table && record?.plan.kind === "split"
        ? FormatText(L.job.summary.split_table, { source: record.source_name ?? "", source_rows: summary.split_table.source_rows, rows: summary.split_table.rows, level: L.mesh_levels.levels[record.plan.split.level as WorldMeshLevel] })
        : null

    if (job.data === null) { return <NotFoundView /> }

    return (
        <Box sx={{ p: 3, display: "flex", justifyContent: "center" }}>
            <Paper variant="outlined" sx={{ p: 3, width: "100%", maxWidth: 640 }}>
                <Stack spacing={2}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                        {record?.status === "succeeded" && <Icon.Success color="success" />}
                        {["failed", "canceled"].includes(record?.status ?? "") && <Icon.Error color={record?.status === "failed" ? "error" : "disabled"} />}
                        <Typography variant="h6" sx={{ flex: 1 }}>
                            {!record ? L.job.queued
                                : record.status === "succeeded" ? L.job.succeeded
                                    : record.status === "failed" ? L.job.failed
                                        : record.status === "canceled" ? L.job.canceled
                                            : record.status === "queued" ? L.job.queued : L.job.running}
                        </Typography>
                        {!finished && <Button size="small" color="inherit" onClick={cancel}>{L.job.cancel}</Button>}
                    </Stack>
                    {record && (
                        <Typography variant="body2" sx={{ color: "text.secondary" }}>
                            {`${record.source_name ?? ""} → ${record.plan.kind === "raster" && record.plan.name ? record.plan.name : `${record.target_schema}.${record.target_table}`}`}
                        </Typography>
                    )}
                    {excluded && <Typography variant="body2" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>{excluded}</Typography>}

                    {!finished && (
                        <Box>
                            <LinearProgress variant={ratio === null ? "indeterminate" : "determinate"} value={(ratio ?? 0) * 100} />
                            <Typography variant="caption" sx={{ color: "text.secondary" }}>
                                {progress ? L.job.stages[progress.stage] : ""}
                                {progress?.stage === "writing" && progress.total_rows
                                    ? ` · ${FormatText(L.job.rows, { n: (progress.processed_rows ?? 0), total: progress.total_rows })}`
                                    : ""}
                                {progress?.stage === "downloading" && progress.processed_bytes !== undefined
                                    ? ` · ${formatBytes(progress.processed_bytes)}${progress.total_bytes ? ` / ${formatBytes(progress.total_bytes)}` : ""}`
                                    : ""}
                            </Typography>
                        </Box>
                    )}

                    {record?.status === "succeeded" && record.raster_uid && (
                        <Stack spacing={1}>
                            <RasterResult rasterUid={record.raster_uid} />
                            {/* The values were also made into a table (the table of the Plan) */}
                            {rasterTable && record.table_uid && (
                                <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }} useFlexGap>
                                    <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }}>{rasterTable}</Typography>
                                    <Button variant="outlined" startIcon={<Icon.OpenInApp />} onClick={() => open(record.table_uid)}>{L.job.open}</Button>
                                </Stack>
                            )}
                            <Box>
                                <Button startIcon={<Icon.Import />} onClick={onAgain}>{L.job.again}</Button>
                            </Box>
                        </Stack>
                    )}

                    {record?.status === "succeeded" && !record.raster_uid && (
                        <Stack spacing={1}>
                            <Typography variant="body2">
                                {[
                                    FormatText(L.job.summary.rows, { n: (record.row_count ?? 0) }),
                                    summary ? FormatText(L.job.summary.columns, { n: summary.columns.length }) : null,
                                    !summary?.geometry ? L.job.summary.no_geometry
                                        : summary.geometry.srid > 0
                                            ? L.job.summary.geometry.replace("{type}", summary.geometry.geom_type).replace("{srid}", String(summary.geometry.srid))
                                            : L.job.summary.geometry_unknown_srid.replace("{type}", summary.geometry.geom_type),
                                ].filter(Boolean).join(" · ")}
                            </Typography>
                            {/* A raster made into a table only, without a COG */}
                            {rasterTable && <Typography variant="body2" sx={{ color: "text.secondary" }}>{rasterTable}</Typography>}
                            {splitTable && <Typography variant="body2" sx={{ color: "text.secondary" }}>{splitTable}</Typography>}
                            {summary?.geocode && (
                                <Typography variant="body2">
                                    {L.job.summary.geocode_levels.replace("{levels}", OrderedGeocodeLevels(summary.geocode.levels)
                                        .map(([l, n]) => `${GeocodeLevelLabel(l, L.pack_text_locale, L.geocode.unknown)} ${n.toLocaleString()}`).join(L.list_separator))}
                                </Typography>
                            )}
                            {!!summary?.geocode?.levels.unknown && (
                                <Alert severity="info" sx={{ py: 0 }}>{FormatText(L.job.summary.geocode_unknown, { n: summary.geocode.levels.unknown })}</Alert>
                            )}
                            {!!summary?.geocode?.unmatched_report?.addresses && (
                                <Box>
                                    <Button size="small" variant="outlined" startIcon={<Icon.Download />} disabled={downloading} onClick={() => void downloadUnmatched()}>
                                        {L.job.summary.geocode_report.replace("{n}", summary.geocode.unmatched_report.addresses.toLocaleString())}
                                    </Button>
                                    <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.5 }}>
                                        {FormatText(L.job.summary.geocode_report_hint, {
                                            days: targets.data?.report_ttl_days ?? 30,
                                                                                        // Names of the coarse levels (prefectures and municipalities in Japan, states in the US; from the geocoder's declaration)
                                            levels: GeocodeCoarseLevelLabels(GeocoderFor(record?.plan.kind === "table" ? (record.plan.geometry as { geocoder?: string } | undefined)?.geocoder : null), L.pack_text_locale).join(L.list_separator),
                                        })}
                                    </Typography>
                                </Box>
                            )}
                            {/* For geocode, rows that did not match are shown above (a row with an empty address also has no geometry) */}
                            {!!summary?.null_geometry_rows && !summary.geocode && (
                                                                // ABR has town blocks without a position reference (many koaza). This is a property of the data, so it is not a warning
                                record.plan.kind === "table" && record.plan.scenario && ScenarioOf(record.plan.scenario.id)?.plan.join
                                    ? <Alert severity="info" sx={{ py: 0 }}>{FormatText(L.job.summary.abr_null_geometry, { n: summary.null_geometry_rows })}</Alert>
                                    : <Alert severity="warning" sx={{ py: 0 }}>{FormatText(L.job.summary.null_geometry, { n: summary.null_geometry_rows })}</Alert>
                            )}
                            {estimatedSrid !== undefined && <Alert severity="warning" sx={{ py: 0 }}>{UnconfirmedSridText(L, { input: null, srid: estimatedSrid })}</Alert>}
                            {summary?.sync && <Alert severity="info" sx={{ py: 0 }}>{ImportSyncText(L, summary.sync)}</Alert>}
                            {summary?.transcoded_from && <Alert severity="info" sx={{ py: 0 }}>{L.job.summary.transcoded.replace("{enc}", summary.transcoded_from)}</Alert>}
                            {!!summary?.truncated_values && <Alert severity="warning" sx={{ py: 0 }}>{L.job.summary.truncated.replace("{n}", summary.truncated_values.toLocaleString())}</Alert>}
                            {!!summary?.antimeridian_cut && <Alert severity="info" sx={{ py: 0 }}>{FormatText(L.job.summary.antimeridian_cut, { n: summary.antimeridian_cut })}</Alert>}
                            {!!summary?.code_join?.unmatched_keys.length && (
                                <Alert severity="info" sx={{ py: 0 }}>
                                    {L.job.summary.code_join_unmatched.replace("{keys}", summary.code_join.unmatched_keys.map(k => L.job.summary.code_join_unmatched_item.replace("{key}", k.key).replace("{rows}", k.rows.toLocaleString())).join(L.list_separator))}
                                </Alert>
                            )}
                            {!!summary?.code_join?.invalid_rows && (
                                <Alert severity="info" sx={{ py: 0 }}>{FormatText(L.job.summary.code_join_invalid, { n: summary.code_join.invalid_rows })}</Alert>
                            )}
                            {summary?.code_join?.master && (
                                <Alert severity="warning" sx={{ py: 0 }}>
                                    {L.job.summary.code_join_master.replace("{master}", PackText(L, MasterOf(summary.code_join.master.master)?.label) || summary.code_join.master.master)
                                        .replace("{version}", summary.code_join.master.pack_version)}
                                </Alert>
                            )}
                            {openError && <Alert severity="warning" sx={{ py: 0 }}>{L.errors.reasons.internal_error}</Alert>}
                            <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap" }}>
                                {append && summary?.live_uid && (
                                    <Button variant="contained" startIcon={<Icon.OpenInApp />} onClick={() => open(summary.live_uid)}>{L.job.open_live}</Button>
                                )}
                                <Button variant={append && summary?.live_uid ? "outlined" : "contained"} startIcon={<Icon.OpenInApp />} onClick={() => open(record.table_uid)}>
                                    {append ? L.job.open_base : L.job.open}
                                </Button>
                                <Button startIcon={<Icon.Import />} onClick={onAgain}>{L.job.again}</Button>
                                {CanSaveScenario(record.plan) && <SaveTableScenarioButton plan={record.plan} size="medium" usedScenario={usedScenario} />}
                            </Stack>
                        </Stack>
                    )}

                    {["failed", "canceled"].includes(record?.status ?? "") && (
                        <Stack spacing={1}>
                            {record?.status === "failed" && (
                                <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>
                                    {ImportErrorText(L, record.error?.reason, record.plan)}
                                    {record.error?.message && (
                                        <Typography variant="caption" component="div" sx={{ mt: 0.5, fontFamily: "monospace", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                                            {`${L.job.detail}: ${record.error.message}`}
                                        </Typography>
                                    )}
                                </Alert>
                            )}
                            <Stack direction="row" spacing={1}>
                                {onFix && <Button variant="contained" startIcon={<Icon.Edit />} onClick={onFix}>{L.job.fix}</Button>}
                                <Button startIcon={<Icon.Import />} onClick={onAgain}>{L.job.again}</Button>
                            </Stack>
                            {/* Send to the developer / Ask AI (only for failures; not shown for cancels) */}
                            {record?.status === "failed" && <ImportFailureActions importUid={importId} record={record} onAskAi={onAskAi} />}
                        </Stack>
                    )}

                    {job.isError && <Alert severity="error" sx={{ py: 0 }}>{L.errors.unknown}</Alert>}
                </Stack>
            </Paper>
        </Box>
    )
}
