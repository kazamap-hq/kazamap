import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { GeneratedBuildStatus } from "@_views/main/system_settings/generated_basemap_build_status"
import { GeneratedErrorText } from "@_views/main/system_settings/generated_basemap_progress"
import * as Icon from "@_resources/icons"
import { Alert, Box, Card, CardContent, Checkbox, FormControlLabel, Radio, RadioGroup, Stack, Typography } from "@mui/material"
import _ from "ansuko"
import { ScenarioOf } from "kazamap-shared/plugin/registry"
import type { GeneratedBasemapDef } from "kazamap-shared/plugin/types"
import type { GeneratedBasemapProgress } from "kazamap-shared/types/generated_basemap"
import { ListSeparator, Paren } from "@_locales/punct"
import { SetupGeneratedBasemaps, SetupGeneratedChoiceOf, type SetupGeneratedChoice } from "./generated_basemap_choice"

// Blank basemaps made from the masters in setup.
//   SetupGeneratedBasemapsCard: a large card above the Start button (recommended start, or run on the review screen).
//     Shows the purpose, uses, and the amount and time it takes. When the pack names a ready-made one, downloading it is selected from the start, with building
//     and "later" as the other choices; otherwise building is a checkbox that is off. Nothing can be selected on a closed network (import.scenario_fetch: false);
//     then pass the files from the system settings.
//   SetupGeneratedBasemapsProgress: progress on the apply screen (event: generated_basemaps of the POST /setup SSE). The user can go on without waiting.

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
    benefits: {
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(16rem, 1fr))",
        gap: "0.75rem 1.25rem",
    },
    benefit: {
        display: "flex",
        alignItems: "flex-start",
        gap: "0.5rem",
    },
} satisfies StyleSet

/** Icons of the benefit rows (same order as benefits in the locale) */
const BENEFIT_ICONS = [Icon.BenefitColorful, Icon.BenefitOffline, Icon.BenefitTimeAligned, Icon.BenefitCrisp]

/** Rough size of the source boundaries (sum of approxBytes of the scenarios; 0 when unknown) */
const approxBytesOf = (defs: readonly GeneratedBasemapDef[]): number =>
    _.sum(_.uniq(defs.flatMap(d => d.layers.flatMap(l => l.detail ? [l.detail.scenario] : []))).map(id => ScenarioOf(id)?.acquire?.approxBytes ?? 0))

interface CardProps {
    regions: readonly string[]
    /** Automatic fetch of open data (import.scenario_fetch in app.yaml; true when omitted) */
    scenarioFetch: boolean
    /** Only what the user changed (basemap id -> choice) */
    value: Readonly<Record<string, SetupGeneratedChoice>>
    onChange: (value: Record<string, SetupGeneratedChoice>) => void
}

/** Card to choose the blank basemaps to prepare during setup */
export const SetupGeneratedBasemapsCard = ({ regions, scenarioFetch, value, onChange }: CardProps) => {
    const { generated: L } = useSetupLocale()
    const locale = useLocaleKey()
    const defs = SetupGeneratedBasemaps(regions)
    if (!defs.length) { return null }
    const offersPrebuilt = defs.some(d => d.prebuilt)
    const building = defs.filter(d => SetupGeneratedChoiceOf(d, value, scenarioFetch) === "build")
    const bytes = approxBytesOf(building.length ? building : defs)
    const labelOf = (d: Pick<GeneratedBasemapDef, "id" | "label">) => d.label[locale] ?? d.label.en_US ?? Object.values(d.label)[0] ?? d.id
    const choose = (id: string, choice: SetupGeneratedChoice) => onChange({ ...value, [id]: choice })

    return (
        <Card variant="outlined" sx={{ borderRadius: 2, borderColor: "primary.main", borderWidth: 2 }}>
            <CardContent>
                <Stack spacing={1.5}>
                    <Box style={styles.header}>
                        <Icon.Basemap color="primary" sx={{ fontSize: 36 }} />
                        <Box>
                            <Typography variant="h6" sx={{ fontWeight: 700, lineHeight: 1.4 }}>{offersPrebuilt ? L.title_prebuilt : L.title}</Typography>
                            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>{offersPrebuilt ? L.description_prebuilt : L.description}</Typography>
                        </Box>
                    </Box>
                    <Box style={styles.benefits}>
                        {L.benefits.map((b, i) => {
                            const BenefitIcon = BENEFIT_ICONS[i] ?? Icon.Basemap
                            return (
                                <Box key={b.title} style={styles.benefit}>
                                    <BenefitIcon color="primary" fontSize="small" sx={{ mt: 0.25 }} />
                                    <Box>
                                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{b.title}</Typography>
                                        <Typography variant="caption" color="text.secondary">{b.body}</Typography>
                                    </Box>
                                </Box>
                            )
                        })}
                    </Box>
                    {defs.map(d => {
                        const size = approxBytesOf([d])
                        const variants = !!d.variants?.length && <Typography variant="caption" color="text.secondary">{L.variants.replace("{names}", d.variants.map(labelOf).join(ListSeparator()))}</Typography>
                        if (d.prebuilt) {
                            return (
                                <Box key={d.id}>
                                    <Typography variant="body1" sx={{ fontWeight: 700 }}>{labelOf(d)}</Typography>
                                    {variants}
                                    <RadioGroup aria-label={labelOf(d)} value={SetupGeneratedChoiceOf(d, value, scenarioFetch)} onChange={(_e, v) => choose(d.id, v as SetupGeneratedChoice)}>
                                        <FormControlLabel value="prebuilt" disabled={!scenarioFetch} control={<Radio size="small" />}
                                            label={<Typography variant="body2">{L.choices.prebuilt.replace("{size}", FormatBytes(d.prebuilt.bytes))}</Typography>} />
                                        <FormControlLabel value="build" disabled={!scenarioFetch} control={<Radio size="small" />}
                                            label={<Typography variant="body2">{L.choices.build}</Typography>} />
                                        <FormControlLabel value="none" disabled={!scenarioFetch} control={<Radio size="small" />}
                                            label={<Typography variant="body2">{L.choices.none}</Typography>} />
                                    </RadioGroup>
                                </Box>
                            )
                        }
                        return (
                            <FormControlLabel key={d.id} disabled={!scenarioFetch} control={<Checkbox checked={SetupGeneratedChoiceOf(d, value, scenarioFetch) === "build"} onChange={e => choose(d.id, e.target.checked ? "build" : "none")} />}
                                label={(
                                    <Box>
                                        <Typography variant="body1" sx={{ fontWeight: 700 }}>{labelOf(d)}{size ? `${Paren(L.approx.replace("{size}", FormatBytes(size)))}` : ""}</Typography>
                                        {variants}
                                    </Box>
                                )} />
                        )
                    })}
                    {!scenarioFetch
                        ? <Alert severity="info">{offersPrebuilt ? L.no_fetch_prebuilt : L.no_fetch}</Alert>
                        : (!!building.length || defs.some(d => !d.prebuilt))
                            && <Typography variant="body2" color="text.secondary">{bytes ? L.cost.replace("{size}", FormatBytes(bytes)) : L.cost_no_size}</Typography>}
                </Stack>
            </CardContent>
        </Card>
    )
}

/** Progress on the apply screen (also shows the ones finished and the ones that could not be made) */
export const SetupGeneratedBasemapsProgress = ({ basemaps }: { basemaps: GeneratedBasemapProgress[] }) => {
    const { generated: L, settings: { generated_basemaps: GL } } = useSetupLocale()
    const locale = useLocaleKey()
    if (!basemaps.length) { return null }
    return (
        <Card>
            <CardContent>
                <Stack spacing={1}>
                    <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.progress_title}</Typography>
                    {basemaps.map(b => {
                        return (
                            <Box key={b.id}>
                                <Box style={styles.row}>
                                    {b.status === "done" && <Icon.Success color="success" fontSize="small" />}
                                    <Typography variant="body2" sx={{ fontWeight: 700 }}>{b.label[locale] ?? b.label.en_US ?? Object.values(b.label)[0] ?? b.id}</Typography>
                                </Box>
                                {b.status === "building" && (
                                    <GeneratedBuildStatus stage={b.stage} progress={b.progress} updatedAt={b.updated_at} details />
                                )}
                                {b.status === "done" && <Typography variant="caption" color="text.secondary">{L.done}</Typography>}
                                {b.status === "error" && <Alert severity="warning" sx={{ py: 0 }}>{L.failed.replace("{message}", GeneratedErrorText(GL, b.error ?? ""))}</Alert>}
                            </Box>
                        )
                    })}
                    {basemaps.some(b => b.status === "building") && <Typography variant="caption" color="text.secondary">{L.progress_note}</Typography>}
                </Stack>
            </CardContent>
        </Card>
    )
}
