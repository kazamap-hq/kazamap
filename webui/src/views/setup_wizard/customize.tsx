import { CodeEditor, type CodeEditorRangeMarker } from "@_components/code_editor"
import { HelpTip } from "@_components/help_tip"
import { useDialog } from "@_components/useDialog"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    ButtonBase,
    Card,
    Checkbox,
    Divider,
    FormControlLabel,
    IconButton,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
    useMediaQuery,
    type Theme,
} from "@mui/material"
import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import type { HelpId } from "kazamap-shared/helpers/help_refs"
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useDropzone } from "react-dropzone"
import { FoldRegionMap } from "./map_config"
import { SETUP_SECTIONS } from "./sections"
import { IsSectionChanged, MissingAcksOf, MissingSecretsOf } from "./sections/draft"
import { SecretPathsIn } from "./sections/secrets"
import { SECTION_IDS, type SectionId, type SetupAckCode, type SetupDraft, type SetupSectionDef } from "./sections/types"
import { DumpYaml, ParseYaml, type YamlError } from "./sections/yaml"
import { ListSeparator } from "@_locales/punct"

// Customize screen. Left: a navigation drawer of sections (summary and state markers). Right: the section as Form | YAML.
// The draft is the source of truth: the YAML is a dump of values; after an edit it waits 300ms, loads, and puts the result into values if it parses.
// The YAML being typed (texts) is held by this screen. While it has errors, values keep the last valid ones.
// On narrow screens (below md) the drawer items are laid out in a row at the top.
// Also used by the system settings (mode: "settings", views/main/system_settings): base is the saved current value (GET /setup/current),
// and "Reset to defaults" becomes "Discard changes". Only sections whose modes include "settings" are shown, and the all-in-one YAML is not offered.

/** Unit of the YAML editor. "all" is the all-in-one YAML */
type EditorKey = SectionId | "all"

const PARSE_DELAY_MS = 300

/** File name of the all-in-one YAML export */
const EXPORT_FILE_NAME = "kazamap-setup.yaml"

const styles = {
    // The height follows the screen (stretching to the contents would scroll the whole page for long sections and the title would scroll away).
    // Only the section body (panelBody) and the tab strip scroll. The header, section title and footer stay put.
    // 100svh minus the vertical padding of the outer frame (index.tsx: pt 8 + pb 4 = 64px + 32px)
    card: {
        width: "100%",
        maxWidth: 1100,
        height: "calc(100svh - 96px)",
        minHeight: 480,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
    },
    // Settings screen: fills the box it is placed in (a full-screen view of MainView)
    cardFill: {
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
    },
    header: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0.75rem 1rem",
        flexShrink: 0,
    },
    body: {
        display: "flex",
        flex: 1,
        minHeight: 0,
    },
    // M3 navigation drawer (280dp wide). The surface is one step lower (surface.low), with no divider lines
    drawer: {
        width: 280,
        flexShrink: 0,
        overflowY: "auto",
        display: "flex",
        flexDirection: "column",
        gap: 2,
        padding: "0.75rem",
    },
    // Narrow screens: items in a row (scrolls sideways). The width of one item is enough to read the summary
    drawerNarrow: {
        flexShrink: 0,
        overflowX: "auto",
        display: "flex",
        gap: 4,
        padding: "0.5rem 0.75rem",
    },
    drawerItem: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        width: "100%",
        minHeight: 56,
        padding: "0.5rem 1rem",
        borderRadius: 999,
        textAlign: "left",
        justifyContent: "flex-start",
    },
    drawerItemNarrow: {
        width: 200,
        flexShrink: 0,
    },
    drawerItemText: {
        minWidth: 0,
        flex: 1,
    },
    panel: {
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
    },
    panelHeader: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        padding: "1rem 1rem 0.75rem",
        flexShrink: 0,
    },
    /** Section body. Only this part scrolls */
    panelBody: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        display: "flex",
        flexDirection: "column",
        gap: "0.75rem",
        padding: "0 1rem 1rem",
    },
    editor: {
        position: "relative",
        flex: 1,
        minHeight: 360,
        border: "1px solid",
        borderRadius: 4,
        overflow: "hidden",
    },
    // height: 100% does not work inside a flex box, so fill the box instead
    editorInner: {
        position: "absolute",
        inset: 0,
    },
    allYamlTools: {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "0.75rem",
    },
    footer: {
        display: "flex",
        flexWrap: "wrap",
        justifyContent: "flex-end",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0.75rem 1rem",
        flexShrink: 0,
    },
} satisfies StyleSet

/** Extra item below the section list. Selecting it shows a view on the right (no Form | YAML, no discard) */
export interface ExtraPage {
    id: string
    title: string
    summary?: string
    icon: SetupSectionDef["icon"]
    view: ReactNode
    /** The "?" next to the title (not shown when absent) */
    help?: { id: HelpId, text?: string }
}

interface Props {
    draft: SetupDraft
    /** setup is the first setup (default); settings is the system settings screen */
    mode?: "setup" | "settings"
    /** Shown at the top of the section body (when the settings take effect, a note about YAML comments, etc. on the settings screen) */
    sectionNotice?: (s: SectionId) => ReactNode
    /** Paragraphs added after the text of the "?" (on the settings screen: when saving takes effect, a note about YAML comments, etc.) */
    sectionHelp?: (s: SectionId) => string[]
    /** Items below the section list that are not about the config file (the settings screen's "Info": settings secrets, server admin account) */
    extraPages?: ExtraPage[]
    /** Shown instead of the Form and YAML (the settings screen's db is read-only). When undefined the usual Form | YAML is shown */
    readOnlyView?: (s: SectionId) => ReactNode | undefined
    /** Cannot proceed (nothing changed on the settings screen) */
    nextDisabled?: boolean
    /** Sections that start open (chosen from the purpose) */
    initialSection?: SectionId
    onChangeSection: (s: SectionId, value: AnyObject) => void
    onResetSection: (s: SectionId) => void
    /** Loading the all-in-one YAML (sections not written fall back to their defaults) */
    onImport: (values: Partial<Record<SectionId, AnyObject>>) => void
    onMarkGenerated: (s: SectionId, path: string) => void
    onAcknowledge: (s: SectionId, code: SetupAckCode, on: boolean) => void
    onBack: () => void
    /** Gets the section that is open, so the caller can come back to it */
    onNext: (current: SectionId) => void
}

const SetupCustomize = ({ draft, mode = "setup", sectionNotice, sectionHelp, extraPages, readOnlyView, nextDisabled, initialSection, onChangeSection, onResetSection, onImport, onMarkGenerated, onAcknowledge, onBack, onNext }: Props) => {

    const LSetup = useSetupLocale()
    const { customize: LC, sections: SL, settings: LS } = LSetup
    const settings = mode === "settings"
    // The settings screen changes heading and button wording (base is the saved value, not the defaults)
    const L = useMemo(() => settings ? { ...LC, ...LS.customize, status: { ...LC.status, ...LS.customize.status } } : LC, [settings, LC, LS])
    const dialog = useDialog()
    const tabs = useMemo(() => SETUP_SECTIONS.filter(d => d.modes.includes(mode)), [mode])

    const [current, setCurrent] = useState<SectionId>(initialSection ?? tabs[0].id)
    // Counts "Discard changes" on the settings screen. The form is remade then, so that the method it holds follows the restored values
    const [resets, setResets] = useState(0)
    // The id of the selected extraPages item while one is selected (selecting a section clears it)
    const [extraId, setExtraId] = useState<string>()
    const extra = extraPages?.find(p => p.id === extraId)
    const [allYaml, setAllYaml] = useState(false)
    const [modes, setModes] = useState<Partial<Record<SectionId, "form" | "yaml">>>({})
    // The YAML being typed. Keys that are absent show a dump of values
    const [texts, setTexts] = useState<Partial<Record<EditorKey, string>>>({})
    const [errors, setErrors] = useState<Partial<Record<EditorKey, YamlError>>>({})
    const [unknownKeys, setUnknownKeys] = useState<string[]>([])
    const [exportSecrets, setExportSecrets] = useState(false)
    const [importResult, setImportResult] = useState<{ ok: boolean, name: string }>()
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("md"))
    const drawerRef = useRef<HTMLElement>(null)

    // What the form wants remembered (SectionFormProps.memory). Kept while this screen is open
    const formMemoryRef = useRef<Partial<Record<SectionId, AnyObject>>>({})
    const memoryOf = (s: SectionId) => (formMemoryRef.current[s] ??= {})

    // Pending loads (per key). Also kept in a ref so the timer can see the latest draft
    const pendingRef = useRef<Partial<Record<EditorKey, { timer: ReturnType<typeof setTimeout>, text: string }>>>({})
    const draftRef = useRef(draft)
    useEffect(() => { draftRef.current = draft }, [draft])
    useEffect(() => () => Object.values(pendingRef.current).forEach(p => clearTimeout(p!.timer)), [])

    // Scroll the selected item into view (when it moved far away on a narrow row, or via "Open ..." in a form)
    useEffect(() => {
        drawerRef.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" })
    }, [current, extraId, narrow, allYaml])

    const def = SETUP_SECTIONS.find(d => d.id === current)!
    const editorMode = modes[current] ?? (def.Form ? "form" : "yaml")
    const sectionErrors = SECTION_IDS.filter(s => errors[s])
    const hasError = sectionErrors.length > 0 || !!errors.all
    // Sections whose "I understand and use it anyway" check is not ticked (e.g. auth none). Cannot proceed to review.
    // On the settings screen only changed sections count (a saved auth none must not be re-confirmed every time another section is edited)
    const ackMissing = SECTION_IDS.filter(s => (!settings || IsSectionChanged(draft, s)) && MissingAcksOf(draft, s).length > 0)
    // Sections not chosen yet (those with no default value, e.g. error_report). Cannot proceed to review in the first setup
    const unanswered = settings ? [] : tabs.filter(d => d.unanswered?.(draft.values[d.id])).map(d => d.id)

    const allValue = useCallback((d: SetupDraft) => _.fromPairs(SECTION_IDS.map(s => [s, d.values[s]])) as AnyObject, [])

    /** Values changed elsewhere, so the YAML showing that section is rebuilt */
    const dropTexts = useCallback((keys: EditorKey[]) => {
        setTexts(t => _.omit(t, keys))
        setErrors(e => _.omit(e, keys))
    }, [])

    /** Loads and puts into values. Returns true if there are errors */
    const applyText = useCallback((key: EditorKey, text: string): boolean => {
        delete pendingRef.current[key]
        const parsed = ParseYaml(text)
        if (parsed.error) {
            setErrors(e => ({ ...e, [key]: parsed.error }))
            return true
        }
        const d = draftRef.current
        if (key === "all") {
            // Top level keys are sections. Missing sections are empty; unused keys are dropped with a warning
            const bad = SECTION_IDS.find(s => !_.isNil(parsed.value[s]) && !_.isPlainObject(parsed.value[s]))
            if (bad) {
                setErrors(e => ({ ...e, all: { reason: "not_object", position: Math.max(0, text.indexOf(`${bad}:`)) } }))
                return true
            }
            setUnknownKeys(Object.keys(parsed.value).filter(k => !(SECTION_IDS as readonly string[]).includes(k)))
            const changed = SECTION_IDS.filter(s => !_.isEqual(parsed.value[s] ?? {}, d.values[s]))
            changed.forEach(s => onChangeSection(s, (parsed.value[s] as AnyObject) ?? {}))
            setErrors(e => _.omit(e, ["all"]))
            dropTexts(changed)
        } else {
            if (!_.isEqual(parsed.value, d.values[key])) { onChangeSection(key, parsed.value) }
            setErrors(e => _.omit(e, [key]))
            dropTexts(["all"])
        }
        return false
    }, [onChangeSection, dropTexts])

    const onTextChange = useCallback((key: EditorKey, text: string) => {
        setTexts(t => ({ ...t, [key]: text }))
        const pending = pendingRef.current[key]
        if (pending) { clearTimeout(pending.timer) }
        pendingRef.current[key] = { text, timer: setTimeout(() => applyText(key, text), PARSE_DELAY_MS) }
    }, [applyText])

    /** Runs the pending loads now. Returns true if errors remain */
    const flush = useCallback((): boolean => {
        let failed = false
        for (const [key, p] of Object.entries(pendingRef.current)) {
            clearTimeout(p!.timer)
            failed = applyText(key as EditorKey, p!.text) || failed
        }
        return failed
    }, [applyText])

    const onFormChange = useCallback((patch: AnyObject) => {
        // Keys the form does not know are not removed either
        onChangeSection(current, { ...draftRef.current.values[current], ...patch })
        dropTexts([current, "all"])
    }, [current, onChangeSection, dropTexts])

    const onFormChangeOther = useCallback((s: SectionId, patch: AnyObject) => {
        onChangeSection(s, { ...draftRef.current.values[s], ...patch })
        dropTexts([s, "all"])
    }, [onChangeSection, dropTexts])

    const onFormReplace = useCallback((value: AnyObject) => {
        onChangeSection(current, value)
        dropTexts([current, "all"])
    }, [current, onChangeSection, dropTexts])

    const onReset = useCallback(async () => {
        const ok = await dialog.confirm(L.reset_confirm.message.replace("{section}", SL[current].title), {
            title: L.reset_confirm.title,
            okLabel: L.reset_confirm.ok,
            cancelLabel: L.reset_confirm.cancel,
        })
        if (!ok) { return }
        const pending = pendingRef.current[current]
        if (pending) { clearTimeout(pending.timer); delete pendingRef.current[current] }
        onResetSection(current)
        dropTexts([current, "all"])
        if (mode === "settings") { setResets(n => n + 1) }
    }, [current, onResetSection, dropTexts, dialog, L, SL, mode])

    /** Loading the all-in-one YAML. Values are unchanged if it cannot be read. Top level keys are handled as in the all-in-one YAML editor */
    const importFile = useCallback(async (file: File) => {
        const parsed = ParseYaml(await file.text().catch(() => ""))
        const sections = parsed.value && SECTION_IDS.every(s => _.isNil(parsed.value[s]) || _.isPlainObject(parsed.value[s]))
            ? parsed.value
            : undefined
        if (!sections || _.isEmpty(_.pick(sections, SECTION_IDS))) {
            setImportResult({ ok: false, name: file.name })
            setUnknownKeys([])
            return
        }
        if (SECTION_IDS.some(s => IsSectionChanged(draftRef.current, s))) {
            const ok = await dialog.confirm(L.import_confirm.message.replace("{name}", file.name), {
                title: L.import_confirm.title,
                okLabel: L.import_confirm.ok,
                cancelLabel: L.import_confirm.cancel,
            })
            if (!ok) { return }
        }
        Object.values(pendingRef.current).forEach(p => clearTimeout(p!.timer))
        pendingRef.current = {}
        onImport(_.pick(sections, SECTION_IDS) as Partial<Record<SectionId, AnyObject>>)
        dropTexts([...SECTION_IDS, "all"])
        setUnknownKeys(Object.keys(sections).filter(k => !(SECTION_IDS as readonly string[]).includes(k)))
        setImportResult({ ok: true, name: file.name })
    }, [onImport, dropTexts, dialog, L])

    const dropzone = useDropzone({
        multiple: false,
        noClick: true,
        noKeyboard: true,
        onDrop: files => { if (files[0]) { void importFile(files[0]) } },
    })

    /** Export. By default the secrets paths of each section are removed */
    const exportYaml = useCallback(() => {
        if (flush()) { return }
        const d = draftRef.current
        const values = _.fromPairs(SECTION_IDS.map(s => [
            s,
            exportSecrets ? d.values[s] : _.omit(d.values[s], SecretPathsIn(SETUP_SECTIONS.find(def => def.id === s)?.secrets ?? [], d.values[s])),
        ]))
        // Region and map go back into app for the export (the same shape as the body sent to the API; they are separate when loaded even if they are in app)
        const url = URL.createObjectURL(new Blob([DumpYaml(FoldRegionMap(values))], { type: "application/yaml" }))
        const a = document.createElement("a")
        a.href = url
        a.download = EXPORT_FILE_NAME
        a.click()
        URL.revokeObjectURL(url)
    }, [flush, exportSecrets])

    const onClickNext = useCallback(() => {
        if (flush() || hasError || ackMissing.length || unanswered.length || nextDisabled) { return }
        onNext(current)
    }, [flush, hasError, ackMissing.length, unanswered.length, nextDisabled, onNext, current])

    const onClickBack = useCallback(() => {
        flush()
        onBack()
    }, [flush, onBack])

    // Above a stored secret marker ($secret), shows what the marker means and an example of how to overwrite it (not added to exported files)
    const secretNote = (k: string) => LC.secret_note.map(t => t.replaceAll("{key}", k))
    const textOf = (key: EditorKey) => texts[key] ?? DumpYaml(key === "all" ? allValue(draft) : draft.values[key], secretNote)

    const statusIcon = (s: SectionId) => {
        if (errors[s] || MissingSecretsOf(draft, s).length || ackMissing.includes(s) || unanswered.includes(s)) {
            const title = errors[s] ? L.status.error : MissingSecretsOf(draft, s).length ? L.status.missing_secret : ackMissing.includes(s) ? L.ack_title : L.status.unanswered
            return <Tooltip title={title}><Icon.Warning fontSize="small" color="error" /></Tooltip>
        }
        // Nothing is shown when it equals the default (on the settings screen, the saved value): only what is unusual is shown
        return IsSectionChanged(draft, s)
            ? <Tooltip title={L.status.changed}><Icon.ColumnDot sx={{ fontSize: 10 }} color="primary" /></Tooltip>
            : null
    }

    const errorMessage = (e: YamlError) => L.yaml_error
        .replace("{line}", String((e.line ?? 0) + 1))
        .replace("{reason}", e.reason === "not_object" ? L.not_object : e.reason)

    const yamlPane = (key: EditorKey) => {
        const error = errors[key]
        return (
            <>
                {/* Rebuilt per section (undo history is not mixed) */}
                <Box key={key} style={styles.editor} sx={{ borderColor: error ? "error.main" : "divider" }}>
                    <Box style={styles.editorInner}>
                        <CodeEditor
                            language="yaml"
                            value={textOf(key)}
                            onChange={v => onTextChange(key, v)}
                            markers={error ? [{ start: error.position, end: error.position + 1, message: errorMessage(error) } satisfies CodeEditorRangeMarker] : undefined}
                        />
                    </Box>
                </Box>
                {error
                    ? <Typography variant="caption" color="error">{errorMessage(error)}</Typography>
                    : <Typography variant="caption" color="text.secondary">{L.yaml_hint}</Typography>}
            </>
        )
    }

    const missing = MissingSecretsOf(draft, current)
    const Form = def.Form
    const readOnly = readOnlyView?.(current)
    const formShown = !readOnly && !!Form && editorMode !== "yaml"

    /** The "I understand and use it anyway" check (the same one in the top warning and in the form's warning) */
    const ackControl = (code: SetupAckCode) => (
        <FormControlLabel
            control={<Checkbox size="small" checked={(draft.acknowledged[current] ?? []).includes(code)} onChange={(_e, on) => onAcknowledge(current, code, on)} />}
            label={L.acknowledgements[code]}
        />
    )

    /** One item of the left list (an item of the M3 navigation drawer) */
    const drawerItem = ({ key, active, onClick, icon: ItemIcon, title, summary, status }: {
        key: string, active: boolean, onClick: () => void, icon: SetupSectionDef["icon"], title: string, summary?: string, status?: ReactNode,
    }) => (
        <ButtonBase
            key={key}
            aria-current={active ? "page" : undefined}
            onClick={onClick}
            style={narrow ? { ...styles.drawerItem, ...styles.drawerItemNarrow } : styles.drawerItem}
            sx={{
                bgcolor: active ? "secondary.container" : "transparent",
                color: active ? "secondary.onContainer" : "text.secondary",
                transition: "background-color .2s cubic-bezier(0.2, 0, 0, 1)",
                "&:hover": { bgcolor: active ? "secondary.container" : "action.hover" },
                "&.Mui-focusVisible": { outline: 2, outlineColor: "primary.main", outlineStyle: "solid" },
            }}
        >
            <ItemIcon fontSize="small" />
            <Box style={styles.drawerItemText}>
                <Typography variant="body2" color={active ? "inherit" : "text.primary"} sx={{ fontWeight: 700 }}>{title}</Typography>
                {summary && <Typography variant="caption" color="inherit" noWrap component="div" sx={{ opacity: 0.8 }}>{summary}</Typography>}
            </Box>
            {status}
        </ButtonBase>
    )

    return (
        <Card variant="outlined" style={settings ? styles.cardFill : styles.card} sx={settings ? { border: 0, borderRadius: 0 } : undefined}>

            <Box style={styles.header} sx={{ borderBottom: 1, borderColor: "divider" }}>
                {/* On narrow screens Back is icon-only (the footer has Back too) and the title is one line */}
                {narrow
                    ? <Tooltip title={L.back}><IconButton onClick={onClickBack}><Icon.Back /></IconButton></Tooltip>
                    : <Button startIcon={<Icon.Back />} onClick={onClickBack}>{L.back}</Button>}
                <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant={narrow ? "subtitle1" : "h6"} noWrap={narrow} sx={{ fontWeight: 700 }}>{allYaml ? L.all_yaml_title : L.title}</Typography>
                    {/* Narrow screens show no description (to leave height for the section body) */}
                    {!narrow && <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: "pre-line" }}>{allYaml ? L.all_yaml_description : L.description}</Typography>}
                </Box>
                {settings ? null : allYaml ? (
                    <Button variant="outlined" size={narrow ? "small" : "medium"} onClick={() => { if (!flush()) { setAllYaml(false); setUnknownKeys([]); setImportResult(undefined) } }} disabled={!!errors.all}>
                        {L.close_all_yaml}
                    </Button>
                ) : (
                    <Button variant="outlined" size={narrow ? "small" : "medium"} startIcon={<Icon.Code />} onClick={() => { if (!flush()) { setAllYaml(true) } }} disabled={sectionErrors.length > 0}>
                        {L.all_yaml}
                    </Button>
                )}
            </Box>

            {allYaml ? (
                // Dropping a file loads it (dropping on the editor also works)
                <Box
                    {...dropzone.getRootProps()}
                    style={{ ...styles.panelBody, paddingTop: "1rem" }}
                    sx={{ outline: dropzone.isDragActive ? 2 : 0, outlineStyle: "dashed", outlineColor: "primary.main", outlineOffset: -4 }}
                >
                    <input {...dropzone.getInputProps()} />
                    <Box style={styles.allYamlTools}>
                        <Button size="small" variant="outlined" startIcon={<Icon.Import />} onClick={dropzone.open}>{L.import_yaml}</Button>
                        <Button size="small" variant="outlined" startIcon={<Icon.Export />} onClick={exportYaml} disabled={!!errors.all}>{L.export_yaml}</Button>
                        <FormControlLabel
                            control={<Checkbox size="small" checked={exportSecrets} onChange={(_e, on) => setExportSecrets(on)} />}
                            label={<Typography variant="body2">{L.export_secrets}</Typography>}
                        />
                    </Box>
                    {exportSecrets
                        ? <Alert severity="warning">{L.export_secrets_warning}</Alert>
                        : <Typography variant="caption" color="text.secondary">{`${L.import_hint} ${L.export_no_secrets}`}</Typography>}
                    {importResult && (
                        <Alert severity={importResult.ok ? "success" : "error"} onClose={() => setImportResult(undefined)}>
                            {(importResult.ok ? L.import_done : L.import_failed).replace("{name}", importResult.name)}
                        </Alert>
                    )}
                    {unknownKeys.length > 0 && (
                        <Alert severity="warning">{L.unknown_keys.replace("{keys}", unknownKeys.join(", "))}</Alert>
                    )}
                    {yamlPane("all")}
                </Box>
            ) : (
                <Box style={{ ...styles.body, flexDirection: narrow ? "column" : "row" }}>
                    <Box
                        component="nav"
                        ref={drawerRef}
                        aria-label={L.title}
                        data-tour="settings.nav"
                        style={narrow ? styles.drawerNarrow : styles.drawer}
                        sx={{ bgcolor: "surface.low" }}
                    >
                        {tabs.map(d => drawerItem({
                            key: d.id,
                            active: !extra && d.id === current,
                            onClick: () => { setCurrent(d.id); setExtraId(undefined) },
                            icon: d.icon,
                            title: SL[d.id].title,
                            summary: d.summary(draft.values[d.id], LSetup, mode),
                            status: statusIcon(d.id),
                        }))}
                        {!!extraPages?.length && <Divider flexItem orientation={narrow ? "vertical" : "horizontal"} sx={narrow ? { mx: 0.5 } : { my: 0.5, mx: 2 }} />}
                        {extraPages?.map(p => drawerItem({
                            key: p.id,
                            active: p.id === extraId,
                            onClick: () => setExtraId(p.id),
                            icon: p.icon,
                            title: p.title,
                            summary: p.summary,
                        }))}
                    </Box>

                    {extra ? (
                        <Box style={styles.panel}>
                            <Box style={styles.panelHeader}>
                                <Box sx={{ flex: 1, display: "flex", alignItems: "center", gap: 0.25, minWidth: 0 }}>
                                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{extra.title}</Typography>
                                    {extra.help && <HelpTip id={extra.help.id} label={extra.title} text={extra.help.text} />}
                                </Box>
                            </Box>
                            <Box style={styles.panelBody}>{extra.view}</Box>
                        </Box>
                    ) : (
                        <Box style={styles.panel}>
                            <Box style={styles.panelHeader}>
                                <Box sx={{ flex: 1, display: "flex", alignItems: "center", gap: 0.25, minWidth: 0 }}>
                                    <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{SL[current].title}</Typography>
                                    <HelpTip
                                        id={def.help.id}
                                        label={SL[current].title}
                                        text={[def.help.text?.(LSetup, mode) ?? (SL[current] as { help?: string }).help ?? "", ...(sectionHelp?.(current) ?? [])].filter(Boolean).join("\n")}
                                    />
                                </Box>
                                {!readOnly && <ToggleButtonGroup
                                    size="small"
                                    exclusive
                                    value={editorMode}
                                    onChange={(_e, v: "form" | "yaml" | null) => v && setModes(m => ({ ...m, [current]: v }))}
                                >
                                    <ToggleButton value="form" disabled={!Form || !!errors[current]}>{L.mode.form}</ToggleButton>
                                    <ToggleButton value="yaml">{L.mode.yaml}</ToggleButton>
                                </ToggleButtonGroup>}
                            </Box>

                            <Box style={styles.panelBody}>
                                {sectionNotice?.(current)}
                                {missing.length > 0 && (
                                    <Alert severity="warning">{L.missing_secret.replace("{paths}", missing.join(", "))}</Alert>
                                )}

                                {/* Shown in both Form and YAML (writing type: none in YAML must not slip through). Acknowledgements the form places in its own warning (formAcknowledgements) are removed from the top only in Form */}
                                {def.acknowledgements?.(draft.values[current], draft.values)
                                    .filter(code => !(formShown && (def.formAcknowledgements ?? []).includes(code)))
                                    .map(code => <Alert key={code} severity="warning">{ackControl(code)}</Alert>)}

                                {!readOnly && !Form && <Typography variant="body2" color="text.secondary">{L.form_not_ready}</Typography>}
                                {readOnly ?? (editorMode === "yaml" || !Form
                                    ? yamlPane(current)
                                    : <Form key={`${current}:${resets}`} acknowledgement={ackControl} mode={mode} value={draft.values[current]} base={draft.base[current]} values={draft.values} onChangeOther={onFormChangeOther} hints={draft.hints} builtinRedis={draft.builtinRedis} memory={memoryOf(current)} onChange={onFormChange} onReplace={onFormReplace} onOpenSection={setCurrent} onGenerated={p => onMarkGenerated(current, p)} />)}

                                {!readOnly && <Box sx={{ display: "flex", justifyContent: "flex-end" }}>
                                    <Button
                                        size="small"
                                        color="inherit"
                                        startIcon={<Icon.Reset />}
                                        onClick={onReset}
                                        disabled={!IsSectionChanged(draft, current) && !texts[current] && !missing.length}
                                    >
                                        {L.reset}
                                    </Button>
                                </Box>}
                            </Box>
                        </Box>
                    )}
                </Box>
            )}

            <Box style={styles.footer} sx={{ borderTop: 1, borderColor: "divider" }}>
                {hasError
                    ? <Typography variant="caption" color="error">{L.yaml_error_block}</Typography>
                    : ackMissing.length > 0 ? <Typography variant="caption" color="error">{L.ack_block}</Typography>
                        : unanswered.length > 0 && <Typography variant="caption" color="error">
                            {L.unanswered_block.replace("{sections}", unanswered.map(s => SL[s].title).join(ListSeparator()))}
                        </Typography>}
                {/* The settings screen is closed with Back in the header */}
                {!settings && <Button variant="outlined" onClick={onClickBack}>{L.back}</Button>}
                <Button variant="contained" endIcon={<Icon.Forward />} onClick={onClickNext} disabled={hasError || ackMissing.length > 0 || unanswered.length > 0 || nextDisabled}>{L.next}</Button>
            </Box>
        </Card>
    )
}

export default SetupCustomize
