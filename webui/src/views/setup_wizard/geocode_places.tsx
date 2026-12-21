import { GuideLink } from "@_components/guide"
import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { GeneratedBuildStatus } from "@_views/main/system_settings/generated_basemap_build_status"
import { useGeocodePlaceStageText } from "@_views/main/system_settings/geocode_place_progress"
import * as Icon from "@_resources/icons"
import { Alert, Box, Card, CardContent, Checkbox, FormControlLabel, Stack, Typography } from "@mui/material"
import _ from "ansuko"
import { GeocodePlaceEntries, ScenarioOf } from "kazamap-shared/plugin/registry"
import type { SetupGeocodePlaceProgress } from "kazamap-shared/types/geocode_place"

// Town blocks and lot numbers for the search box, in setup: a small card below the blank basemap card (generated_basemaps.tsx), and the progress on the apply screen.
//   SetupGeocodePlacesCard: shown only when a pack of the selected countries or regions has a source it can build (the geocoder's searchPlaces). Nothing is selected by default.
//     Shows the purpose, and the amount and time it takes. It cannot be selected on a closed network (import.scenario_fetch: false); then pass the files from the system settings and make them there.
//   SetupGeocodePlacesProgress: progress on the apply screen (event: geocode_places of the POST /setup SSE). The user can go on without waiting.

const styles = {
    header: {
        display: "flex",
        alignItems: "flex-start",
        gap: "0.75rem",
    },
    row: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
} satisfies StyleSet

/** Whether the selected countries or regions can build it */
export const SetupHasGeocodePlaces = (regions: readonly string[]): boolean => GeocodePlaceEntries(regions).length > 0

/** Rough size of the source data (sum of approxBytes of the scenarios; 0 when unknown) */
const approxBytesOf = (regions: readonly string[]): number => _.sum(GeocodePlaceEntries(regions).map(e => ScenarioOf(e.scenario)?.acquire?.approxBytes ?? 0))

interface CardProps {
    regions: readonly string[]
    /** Automatic fetch of open data (import.scenario_fetch in app.yaml; true when omitted) */
    scenarioFetch: boolean
    value: boolean
    onChange: (on: boolean) => void
}

/** Card to choose building the town block and lot number data during setup (none by default) */
export const SetupGeocodePlacesCard = ({ regions, scenarioFetch, value, onChange }: CardProps) => {
    const { places: L } = useSetupLocale()
    if (!SetupHasGeocodePlaces(regions)) { return null }
    const bytes = approxBytesOf(regions)
    return (
        <Card variant="outlined" sx={{ borderRadius: 2 }}>
            <CardContent>
                <Stack spacing={1}>
                    <Box style={styles.header}>
                        <Icon.Search color="primary" sx={{ fontSize: 32 }} />
                        <Box>
                            <FormControlLabel disabled={!scenarioFetch}
                                control={<Checkbox checked={scenarioFetch && value} onChange={e => onChange(e.target.checked)} />}
                                label={<Typography variant="subtitle1" sx={{ fontWeight: 700, lineHeight: 1.4 }}>{L.title}</Typography>} />
                            <Typography variant="body2" color="text.secondary">{L.description}</Typography>
                        </Box>
                    </Box>
                    {scenarioFetch
                        ? <Typography variant="body2" color="text.secondary">{bytes ? L.cost.replace("{size}", FormatBytes(bytes)) : L.cost_no_size}</Typography>
                        : <Alert severity="info">{L.no_fetch}</Alert>}
                    <Box><GuideLink guide="map-search" section="4" /></Box>
                </Stack>
            </CardContent>
        </Card>
    )
}

/** Progress on the apply screen (also shows the ones finished and the ones that could not be made) */
export const SetupGeocodePlacesProgress = ({ progress }: { progress: SetupGeocodePlaceProgress | null }) => {
    const { places: L } = useSetupLocale()
    const stageText = useGeocodePlaceStageText()
    useLocaleKey()
    if (!progress) { return null }
    const { status, build } = progress
    return (
        <Card>
            <CardContent>
                <Stack spacing={1}>
                    <Box style={styles.row}>
                        {status === "done" && <Icon.Success color="success" fontSize="small" />}
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.progress_title}</Typography>
                    </Box>
                    {status === "building" && build && (
                        <GeneratedBuildStatus stage="details" progress={build.progress} updatedAt={build.updated_at}
                            stageText={stageText(build.status, build.progress)} details />
                    )}
                    {status === "done" && <Typography variant="caption" color="text.secondary">{L.done}</Typography>}
                    {status === "error" && <Alert severity="warning" sx={{ py: 0 }}>{L.failed.replace("{message}", progress.error ?? "")}</Alert>}
                    {status === "building" && <Typography variant="caption" color="text.secondary">{L.progress_note}</Typography>}
                </Stack>
            </CardContent>
        </Card>
    )
}
