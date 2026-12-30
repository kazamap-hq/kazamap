import { WithHelp } from "@_components/help_tip"
import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { Alert, Box, Button, Checkbox, FormControlLabel, Paper, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouterState } from "@tanstack/react-router"
import { GeneratedBasemapEntries } from "kazamap-shared/plugin/registry"
import type { GeneratedBasemapBuildRequest, GeneratedBasemapImportRequest, GeneratedBasemapState, GetGeneratedBasemapsResult } from "kazamap-shared/types/generated_basemap"
import { useEffect, useRef, useState } from "react"
import { SYSTEM_JOBS_QUERY_KEY } from "../system_jobs_api"
import { GeneratedBasemapExportDialog } from "./generated_basemap_export"
import { GeneratedBasemapImportDialog } from "./generated_basemap_import"
import { GeneratedErrorText, GeneratedRequestError } from "./generated_basemap_progress"
import { GeneratedBasemapUploadDialog } from "./generated_basemap_upload"
import { GeneratedBuildStatus } from "./generated_basemap_build_status"
import { ListSeparator } from "@_locales/punct"

// "Blank basemaps built from region masters" box in the map section of system settings.
// Shows GET /system/generated_basemaps (built version, why stale, step and progress, estimate before building), and Build / Rebuild
// call POST /system/generated_basemaps/:id/build. A ready-made one can be put in place instead (POST .../import: downloaded from where the pack says, or from
// two files), and the served one can be written out as those two files. Reloads while building. Shows nothing without build definitions.
// Built ones get a "Show in the basemap list" checkbox (per parent and variant). Unchecking writes { id, hidden: true } to map.basemaps
// in app.yaml (only the draft changes; saving is the settings "Continue to save").

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    item: {
        padding: "0.75rem",
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
    },
    head: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.5rem",
    },
    ways: {
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        marginTop: "0.25rem",
    },
    buttons: {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "0.5rem",
    },
} satisfies StyleSet

/** Reload interval while building */
const POLL_MS = 3000

/** Whether the served version is the ready-made one the pack names now (so there is nothing newer to download) */
const hasPrebuilt = (b: GeneratedBasemapState): boolean => b.built?.origin?.kind === "prebuilt" && b.built.bytes === b.prebuilt?.bytes

export const GeneratedBasemapsPanel = ({ hidden, onHiddenChange }: {
    /** ids hidden in map.basemaps (draft value) */
    hidden: readonly string[]
    onHiddenChange: (id: string, hidden: boolean) => void
}) => {
    const { settings: { generated_basemaps: L } } = useSetupLocale()
    const locale = useLocaleKey()
    const { GetFirst, PostFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const list = useQuery({
        queryKey: ["generated_basemaps"],
        queryFn: () => GetFirst<GetGeneratedBasemapsResult>("system/generated_basemaps").then(r => r?.basemaps ?? []),
        refetchInterval: q => q.state.data?.some(b => b.build?.status === "building") ? POLL_MS : false,
        refetchOnWindowFocus: false,
        retry: false,
    })
    const [force, setForce] = useState<Record<string, boolean>>({})
    // Coming from the header jobs box with #generated_basemaps, scroll to the box once the list is shown
    const hash = useRouterState({ select: s => s.location.hash })
    const rootRef = useRef<HTMLDivElement>(null)
    const shown = !!list.data?.length
    useEffect(() => {
        if (shown && hash === "generated_basemaps") { rootRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }) }
    }, [shown, hash])
    const [startError, setStartError] = useState<Record<string, string>>({})
    // Dialog to build from uploaded files (id of the basemap it is open for)
    const [uploading, setUploading] = useState<string | null>(null)
    // Dialogs to put ready-made files in place and to write out the served version (id of the basemap they are open for)
    const [importing, setImporting] = useState<string | null>(null)
    const [exporting, setExporting] = useState<string | null>(null)

    const duration = (seconds: number) => seconds >= 3600
        ? L.hours.replace("{n}", (seconds / 3600).toFixed(1))
        : L.minutes.replace("{n}", String(Math.max(1, Math.ceil(seconds / 60))))
    // With "Also refetch source boundaries", the estimate covers all pairs
    const estimateText = (b: GeneratedBasemapState) => L.estimate
        .replace("{details}", duration(force[b.id] ? b.estimate.details_force_seconds : b.estimate.details_seconds))
        .replace("{tiles}", b.estimate.tiles_seconds === null ? L.estimate_tiles_unknown : duration(b.estimate.tiles_seconds))
    const labelOf = (b: Pick<GeneratedBasemapState, "id" | "label">) => b.label[locale] ?? b.label.en_US ?? Object.values(b.label)[0] ?? b.id

    // Failures are thrown as text (shown in the box, or in the dialog that started it)
    const request = async (b: GeneratedBasemapState, action: "build" | "import", body: GeneratedBasemapBuildRequest | GeneratedBasemapImportRequest) => {
        await PostFirst(`system/generated_basemaps/${encodeURIComponent(b.id)}/${action}`, body)
            .catch(e => { throw new Error(GeneratedErrorText(L, GeneratedRequestError(e))) })
            .finally(() => {
                void list.refetch()
                // Show it in the header jobs. Once built it also appears in the basemap list (GET /system/map), so mark that for reload at the start
                void queryClient.invalidateQueries({ queryKey: SYSTEM_JOBS_QUERY_KEY })
                void queryClient.invalidateQueries({ queryKey: ["system", "map"] })
            })
    }
    // uploads are source boundary files uploaded for closed networks
    const post = (b: GeneratedBasemapState, uploads?: Record<string, string[]>) => request(b, "build", { force: !!force[b.id], ...uploads ? { uploads } : {} })
    const startShown = async (b: GeneratedBasemapState, run: () => Promise<void>) => {
        setStartError(e => ({ ...e, [b.id]: "" }))
        await run().catch(e => setStartError(s => ({ ...s, [b.id]: (e as Error).message })))
    }
    const download = async (b: GeneratedBasemapState) => {
        if (!await getDialog().confirm(L.download_confirm.replace("{name}", labelOf(b)).replace("{size}", FormatBytes(b.prebuilt?.bytes ?? 0)), { okLabel: L.download_ok })) { return }
        await startShown(b, () => request(b, "import", { source: "prebuilt" }))
    }
    const start = async (b: GeneratedBasemapState) => {
        if (!await getDialog().confirm(L.build_confirm.replace("{name}", labelOf(b)).replace("{estimate}", estimateText(b)), { okLabel: b.built ? L.rebuild : L.build })) { return }
        await startShown(b, () => post(b))
    }
    const uploadingBasemap = list.data?.find(b => b.id === uploading)
    const importingBasemap = list.data?.find(b => b.id === importing)
    const exportingBasemap = list.data?.find(b => b.id === exporting)

    if (list.isError) {
        return <Alert severity="warning">{L.load_failed.replace("{message}", String((list.error as Error)?.message ?? list.error))}</Alert>
    }
    if (!list.data?.length) { return null }

    return (
        <Box ref={rootRef} id="generated_basemaps" style={styles.root}>
            <WithHelp id="settings.map" label={L.title} text={L.description}>
                <Typography variant="subtitle2">{L.title}</Typography>
            </WithHelp>
            {list.data.map(b => {
                const building = b.build?.status === "building"
                const origin = b.built?.origin
                // The one to press first is filled: the download when there is one to get, else the build
                const wanted = !b.built || !!b.built.stale.length
                const downloadFirst = !!b.prebuilt?.available && !hasPrebuilt(b)
                return (
                    <Paper key={b.id} variant="outlined" style={styles.item}>
                        <Box style={styles.head}>
                            <Typography variant="body2" sx={{ fontWeight: "bold" }}>{labelOf(b)}</Typography>
                            {b.built && <Button size="small" onClick={() => setExporting(b.id)}>{L.export}</Button>}
                        </Box>
                        {!!b.variants.length && <Typography variant="caption" color="text.secondary">{L.variants.replace("{names}", b.variants.map(labelOf).join(ListSeparator()))}</Typography>}
                        <Typography variant="body2" color="text.secondary">
                            {b.built
                                ? (origin && origin.kind !== "built" ? L.imported[origin.kind].replace("{origin_date}", new Date(origin.built_at).toLocaleDateString()) : L.built)
                                    .replace("{date}", new Date(b.built.built_at).toLocaleString())
                                    .replace("{as_of}", b.built.as_of?.slice(0, 4) ?? "-")
                                    .replace("{tiles}", b.built.tile_count.toLocaleString())
                                    .replace("{size}", FormatBytes(b.built.bytes))
                                : L.not_built}
                        </Typography>
                        {!!b.built?.stale.length && (
                            <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>{(building ? L.stale_building : L.stale).replace("{reasons}", b.built.stale.map(r => L.stale_reasons[r]).join(ListSeparator()))}</Alert>
                        )}
                        {building && (
                            <GeneratedBuildStatus
                                stage={b.build?.stage ?? null}
                                progress={b.build?.progress ?? null}
                                updatedAt={b.build?.updated_at}
                                format={text => (b.build?.stage === "import" ? L.importing : L.building).replace("{stage}", text)}
                                variant="body2"
                                details
                            />
                        )}
                        {b.built && (
                            <Box style={styles.buttons}>
                                <Typography variant="body2" color="text.secondary">{L.show_in_list}</Typography>
                                {[b, ...b.variants].map(v => (
                                    <FormControlLabel
                                        key={v.id}
                                        control={<Checkbox size="small" checked={!hidden.includes(v.id)} onChange={e => onHiddenChange(v.id, !e.target.checked)} />}
                                        label={<Typography variant="body2">{labelOf(v)}</Typography>}
                                    />
                                ))}
                            </Box>
                        )}
                        {b.build?.status === "error" && <Alert severity="error">{(b.build.stage === "import" ? L.import_failed : L.failed).replace("{message}", GeneratedErrorText(L, b.build.error ?? ""))}</Alert>}
                        {startError[b.id] && <Alert severity="error">{L.start_failed.replace("{reason}", startError[b.id])}</Alert>}
                        {b.blocked && <Alert severity="info">{L.blocked[b.blocked]}</Alert>}
                        {!building && b.blocked !== "tile_server_unavailable" && (
                            <Box style={styles.ways}>
                                <Box>
                                    <Typography variant="subtitle2">{L.way_ready_made}</Typography>
                                    {b.prebuilt && !b.prebuilt.available && <Typography variant="caption" color="text.secondary">{L.download_off.replace("{size}", FormatBytes(b.prebuilt.bytes))}</Typography>}
                                    <Box style={styles.buttons}>
                                        {b.prebuilt?.available && (
                                            <Button size="small" variant={wanted && downloadFirst ? "contained" : "outlined"} onClick={() => void download(b)}>{L.download.replace("{size}", FormatBytes(b.prebuilt.bytes))}</Button>
                                        )}
                                        <Button size="small" onClick={() => setImporting(b.id)}>{L.import}</Button>
                                    </Box>
                                </Box>
                                {/* What blocks building (masters, boundary scenarios) is not needed for a ready-made one */}
                                {!b.blocked && (
                                    <Box>
                                        <Typography variant="subtitle2">{L.way_build}</Typography>
                                        <Typography variant="caption" color="text.secondary">{estimateText(b)}</Typography>
                                        <Box style={styles.buttons}>
                                            <Button size="small" variant={wanted && !downloadFirst ? "contained" : "outlined"} onClick={() => void start(b)}>
                                                {b.built ? L.rebuild : L.build}
                                            </Button>
                                            <Button size="small" onClick={() => setUploading(b.id)}>{L.upload}</Button>
                                            {b.built && (
                                                <FormControlLabel
                                                    control={<Checkbox size="small" checked={!!force[b.id]} onChange={e => setForce(f => ({ ...f, [b.id]: e.target.checked }))} />}
                                                    label={<Typography variant="body2">{L.force}</Typography>}
                                                />
                                            )}
                                        </Box>
                                    </Box>
                                )}
                            </Box>
                        )}
                    </Paper>
                )
            })}
            <GeneratedBasemapUploadDialog
                open={!!uploadingBasemap}
                name={uploadingBasemap ? labelOf(uploadingBasemap) : ""}
                estimate={uploadingBasemap ? estimateText(uploadingBasemap) : ""}
                onClose={() => setUploading(null)}
                onStart={uploads => uploadingBasemap ? post(uploadingBasemap, uploads) : Promise.resolve()}
            />
            <GeneratedBasemapImportDialog
                def={importingBasemap ? GeneratedBasemapEntries().find(e => e.def.id === importingBasemap.id)?.def ?? null : null}
                name={importingBasemap ? labelOf(importingBasemap) : ""}
                onClose={() => setImporting(null)}
                onStart={body => importingBasemap ? request(importingBasemap, "import", body) : Promise.resolve()}
            />
            <GeneratedBasemapExportDialog id={exportingBasemap?.id ?? null} name={exportingBasemap ? labelOf(exportingBasemap) : ""} onClose={() => setExporting(null)} />
        </Box>
    )
}
