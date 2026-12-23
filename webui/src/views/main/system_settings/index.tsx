import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, LinearProgress, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { type ShouldBlockFn, useBlocker, useSearch } from "@tanstack/react-router"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import { IsSecretMark } from "kazamap-shared/setup/secrets"
import { CONFIG_RESTART_KEYS, type GetCurrentSetupResult } from "kazamap-shared/types/setup"
import { type ReactNode, useCallback, useState } from "react"
import SetupCustomize from "@_views/setup_wizard/customize"
import { IsSectionChanged } from "@_views/setup_wizard/sections/draft"
import { SECTION_IDS, type SectionId, type SetupAckCode, type SetupDraft } from "@_views/setup_wizard/sections/types"
import { ConfigSecretsPanel } from "./config_secrets"
import { DbReadOnlyView } from "./db_view"
import { ErrorReportsPanel } from "./error_reports"
import { GeneratedBasemapsPanel } from "./generated_basemaps"
import { FontsPanel } from "./fonts"
import { HiddenBasemapsOf, SplitRegionMap, WithHiddenBasemap } from "@_views/setup_wizard/map_config"
import { GeocodePlacesPanel } from "./geocode_places"
import { LocalAdminPanel } from "./local_admin"
import { PluginsPanel } from "./plugins"
import { MailTestButton } from "./mail_test"
import { ApplyOf, ChangedSettingsSections, ConfigKeyOf } from "./payload"
import { SettingsReview, type SettingsSaveResult } from "./review"
import { ListSeparator } from "@_locales/punct"

// System settings (admin only, route /admin/settings). Not the same as views/main/settings.tsx (personal display settings).
// Reuses the setup section definitions, forms and the YAML tab (setup_wizard/customize.tsx with mode: "settings").
// Values come from GET /setup/current (secrets masked). The draft's base is the stored values, and only changed sections are saved with
// PUT /setup (review.tsx).
// SECURITY (secrets): the draft lives only in this screen's memory, so typed secrets never go to sessionStorage. When changing: keep it there.
// Things not in the config files (config secrets, server admin account) go under "Information" below the section list (always showing
// them at the top would not help).
// A system status view is planned here as well (not built yet).

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
    },
    body: {
        flex: 1,
        minHeight: 0,
    },
    notice: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
    },
} satisfies StyleSet

/** Draft built from the loaded settings. at is when they were read (react-query dataUpdatedAt; rebuilt on reload) */
type Loaded = { draft: SetupDraft, revision: string, at: number }

/** Builds the draft from GET /setup/current. Sections in keep retain the previous draft values (changes that could not be saved) */
const toDraft = (r: GetCurrentSetupResult, keep?: { draft: SetupDraft, sections: SectionId[] }): SetupDraft => {
    // Country or region and map show part of app.yaml as separate sections (REGION_MAP_KEYS in map_config.ts)
    const base = { ...r.values, tile_server: {}, ...SplitRegionMap((r.values.app ?? {}) as AnyObject) } as SetupDraft["base"]
    const values = _.cloneDeep(base)
    const acknowledged: SetupDraft["acknowledged"] = {}
    for (const s of keep?.sections ?? []) {
        values[s] = keep!.draft.values[s]
        if (keep!.draft.acknowledged[s]) { acknowledged[s] = keep!.draft.acknowledged[s] }
    }
    return { base, values, missingSecrets: {}, generated: {}, acknowledged, hints: r.hints, builtinRedis: r.builtin_redis }
}

/** Whether the values contain a secret placeholder (the YAML tab then explains "$secret") */
const hasMark = (v: unknown): boolean => IsSecretMark(v) || (_.isObject(v) && Object.values(v as AnyObject).some(hasMark))

export const SystemSettingsView = ({ onClose }: { onClose: () => void }) => {
    const { settings: L } = useSetupLocale()
    const { GetFirst } = UseApiManager()
    // Item to open (?section=, when coming from the header jobs box)
    const { section } = useSearch({ strict: false }) as { section?: SectionId }
    // Reload only after saving and on "Reload" (reloading on window focus would rebuild the draft being edited)
    const current = useQuery({
        queryKey: ["setup_current"],
        queryFn: () => GetFirst<GetCurrentSetupResult>("setup/current").then(r => r ?? null),
        staleTime: Infinity,
        gcTime: 0,
        refetchOnWindowFocus: false,
        retry: false,
    })
    const [loaded, setLoaded] = useState<Loaded>()
    // Sections whose changes are kept on reload (the ones that could not be saved)
    const [keepSections, setKeepSections] = useState<SectionId[]>([])
    const [step, setStep] = useState<"edit" | "review">("edit")
    // Section to open when coming back from the review (from is the ?section= of that time; a later jump by ?section= wins)
    const [returnTo, setReturnTo] = useState<{ section: SectionId, from?: SectionId }>()
    if (current.data && current.dataUpdatedAt !== loaded?.at) {
        setLoaded({
            draft: toDraft(current.data, loaded && keepSections.length ? { draft: loaded.draft, sections: keepSections } : undefined),
            revision: current.data.revision,
            at: current.dataUpdatedAt,
        })
    }

    const { refetch } = current
    const reload = useCallback((keep: SectionId[] = []) => {
        setKeepSections(keep)
        void refetch()
    }, [refetch])

    const draft = loaded?.draft
    const dirty = !!draft && SECTION_IDS.some(s => IsSectionChanged(draft, s))

    // Confirm when leaving with unsaved changes (close, another URL, back). Closing the tab and reloading use beforeunload
    const shouldBlock = useCallback<ShouldBlockFn>(async () => !await getDialog().confirm(L.leave_confirm), [L.leave_confirm])
    useBlocker({ shouldBlockFn: shouldBlock, disabled: !dirty })

    const updateDraft = useCallback((f: (d: SetupDraft) => SetupDraft) => {
        setLoaded(l => l && { ...l, draft: f(l.draft) })
    }, [])
    const onChangeSection = useCallback((s: SectionId, value: AnyObject) => updateDraft(d => ({ ...d, values: { ...d.values, [s]: value } })), [updateDraft])
    // Discard changes (back to the stored values)
    const onResetSection = useCallback((s: SectionId) => updateDraft(d => ({
        ...d,
        values: { ...d.values, [s]: _.cloneDeep(d.base[s]) },
        acknowledged: _.omit(d.acknowledged, [s]),
    })), [updateDraft])
    const onAcknowledge = useCallback((s: SectionId, code: SetupAckCode, on: boolean) => updateDraft(d => {
        const rest = (d.acknowledged[s] ?? []).filter(c => c !== code)
        return { ...d, acknowledged: { ...d.acknowledged, [s]: on ? [...rest, code] : rest } }
    }), [updateDraft])

    /** Back from the review, to the section that failed or else the one that was open. After a save, reloads (written sections get the stored contents; unwritten ones keep their changes) */
    const onReviewBack = useCallback((result?: SettingsSaveResult, failed?: SectionId) => {
        setStep("edit")
        if (failed) { setReturnTo({ section: failed, from: section }) }
        if (!result || !draft) { return }
        if (result.written.length || result.configChanged) {
            reload(result.configChanged ? [] : ChangedSettingsSections(draft).filter(s => !result.written.includes(s)))
        }
    }, [draft, reload, section])

    const onReload = useCallback(() => {
        setStep("edit")
        reload()
    }, [reload])

    // When saved values take effect (at once) and the $secret placeholder are explained in the heading "?" help (that YAML comments are
    // dropped is shown under the YAML view). Things that need a restart (Redis, some app keys) stay on screen as warnings.
    const sectionHelp = (s: SectionId): string[] => {
        if (!draft) { return [] }
        const apply = ApplyOf(s)
        if (!apply || apply === "flow") { return [] }
        return [
            ...(apply === "immediate" ? [L.apply.immediate] : []),
            ...(hasMark(draft.base[s]) ? [L.secret_marks] : []),
        ]
    }

    const sectionNotice = (s: SectionId): ReactNode => {
        if (!draft) { return null }
        const apply = ApplyOf(s)
        // db is shown in the read-only view
        if (!apply || apply === "flow") { return null }
        const restartKeys = CONFIG_RESTART_KEYS[ConfigKeyOf(s)!] ?? []
        const restartNotes = [
            ...(apply === "restart" ? [L.apply.restart] : []),
            ...(s === "app" && restartKeys.length > 0 ? [L.restart_keys.replace("{keys}", restartKeys.join(ListSeparator()))] : []),
        ]
        return (
            <>
                {restartNotes.length > 0 && (
                    <Alert severity="warning">
                        <Box style={styles.notice}>
                            {restartNotes.map(t => <Typography key={t} variant="body2">{t}</Typography>)}
                        </Box>
                    </Alert>
                )}
                {s === "mail" && !_.isEmpty(draft.base.mail) && <MailTestButton disabled={IsSectionChanged(draft, "mail")} />}
                {/* Blank basemaps built from region masters. Nothing without build definitions */}
                {s === "region_map" && (
                    <GeneratedBasemapsPanel
                        hidden={HiddenBasemapsOf(draft.values.region_map)}
                        onHiddenChange={(id, on) => onChangeSection("region_map", WithHiddenBasemap(draft.values.region_map ?? {}, id, on))}
                    />
                )}
                {/* Search box town blocks and block numbers. Nothing without a region pack that can build them */}
                {s === "region_map" && <GeocodePlacesPanel />}
                {/* Font list, add from zip and delete. Takes effect at once */}
                {s === "region_map" && <FontsPanel />}
            </>
        )
    }

    const readOnlyView = (s: SectionId) => draft && ["db"].includes(s) ? <DbReadOnlyView value={draft.base.db} /> : undefined

    return (
        <Box style={styles.root}>
            {current.isFetching && <LinearProgress />}
            {current.isError && (
                <Alert severity="error" sx={{ m: 2 }} action={<Button color="inherit" size="small" onClick={() => reload()}>{L.reload}</Button>}>
                    {L.load_failed.replace("{message}", String((current.error as Error)?.message ?? current.error))}
                </Alert>
            )}
            {loaded && draft && (
                <Box style={styles.body}>
                    {step === "edit" ? (
                        <SetupCustomize
                            // Reopen when ?section= changes (jumping from the jobs box while on this screen)
                            key={section ?? ""}
                            initialSection={returnTo && returnTo.from === section ? returnTo.section : section}
                            mode="settings"
                            draft={draft}
                            sectionNotice={sectionNotice}
                            sectionHelp={sectionHelp}
                            // Config secrets box. Turning it on changes encrypt_secrets in db, so reload keeping changed sections (the ai plaintext warning goes away).
                            // The server admin account box is below it.
                            extraPages={[{
                                id: "info",
                                title: L.info.title,
                                summary: L.info.summary,
                                help: { id: "settings.info", text: L.info.help },
                                icon: Icon.Info,
                                view: (
                                    <>
                                        <ConfigSecretsPanel onEnabled={() => reload(ChangedSettingsSections(draft))} />
                                        <LocalAdminPanel />
                                        <PluginsPanel />
                                    </>
                                ),
                            }, {
                                // List of locally recorded errors
                                id: "error_reports",
                                title: L.error_reports.title,
                                summary: L.error_reports.summary,
                                help: { id: "settings.error_records", text: L.error_reports.description },
                                icon: Icon.ErrorLog,
                                view: <ErrorReportsPanel />,
                            }]}
                            readOnlyView={readOnlyView}
                            nextDisabled={ChangedSettingsSections(draft).length === 0}
                            onChangeSection={onChangeSection}
                            onResetSection={onResetSection}
                            // Bulk YAML and password generation are not offered in settings
                            onImport={() => {}}
                            onMarkGenerated={() => {}}
                            onAcknowledge={onAcknowledge}
                            onBack={onClose}
                            onNext={s => { setReturnTo({ section: s, from: section }); setStep("review") }}
                        />
                    ) : (
                        <SettingsReview draft={draft} revision={loaded.revision} onBack={onReviewBack} onReload={onReload} />
                    )}
                </Box>
            )}
        </Box>
    )
}
