import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import type { SectionId } from "@_views/setup_wizard/sections/types"
import * as Icon from "@_resources/icons"
import { Badge, Box, Button, CircularProgress, IconButton, Popover, Stack, Tooltip, Typography } from "@mui/material"
import type { SystemJob } from "kazamap-shared/types/system_job"
import { useState } from "react"
import { useClearSystemJobs, useSystemJobs } from "./system_jobs_api"
import { GeneratedBuildStatus } from "./system_settings/generated_basemap_build_status"
import { GeneratedErrorText } from "./system_settings/generated_basemap_progress"
import { useGeocodePlaceStageText } from "./system_settings/geocode_place_progress"

// Job tray in the header (admin only; GET /system/jobs: building blank basemaps and search town/lot-number data).
// The icon is shown only while something is running or finished jobs (success or failure) are not cleared yet, like the browser's download list.
// A finished job puts a badge on the icon corner (red if any failed, green if all succeeded). Pressing it lists name, step and progress
// (finished ones show time and result, and Clear) with a button to the system settings. Loading is in system_jobs_api.ts.

const styles = {
    popover: {
        width: "min(380px, calc(100vw - 32px))",
        maxHeight: "min(480px, calc(100vh - 96px))",
        overflowY: "auto",
        padding: "0.5rem 1rem",
    },
    item: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        padding: "0.5rem 0",
        minWidth: 0,
    },
    itemHead: {
        display: "flex",
        alignItems: "flex-start",
        gap: "0.25rem",
        minWidth: 0,
    },
    itemTitle: {
        flex: 1,
        minWidth: 0,
    },
} satisfies StyleSet

/** Where to jump in the system settings: the section that shows the progress, and the box in it (hash is the box's id) */
export type SystemJobSettingsTarget = { section: SectionId, hash: string }
const SETTINGS_TARGETS: Record<SystemJob["kind"], SystemJobSettingsTarget> = {
    generated_basemap: { section: "app", hash: "generated_basemaps" },
    geocode_places: { section: "app", hash: "geocode_places" },
}

/** Header icon and popover listing the jobs. Renders nothing for non-admins or when there is nothing to show. */
export const SystemJobsTray = ({ admin, onShowSettings }: { admin: boolean, onShowSettings: (target: SystemJobSettingsTarget) => void }) => {
    const { settings: { jobs: L, generated_basemaps: GL } } = useSetupLocale()
    const locale = useLocaleKey()
    const jobs = useSystemJobs(admin)
    const clear = useClearSystemJobs()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    const list = jobs.data ?? []
    const finished = list.filter(j => j.finished_at)
    const failed = finished.some(j => j.status === "error")
    const labelOf = (j: SystemJob) => j.kind === "generated_basemap" ? j.label[locale] ?? j.label.en_US ?? Object.values(j.label)[0] ?? j.id : L.geocode_places_name
    const placeText = useGeocodePlaceStageText()

    if (!admin || !list.length) { return null }
    return (
        <>
            <Tooltip title={L.open}>
                <IconButton aria-label={L.open} color="primary" onClick={e => setAnchor(e.currentTarget)}>
                    <Badge variant="dot" color={failed ? "error" : "success"} invisible={!finished.length}>
                        <Icon.Jobs />
                    </Badge>
                </IconButton>
            </Tooltip>
            <Popover
                open={!!anchor}
                anchorEl={anchor}
                onClose={() => setAnchor(null)}
                anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
                transformOrigin={{ vertical: "top", horizontal: "right" }}
            >
                <Box style={styles.popover}>
                    <Stack divider={<Box sx={{ borderTop: 1, borderColor: "divider" }} />}>
                        {list.map(j => {
                            return (
                                <Box key={`${j.key}:${j.finished_at ?? ""}`} style={styles.item}>
                                    <Box style={styles.itemHead}>
                                        <Box style={styles.itemTitle}>
                                            <Typography variant="caption" color="text.secondary">{L.kinds[j.kind]}</Typography>
                                            <Typography variant="body2" sx={{ fontWeight: 700, overflowWrap: "anywhere" }}>{labelOf(j)}</Typography>
                                        </Box>
                                        {j.finished_at && (
                                            <Tooltip title={L.clear}>
                                                <IconButton size="small" aria-label={L.clear} disabled={clear.isPending} onClick={() => clear.mutate([j.key])}>
                                                    <Icon.Remove fontSize="small" />
                                                </IconButton>
                                            </Tooltip>
                                        )}
                                    </Box>
                                    {j.finished_at
                                        ? (
                                            <Typography variant="caption" color={j.status === "error" ? "error" : "success.main"} sx={{ overflowWrap: "anywhere" }}>
                                                {(j.status === "error" ? L.error.replace("{message}", j.kind === "generated_basemap" ? GeneratedErrorText(GL, j.error ?? "") : j.error ?? "") : L.done).replace("{time}", new Date(j.finished_at).toLocaleString())}
                                            </Typography>
                                        )
                                        : j.kind === "generated_basemap"
                                            ? <GeneratedBuildStatus stage={j.stage} progress={j.progress} updatedAt={j.updated_at} />
                                            : <GeneratedBuildStatus stage="details" progress={j.progress} updatedAt={j.updated_at} stageText={placeText(j.status === "done" ? "building" : j.status, j.progress)} />}
                                </Box>
                            )
                        })}
                    </Stack>
                    <Box sx={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 1, pt: 0.5 }}>
                        {jobs.isFetching && <CircularProgress size={14} />}
                        {!!finished.length && <Button size="small" disabled={clear.isPending} onClick={() => clear.mutate(finished.map(j => j.key))}>{L.clear_all}</Button>}
                        <Button size="small" onClick={() => { setAnchor(null); onShowSettings(SETTINGS_TARGETS[list[0].kind]) }}>{L.show_settings}</Button>
                    </Box>
                </Box>
            </Popover>
        </>
    )
}
