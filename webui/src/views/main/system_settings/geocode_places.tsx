import { WithHelp } from "@_components/help_tip"
import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { Alert, Box, Button, Checkbox, FormControlLabel, Paper, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouterState } from "@tanstack/react-router"
import type { AxiosError } from "axios"
import type { AnyObject } from "kazamap-shared/types"
import type { GeocodePlaceBuildRequest, GeocodePlaceState, GetGeocodePlacesResult } from "kazamap-shared/types/geocode_place"
import { useEffect, useRef, useState } from "react"
import { SYSTEM_JOBS_QUERY_KEY } from "../system_jobs_api"
import { GeneratedBuildStatus } from "./generated_basemap_build_status"
import { GeneratedBasemapUploadDialog } from "./generated_basemap_upload"
import { useGeocodePlaceStageText } from "./geocode_place_progress"

// "Search box town blocks and block numbers" box in the map section of system settings.
// Shows per-source state from GET /system/geocode_places (rows built, stale mark, estimate before building) and progress; Build / Rebuild
// call POST .../build. Reloads while building. Shows nothing without declared sources (no region pack that can build them).
// Uploading files for closed networks uses the same dialog as blank basemaps.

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
    buttons: {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "0.5rem",
    },
} satisfies StyleSet

/** Reload interval while building */
const POLL_MS = 3000

const reasonOf = (e: unknown): string => {
    const reason = (e as AxiosError<AnyObject>)?.response?.data?.reason
    return typeof reason === "string" ? reason : String((e as Error)?.message ?? e)
}

export const GeocodePlacesPanel = () => {
    const { settings: { geocode_places: L, generated_basemaps: LG } } = useSetupLocale()
    const locale = useLocaleKey()
    const { GetFirst, PostFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const stageText = useGeocodePlaceStageText()
    const list = useQuery({
        queryKey: ["geocode_places"],
        queryFn: () => GetFirst<GetGeocodePlacesResult>("system/geocode_places"),
        refetchInterval: q => q.state.data?.build && q.state.data.build.status !== "error" ? POLL_MS : false,
        refetchOnWindowFocus: false,
        retry: false,
    })
    const [force, setForce] = useState(false)
    // Coming from the header jobs box with #geocode_places, scroll to the box once the list is shown
    const hash = useRouterState({ select: s => s.location.hash })
    const rootRef = useRef<HTMLDivElement>(null)
    const places = list.data?.places ?? []
    const build = list.data?.build ?? null
    const shown = places.length > 0
    useEffect(() => {
        if (shown && hash === "geocode_places") { rootRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }) }
    }, [shown, hash])
    const [startError, setStartError] = useState("")
    const [uploading, setUploading] = useState(false)

    const duration = (seconds: number) => seconds >= 3600
        ? LG.hours.replace("{n}", (seconds / 3600).toFixed(1))
        : LG.minutes.replace("{n}", String(Math.max(1, Math.ceil(seconds / 60))))
    const titleOf = (p: GeocodePlaceState) => p.title[locale] ?? p.title.en_US ?? Object.values(p.title)[0] ?? p.scenario
    // Total estimate of the sources fetched on click (all for a refetch, else the unbuilt and stale ones)
    const todo = places.filter(p => force || p.state !== "current")
    const estimate = L.estimate.replace("{time}", duration(todo.reduce((n, p) => n + p.estimate_seconds, 0)))
    const building = build?.status === "building" || build?.status === "queued"
    const allCurrent = places.length > 0 && places.every(p => p.state === "current")

    const post = async (uploads?: Record<string, string[]>) => {
        await PostFirst("system/geocode_places/build", { force, ...uploads ? { uploads } : {} } satisfies GeocodePlaceBuildRequest)
            .catch(e => { throw new Error(reasonOf(e)) })
            .finally(() => {
                void list.refetch()
                void queryClient.invalidateQueries({ queryKey: SYSTEM_JOBS_QUERY_KEY })
            })
    }
    const start = async () => {
        if (!await getDialog().confirm(L.build_confirm.replace("{estimate}", estimate), { okLabel: allCurrent ? L.rebuild : L.build })) { return }
        setStartError("")
        await post().catch(e => setStartError((e as Error).message))
    }

    if (list.isError) {
        return <Alert severity="warning">{L.load_failed.replace("{message}", String((list.error as Error)?.message ?? list.error))}</Alert>
    }
    if (!places.length) { return null }

    return (
        <Box ref={rootRef} id="geocode_places" style={styles.root}>
            <WithHelp id="settings.geocode_places" label={L.title} text={L.description}>
                <Typography variant="subtitle2">{L.title}</Typography>
            </WithHelp>
            <Paper variant="outlined" style={styles.item}>
                {places.map(p => (
                    <Box key={p.scenario}>
                        <Typography variant="body2" sx={{ fontWeight: "bold" }}>{titleOf(p)}</Typography>
                        <Typography variant="body2" color="text.secondary">
                            {p.state === "missing" ? L.state_missing : (p.state === "stale" ? L.state_stale : L.state_current).replace("{count}", (p.row_count ?? 0).toLocaleString())}
                            {" · "}{L.size.replace("{size}", FormatBytes(p.approx_bytes))}
                        </Typography>
                    </Box>
                ))}
                {build && build.status !== "error" && (
                    <GeneratedBuildStatus
                        stage="details"
                        progress={build.progress}
                        updatedAt={build.updated_at}
                        stageText={L.building.replace("{stage}", stageText(build.status, build.progress))}
                        variant="body2"
                        details
                    />
                )}
                {build?.status === "error" && <Alert severity="error">{L.failed.replace("{message}", build.error ?? "")}</Alert>}
                {startError && <Alert severity="error">{L.start_failed.replace("{reason}", startError)}</Alert>}
                {!building && (
                    <>
                        <Typography variant="caption" color="text.secondary">{estimate}</Typography>
                        <Box style={styles.buttons}>
                            <Button size="small" variant={allCurrent ? "outlined" : "contained"} onClick={() => void start()}>{allCurrent ? L.rebuild : L.build}</Button>
                            <Button size="small" onClick={() => setUploading(true)}>{L.upload}</Button>
                            {!allCurrent && places.some(p => p.state !== "missing") && (
                                <FormControlLabel
                                    control={<Checkbox size="small" checked={force} onChange={e => setForce(e.target.checked)} />}
                                    label={<Typography variant="body2">{L.force}</Typography>}
                                />
                            )}
                        </Box>
                    </>
                )}
            </Paper>
            <GeneratedBasemapUploadDialog
                open={uploading}
                name={L.title}
                title={L.upload_title}
                filesPath="system/geocode_places/files"
                estimate={estimate}
                onClose={() => setUploading(false)}
                onStart={uploads => post(uploads)}
            />
        </Box>
    )
}
