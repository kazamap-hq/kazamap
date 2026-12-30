import { KazamapLogo } from "@_components/logo"
import { Page } from "@_components/page"
import LanguageSelector from "@_components/languageSelector"
import { useDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { FirstAdminStorageUsable, UsesFirstAdmin } from "@_manager/first_admin"
import { useSetupLocale } from "@_src/locales/helper"
import {
    Box,
    Button,
    Card,
    CardContent,
    CircularProgress,
    Divider,
    List,
    ListItemButton,
    ListItemIcon,
    Link,
    ListItemText,
    Stack,
    Typography,
} from "@mui/material"
import * as Icon from "@_resources/icons"
import _ from "ansuko"
import { useCallback, useEffect, useState } from "react"
import type { AnyObject } from "kazamap-shared/types"
import type { MapConfig } from "kazamap-shared/types/map"
import { SetupMapOptions } from "./map"
import { type SetupGeneratedChoice, SetupGeneratedPayload } from "./generated_basemap_choice"
import { SetupGeneratedBasemapsCard } from "./generated_basemaps"
import { SetupGeocodePlacesCard, SetupHasGeocodePlaces } from "./geocode_places"
import { SetupFontsCard, SetupFontsPayload, SetupFontsUploading, type SetupFontFile } from "./fonts"
import { ApplyRegions, FoldRegionMap } from "./map_config"
import { DropUnusedFirstAdmin } from "./sections/auth/first_admin_roles"
import { SetupRegionOptions } from "./regions"
import SetupProgress from "./progress"
import SetupCreateUser from "./createUser"
import SetupCustomize from "./customize"
import SetupReview from "./review"
import { SETUP_SECTIONS } from "./sections"
import { ErrorReportChoice } from "./sections/error_report"
import { useSetupDraft } from "./sections/draft"
import { SECTION_IDS, type SectionId, type SetupDraft, type SetupEntry } from "./sections/types"

export type Step = "intro" | "setup" | "customize" | "review" | "progress" | "createUser"

/**
 * First setup screen.
 *
 * When the server is not set up yet, SetupGateway returns 503 and the front end shows this screen
 * (it is not decided from the provider or config list).
 *
 * Flow:
 *   1. intro: "Setup is about to start" plus a Start button (no API access)
 *   2. setup: the choice screen. "Start as recommended" on the recommended card goes to progress; "Choose by purpose" opens customize at that section
 *   3. customize -> review: fix the draft (SetupDraft) per section, check the difference from the defaults and the POST /setup/check result, then go to progress
 *   4. If progress fails, "Review settings" goes back to customize with the draft kept (opening the section that failed)
 *
 * This component owns the draft (also kept in sessionStorage; see sections/draft.ts). builtins are fetched after leaving intro.
 */
const SetupWizardView = () => {

    const [step, setStep] = useState<Step>("intro")
    // The confirmed POST body. Handed over to the progress step.
    const [payload, setPayload] = useState<AnyObject>()
    // Attempt counter for "Try again" (the progress screen is remade and sends the same payload again; SetupProgress onRetry)
    const [runCount, setRunCount] = useState(0)
    const { draft, init, setSection, resetSection, importValues, markGenerated, acknowledge, clear } = useSetupDraft()
    const [customizeSection, setCustomizeSection] = useState<SectionId>()
    // What the user chose for each blank basemap (generated_basemaps of POST /setup; what is selected from the start is decided by the card)
    const [generated, setGenerated] = useState<Record<string, SetupGeneratedChoice>>({})
    // Town blocks and lot numbers for the search box, built after applying (geocode_places of POST /setup; none selected by default)
    const [places, setPlaces] = useState(false)
    // Font zips to hand over (choosing one uploads it to temporary storage with POST /setup/fonts; sent as fonts of POST /setup)
    const [fonts, setFonts] = useState<SetupFontFile[]>([])
    const { GetFirst } = UseApiManager()

    useEffect(() => {
        if (step === "intro" || draft) { return }
        GetFirst("setup/builtins").then(init)
    }, [step, draft, GetFirst, init])

    const { first_admin: FA } = useSetupLocale()
    const dialog = useDialog()

    // For oidc and firebase, the first-admin marker is put in this browser's storage. It is not sent when storage is unusable (the server cannot see it).
    const start = useCallback(async (p: AnyObject) => {
        if (UsesFirstAdmin((p.auth as AnyObject | undefined)?.type) && !FirstAdminStorageUsable()) {
            await dialog.alert(FA.storage_unusable, { title: FA.storage_unusable_title, severity: "error" })
            return
        }
        // Countries or regions and the map (region_map) are written to app.yaml, so they go back into app (the API does not know region_map)
        // The first admin's role (auth.first_admin) is not sent after returning to simple mode
        const body = FoldRegionMap(DropUnusedFirstAdmin(p))
        const regions = ((body.app as AnyObject | undefined)?.regions ?? []) as string[]
        // Only the blank basemaps of the countries or regions as they are now, and only when downloads are allowed
        const basemaps = SetupGeneratedPayload(regions, generated, ((body.app as AnyObject | undefined)?.import as AnyObject | undefined)?.scenario_fetch !== false)
        // Not sent when it can no longer be built after changing the countries or regions
        const withPlaces = places && SetupHasGeocodePlaces(regions)
        const fontUploads = SetupFontsPayload(fonts)
        setPayload({ ...body, ...basemaps.length ? { generated_basemaps: basemaps } : {}, ...withPlaces ? { geocode_places: true } : {}, ...fontUploads.length ? { fonts: fontUploads } : {} })
        setStep("progress")
    }, [dialog, FA, generated, places, fonts])

    return (
        <Page>
            <Box
                sx={{
                    minHeight: "100vh",
                    bgcolor: "background.default",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    px: 2,
                    // Leave room so it does not overlap the language selector at top right (top: 12, height 40). The card height in customize.tsx subtracts this vertical padding
                    pt: 8,
                    pb: 4,
                    position: "relative",
                }}
            >
                {/* Language selector (top right) */}
                <Box sx={{ position: "absolute", top: 12, right: 12 }}>
                    <LanguageSelector />
                </Box>

                {step === "intro" && <IntroStep onStart={() => setStep("setup")} />}
                {step === "setup" && (
                    <SetupStep
                        draft={draft}
                        generated={generated}
                        onChangeGenerated={setGenerated}
                        places={places}
                        onChangePlaces={setPlaces}
                        fonts={fonts}
                        onChangeFonts={setFonts}
                        onChangeRegionMap={v => setSection("region_map", v)}
                        onChangeErrorReport={v => setSection("error_report", v)}
                        onStart={p => {
                            // "Start as recommended" runs with the default values (plus the countries or regions, map and error report chosen on the card). A draft left over from
                            // "View all settings" would make the completion screen list values that were never sent as "changed settings" and "values to note down",
                            // so the draft is reset to the defaults first.
                            for (const s of SECTION_IDS) { if (s !== "region_map" && s !== "error_report") { resetSection(s) } }
                            return start(p)
                        }}
                        onChoose={(s, entry) => {
                            // Values set at the entry (opens the existing DB fields, switches the mode). If already changed, apply returns it as is
                            if (s && entry?.apply && draft) {
                                const next = entry.apply(draft.values[s], draft.base[s])
                                setSection(s, next)
                                // Values generated at the entry go to the values to note down (the app user password in strict mode)
                                for (const path of entry.generated ?? []) {
                                    if (!_.isEqual(_.get(draft.values[s], path), _.get(next, path))) { markGenerated(s, path) }
                                }
                            }
                            setCustomizeSection(s)
                            setStep("customize")
                        }}
                    />
                )}
                {step === "customize" && draft && (
                    <SetupCustomize
                        draft={draft}
                        initialSection={customizeSection}
                        onChangeSection={setSection}
                        onResetSection={resetSection}
                        onImport={importValues}
                        onMarkGenerated={markGenerated}
                        onAcknowledge={acknowledge}
                        onBack={() => setStep("setup")}
                        onNext={() => setStep("review")}
                    />
                )}
                {step === "review" && draft && (
                    <SetupReview
                        draft={draft}
                        generated={generated}
                        onChangeGenerated={setGenerated}
                        places={places}
                        onChangePlaces={setPlaces}
                        fonts={fonts}
                        onChangeFonts={setFonts}
                        onBack={s => { setCustomizeSection(s); setStep("customize") }}
                        onRun={() => start(draft.values)}
                    />
                )}
                {step === "progress" && payload && (
                    <SetupProgress
                        key={runCount}
                        payload={payload}
                        onRetry={() => setRunCount(n => n + 1)}
                        onNext={setStep}
                        onDone={clear}
                        draft={draft}
                        onReview={s => { setCustomizeSection(s); setStep("customize") }}
                    />
                )}
                {step === "createUser" && <SetupCreateUser onNext={setStep} />}
            </Box>
        </Page>
    )
}

export default SetupWizardView


/**
 * Start screen. Only says that setup has not been done and shows the Start button.
 * It never calls the API.
 */
const IntroStep: React.FC<{ onStart: () => void }> = ({ onStart }) => {

    const { intro: L } = useSetupLocale()

    return (
        <Stack spacing={3} sx={{ width: "100%", maxWidth: 480, textAlign: "center" }}>
            <Box>
                <KazamapLogo height={48} />
                <Typography variant="h6" color="text.secondary" sx={{ mt: 0.5 }}>
                    {L.catch}
                </Typography>
            </Box>

            <Typography variant="body1" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>
                {L.description}
            </Typography>

            <Box sx={{ display: "flex", justifyContent: "center" }}>
                <Button
                    variant="contained"
                    size="large"
                    startIcon={<Icon.StartSetup />}
                    onClick={onStart}
                >
                    {L.start}
                </Button>
            </Box>
        </Stack>
    )
}

/**
 * Choice screen. "Start as recommended" on the recommended card puts only the country or region and map choices into the defaults (builtins)
 * and hands them to the progress step (running and showing progress is progress's job).
 * Values changed in customize are not used (as the card says, it starts with the bundled configuration; changed values are run from the review screen).
 */
const SetupStep: React.FC<{
    draft?: SetupDraft
    /** Countries or regions (regions and default_locale in app.yaml) and the map settings (basemaps and fonts; map in app.yaml). Put into region_map of the draft */
    onChangeRegionMap: (value: AnyObject) => void
    /** Error report (error_report in app.yaml). Must be chosen on the card */
    onChangeErrorReport: (value: AnyObject) => void
    onStart: (payload: AnyObject) => void
    /** A purpose was chosen (without a section, "View all settings": opens the first of the list) */
    onChoose: (section?: SectionId, entry?: SetupEntry) => void
    /** What the user chose for each blank basemap (the card above the Start button) */
    generated: Readonly<Record<string, SetupGeneratedChoice>>
    onChangeGenerated: (value: Record<string, SetupGeneratedChoice>) => void
    places: boolean
    onChangePlaces: (on: boolean) => void
    fonts: readonly SetupFontFile[]
    onChangeFonts: (update: (files: SetupFontFile[]) => SetupFontFile[]) => void
}> = ({ draft, onChangeRegionMap, onChangeErrorReport, onStart, onChoose, generated, onChangeGenerated, places, onChangePlaces, fonts, onChangeFonts }) => {

    const { welcome: L } = useSetupLocale()
    const dialog = useDialog()
    const regionMap = draft?.values.region_map
    const map = regionMap?.map as MapConfig | undefined
    const regions = (regionMap?.regions ?? []) as string[]
    const errorReportSend = draft?.values.error_report?.send
    const errorReportUnanswered = draft && SETUP_SECTIONS.find(d => d.id === "error_report")?.unanswered?.(draft.values.error_report)
    const entries = SETUP_SECTIONS
        .filter(d => d.modes.includes("setup"))
        .flatMap(def => (def.entries ?? []).map(entry => ({ def, entry })))

    const onSetup = useCallback(async () => {
        if (!draft) { return }
        // Ask for explicit confirmation before running the setup, which cannot be undone
        const ok = await dialog.confirm(L.confirm.message, {
            title: L.confirm.title,
            okLabel: L.confirm.ok,
            cancelLabel: L.confirm.cancel,
        })
        if (!ok) { return }
        // Countries or regions, map and error report are what was chosen on the card (error report has no default value)
        onStart({ ...draft.base, region_map: draft.values.region_map, error_report: draft.values.error_report })
    }, [draft, onStart, dialog, L])

    return (
        <Stack spacing={3} sx={{ width: "100%", maxWidth: 560 }}>

            {/* Header */}
            <Box sx={{ textAlign: "center", pb: 1 }}>
                <KazamapLogo height={48} />
                <Typography variant="h6" color="text.secondary" sx={{ mt: 0.5 }}>
                    {L.catch}
                </Typography>
            </Box>

            {/* Recommended card. Stands out with a surface (paper) and a badge inside it, not a border and a floating badge */}
            <Card>
                <CardContent sx={{ pt: 2.5 }}>
                    <Stack spacing={2}>
                        <Box
                            sx={{
                                alignSelf: "flex-start",
                                bgcolor: "primary.container",
                                color: "primary.onContainer",
                                px: 1.5,
                                py: 0.25,
                                borderRadius: 999,
                                fontSize: "0.72rem",
                                fontWeight: 700,
                                letterSpacing: "0.05em",
                            }}
                        >
                            {L.radios.recommend}
                        </Box>
                        <Typography variant="body1" sx={{ whiteSpace: "pre-line" }}>
                            {L.description}
                        </Typography>

                        {/* Summary of the bundled configuration */}
                        {!draft ? (
                            <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, py: 1 }}>
                                <CircularProgress size={18} />
                                <Typography variant="body2" color="text.secondary">{L.loading}</Typography>
                            </Box>
                        ) : (
                            <Box
                                sx={{
                                    bgcolor: "action.selected",
                                    borderRadius: 2,
                                    px: 2,
                                    py: 1.5,
                                    display: "flex",
                                    alignItems: "flex-start",
                                    gap: 1.5,
                                }}
                            >
                                <Icon.Database fontSize="small" color="primary" sx={{ mt: 0.25 }} />
                                <Typography variant="body2" sx={{ whiteSpace: "pre-line" }}>
                                    {L.builtin_summary}
                                </Typography>
                            </Box>
                        )}

                        {regionMap && (
                            <SetupRegionOptions
                                value={regions}
                                defaultLocale={regionMap.default_locale as string | undefined}
                                onChange={next => onChangeRegionMap(ApplyRegions(regionMap, next))}
                            />
                        )}
                        {regionMap && map && <SetupMapOptions value={map} regions={regions} onChange={next => onChangeRegionMap({ ...regionMap, map: next })} />}

                        {draft && (
                            <Box>
                                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.error_report.title}</Typography>
                                <Typography variant="caption" color="text.secondary" component="div" sx={{ mb: 0.5 }}>{L.error_report.description}</Typography>
                                <ErrorReportChoice dense value={errorReportSend} onChange={send => onChangeErrorReport({ ...draft.values.error_report, send })} />
                            </Box>
                        )}

                        {/* With "Start as recommended", app is base (only the card's items are values), so automatic fetch is read from the import of base */}
                        {draft && (
                            <SetupGeneratedBasemapsCard
                                regions={regions}
                                scenarioFetch={(draft.base.app?.import as AnyObject | undefined)?.scenario_fetch !== false}
                                value={generated}
                                onChange={onChangeGenerated}
                            />
                        )}
                        {draft && (
                            <SetupGeocodePlacesCard
                                regions={regions}
                                scenarioFetch={(draft.base.app?.import as AnyObject | undefined)?.scenario_fetch !== false}
                                value={places}
                                onChange={onChangePlaces}
                            />
                        )}
                        {draft && <SetupFontsCard value={fonts} onChange={onChangeFonts} />}

                        <Button
                            variant="contained"
                            size="large"
                            fullWidth
                            startIcon={<Icon.StartSetup />}
                            onClick={onSetup}
                            disabled={!draft || !!errorReportUnanswered || SetupFontsUploading(fonts)}
                        >
                            {L.buttons.start}
                        </Button>
                    </Stack>
                </CardContent>
            </Card>

            <Divider>
                <Typography variant="caption" color="text.disabled" sx={{ letterSpacing: "0.08em" }}>
                    OR
                </Typography>
            </Divider>

            {/* Choose by purpose. Rows are made from the entries of the section definitions */}
            <Card>
                <CardContent>
                    <Stack spacing={1}>
                        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                            <Icon.AppSettings color="secondary" />
                            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                                {L.entries_title}
                            </Typography>
                        </Box>
                        <Typography variant="body2" color="text.secondary">
                            {L.entries_description}
                        </Typography>
                        <List disablePadding>
                            {entries.map(({ def, entry }) => (
                                <ListItemButton key={entry.id} onClick={() => onChoose(def.id, entry)} disabled={!draft} sx={{ borderRadius: 2 }}>
                                    <ListItemIcon sx={{ minWidth: 40 }}><def.icon color="action" /></ListItemIcon>
                                    <ListItemText
                                        primary={L.entries[entry.id].title}
                                        secondary={L.entries[entry.id].description}
                                        slotProps={{ primary: { variant: "body2", sx: { fontWeight: 700 } } }}
                                    />
                                    <Icon.Forward color="action" />
                                </ListItemButton>
                            ))}
                            <ListItemButton onClick={() => onChoose()} disabled={!draft} sx={{ borderRadius: 2 }}>
                                <ListItemIcon sx={{ minWidth: 40 }}><Icon.Code color="action" /></ListItemIcon>
                                <ListItemText
                                    primary={L.entries.all.title}
                                    secondary={L.entries.all.description}
                                    slotProps={{ primary: { variant: "body2", sx: { fontWeight: 700 } } }}
                                />
                                <Icon.Forward color="action" />
                            </ListItemButton>
                        </List>
                        <Typography variant="caption" color="text.secondary">
                            {L.compose_hint.before}
                            <Link href={L.compose_hint.url} target="_blank" rel="noopener">{L.compose_hint.link}</Link>
                            {L.compose_hint.after}
                        </Typography>
                    </Stack>
                </CardContent>
            </Card>

        </Stack>
    )
}
