import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Card, CardContent, Chip, CircularProgress, Stack, Typography } from "@mui/material"
import _ from "ansuko"
import { GENERATE_PASSWORD } from "kazamap-shared/setup/connection"
import { useCallback, useEffect, useState } from "react"
import { SETUP_SECTIONS } from "./sections"
import { DiffSection, IsSectionChanged, MissingSecretsOf } from "./sections/draft"
import type { SectionId, SetupDraft } from "./sections/types"
import type { SetupGeneratedChoice } from "./generated_basemap_choice"
import { SetupGeneratedBasemapsCard } from "./generated_basemaps"
import { SetupGeocodePlacesCard } from "./geocode_places"
import { SetupFontsCard, SetupFontsUploading, type SetupFontFile } from "./fonts"
import { FoldRegionMap } from "./map_config"
import { DropUnusedFirstAdmin } from "./sections/auth/first_admin_roles"
import type { AnyObject } from "kazamap-shared/types"
import { LabelSeparator } from "@_locales/punct"

// Review screen. Per section it shows the difference from the defaults, warnings and the POST /setup/check result,
// and "Fix" goes back to that section of the customize screen for sections that could not be verified

const styles = {
    header: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
    },
    diff: {
        fontFamily: "monospace",
        fontSize: "0.8rem",
        wordBreak: "break-all",
    },
    check: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        marginTop: "0.75rem",
    },
} satisfies StyleSet

/** Return value of POST /setup/check (per section, true or an error code) */
type CheckResult = Partial<Record<SectionId, true | string>>

interface Props {
    draft: SetupDraft
    onBack: (s?: SectionId) => void
    onRun: () => void
    /** Blank basemaps to build after applying (the card above the Run button) */
    generated: Readonly<Record<string, SetupGeneratedChoice>>
    onChangeGenerated: (value: Record<string, SetupGeneratedChoice>) => void
    places: boolean
    onChangePlaces: (on: boolean) => void
    fonts: readonly SetupFontFile[]
    onChangeFonts: (update: (files: SetupFontFile[]) => SetupFontFile[]) => void
}

const SetupReview = ({ draft, onBack, onRun, generated, onChangeGenerated, places, onChangePlaces, fonts, onChangeFonts }: Props) => {

    const LSetup = useSetupLocale()
    const { review: L, sections: SL, progress: { status: statusLabels } } = LSetup
    const { PostFirst } = UseApiManager()
    const sections = SETUP_SECTIONS.filter(d => d.modes.includes("setup"))

    // Incremented by "Check again" (reruns the effect). Results carry the attempt they belong to, so it shows "checking" until the current attempt's result arrives
    const [checkCount, setCheckCount] = useState(0)
    const [settled, setSettled] = useState<{ count: number, result?: CheckResult, error?: string }>()
    const checking = settled?.count !== checkCount
    const result = checking ? undefined : settled?.result
    const requestError = checking ? undefined : settled?.error

    // Checks on entering (nothing is written; each connection waits up to 5 seconds). Stale results from StrictMode's double run or from going back are discarded
    useEffect(() => {
        let stale = false
        PostFirst<CheckResult>("setup/check", FoldRegionMap(DropUnusedFirstAdmin(draft.values)))
            .then(r => { if (!stale) { setSettled({ count: checkCount, result: r ?? {} }) } })
            .catch(e => { if (!stale) { setSettled({ count: checkCount, error: String((e as Error)?.message ?? e) }) } })
        return () => { stale = true }
    }, [draft.values, checkCount, PostFirst])

    const failed = sections.filter(d => !_.isNil(result?.[d.id]) && result?.[d.id] !== true).map(d => d.id)

    const format = (value: unknown, secret: boolean) => {
        if (value === undefined) { return L.empty }
        // Values the API makes at run time (the bundled DB's admin user password) are not masked; it says so instead
        if (value === GENERATE_PASSWORD) { return L.generate_password }
        if (secret) { return L.masked }
        return typeof value === "string" ? value : JSON.stringify(value)
    }

    const retry = useCallback(() => setCheckCount(c => c + 1), [])

    return (
        <Stack spacing={2} sx={{ width: "100%", maxWidth: 720 }}>
            <Box sx={{ textAlign: "center", pb: 1 }}>
                <Typography variant="h5" sx={{ fontWeight: 800 }}>{L.title}</Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>{L.description}</Typography>
            </Box>

            {requestError && (
                <Alert severity="warning" sx={{ whiteSpace: "pre-line" }}>{L.check.request_failed.replace("{message}", requestError)}</Alert>
            )}
            {!checking && failed.length > 0 && (
                <Alert severity="error">{L.check.failed}</Alert>
            )}

            {sections.map(d => {
                const changed = IsSectionChanged(draft, d.id)
                const missing = MissingSecretsOf(draft, d.id)
                const warnings = d.warnings?.(draft.values[d.id], draft.base[d.id], draft.values) ?? []
                const check = result?.[d.id]
                return (
                    <Card key={d.id} variant="outlined" sx={failed.includes(d.id) ? { borderColor: "error.main" } : undefined}>
                        <CardContent>
                            <Box style={styles.header}>
                                <d.icon fontSize="small" color={changed ? "primary" : "action"} />
                                <Box sx={{ flex: 1, minWidth: 0 }}>
                                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{SL[d.id].title}</Typography>
                                    <Typography variant="caption" color="text.secondary">{d.summary(draft.values[d.id], LSetup)}</Typography>
                                </Box>
                                <Chip size="small" label={changed ? L.changed : L.unchanged} color={changed ? "primary" : "default"} variant={changed ? "filled" : "outlined"} />
                            </Box>
                            {changed && (
                                <Stack spacing={0.5} sx={{ mt: 1.5 }}>
                                    {DiffSection(draft, d.id).map(e => (
                                        <Typography key={e.path} style={styles.diff}>
                                            {e.path}{LabelSeparator()}{format(e.before, e.secret)} → {format(e.after, e.secret)}
                                        </Typography>
                                    ))}
                                </Stack>
                            )}
                            {missing.length > 0 && (
                                <Alert severity="warning" sx={{ mt: 1.5 }}>{L.missing_secret.replace("{paths}", missing.join(", "))}</Alert>
                            )}
                            {warnings.map(w => (
                                <Alert key={w.code} severity={w.severity} sx={{ mt: 1.5 }}>{L.warnings[w.code]}</Alert>
                            ))}
                            {d.ReviewExtra && <d.ReviewExtra value={draft.values[d.id]} values={draft.values} />}
                            {checking ? (
                                <Box style={styles.check}>
                                    <CircularProgress size={16} />
                                    <Typography variant="body2" color="text.secondary">{L.check.running}</Typography>
                                </Box>
                            ) : check === true ? (
                                <Box style={styles.check}>
                                    <Icon.Success fontSize="small" color="success" />
                                    <Typography variant="body2" color="text.secondary">{L.check.ok}</Typography>
                                </Box>
                            ) : !_.isNil(check) && (
                                <Box style={styles.check}>
                                    <Icon.Error fontSize="small" color="error" />
                                    <Typography variant="body2" color="error" sx={{ flex: 1, minWidth: 0, whiteSpace: "pre-line" }}>
                                        {(statusLabels as Record<string, string>)[check] ?? check}
                                    </Typography>
                                    <Button size="small" variant="outlined" color="error" startIcon={<Icon.Edit />} onClick={() => onBack(d.id)}>
                                        {L.check.fix}
                                    </Button>
                                </Box>
                            )}
                        </CardContent>
                    </Card>
                )
            })}

            <SetupGeneratedBasemapsCard
                regions={(draft.values.region_map?.regions ?? []) as string[]}
                scenarioFetch={(draft.values.app?.import as AnyObject | undefined)?.scenario_fetch !== false}
                value={generated}
                onChange={onChangeGenerated}
            />

            <SetupGeocodePlacesCard
                regions={(draft.values.region_map?.regions ?? []) as string[]}
                scenarioFetch={(draft.values.app?.import as AnyObject | undefined)?.scenario_fetch !== false}
                value={places}
                onChange={onChangePlaces}
            />

            <SetupFontsCard value={fonts} onChange={onChangeFonts} />

            <Box sx={{ display: "flex", justifyContent: "flex-end", gap: 1.5, flexWrap: "wrap" }}>
                <Button variant="outlined" size="large" startIcon={<Icon.Back />} onClick={() => onBack()}>{L.back}</Button>
                <Button variant="outlined" size="large" startIcon={<Icon.Reload />} onClick={retry} disabled={checking}>{L.check.retry}</Button>
                <Button
                    variant="contained"
                    size="large"
                    startIcon={<Icon.StartSetup />}
                    onClick={onRun}
                    disabled={checking || failed.length > 0 || SetupFontsUploading(fonts)}
                >
                    {L.run}
                </Button>
            </Box>
        </Stack>
    )
}

export default SetupReview
