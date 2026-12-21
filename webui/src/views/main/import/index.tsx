import { getDialog } from "@_components/useDialog"
import { useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, ButtonBase, Chip, IconButton, type Theme, Tooltip, Typography, useMediaQuery } from "@mui/material"
import { type ShouldBlockFn, useBlocker } from "@tanstack/react-router"
import { type ReactNode, useCallback, useEffect, useId } from "react"
import { useDropzone } from "react-dropzone"
import type { AiDraft } from "kazamap-shared/types/ai"
import { ImportDraftBand } from "./ai_draft_band"
import { DetailStep } from "./detail_view"
import { DestView } from "./dest_view"
import { DoneStep } from "./done_view"
import { ImportJob } from "./job"
import { MapDialog } from "./map_dialog"
import { RasterImport } from "./raster"
import { HasPackScenarios } from "./pack_list"
import { ScenarioEntry } from "./scenario_entry"
import { useImportSendings } from "./sendings"
import type { ImportStep } from "./steps"
import { DropStep, FilesStep, ImportStepper, UsesSteps } from "./steps_view"
import { type ImportEntry, useImportState } from "./use_import_state"
import { FormatBytes } from "../common/format_bytes"
import { useUserScenarios } from "./user_scenarios_query"
import { useAuthRoles } from "../auth_roles"

// Data import wizard.
//   Choose a file -> read it with the browser's DuckDB and preview it (grid, map) -> decide the way of reading, geometry, columns and destination
//   -> build an ImportPlan, put the file with a resumable upload (tus; upload.ts) and POST /imports (JSON { plan, upload_id })
//   -> progress (job.tsx) -> open in the table view.
// Formats the browser cannot read (FileGDB) are uploaded as soon as they are chosen and previewed by the server (the uploaded file is imported as is).
// Existing tables and saved layers can be overlaid on the map to check extent, overlap and offset (overlay.tsx).
// GeoTIFF and images with a world file (zip) are routed to the raster import (raster.tsx).
// The coordinate columns are guessed and used as the default, and SRID candidates are scored and switched on the map (when the candidates are confusable,
// the import is not possible until one is chosen).
// For xlsx, multi-row headers and skipped rows are guessed, and the settings that read string columns as numbers or dates (full-width, thousands separators, minus signs, Japanese calendar) are the default.
// For National Land Numerical Information (Kokudo Suchi Joho) column names (such as N03_001), a scenario can name them. A polygon can be built from a Standard Grid Square code column.
// Municipality code and postal code columns can be joined with the boundaries of reference data (code_join; the number of rows that can be joined comes from POST /imports/match).
// Reference data is either "Import open data" (reference.tsx; the server fetches a fixed URL) or imported by giving the N03 / KEN_ALL files. SRID candidates are scored by
// "whether the converted point falls in the municipality of the address" (POST /imports/locate).
// Importing from a URL (url.tsx: fetch a sample, preview it in the same wizard as a file, send the Plan with source set to url and no file).
// Only when the rule-based guess is not confident, AI can make suggestions (ai_assist.tsx; only when app.yaml has ai. It shows what is sent and asks for consent,
// and only the chosen suggestions go into the settings. Nothing is imported until "Import" is pressed).
// A transform SQL (a DuckDB SELECT) can be applied to the result of reading (transform.tsx; "Apply" reads again, and columns and geometry are set from the transform output).
// With several files, layers or kinds in a zip, the user can switch between "Choose one" and "Choose from the list and import" (multi.tsx).
// For a list, a Plan is built per destination and sent one after another (uploaded files are reused via upload_uses), and the results are shown as a list.
// "Detail" of each destination shows the first input of that destination, and the usual geometry and column sections edit it (what is changed is kept as an override per destination).
// When importing into a new schema, the import that creates the schema is sent first and the rest after it finishes (the server does not accept an import into a missing schema).

// State and calculation are in use_import_state.ts, settings in settings_pane.tsx, and the map and table in preview_pane.tsx.
// Left: the list of destinations (when there are 2 or more), right: the settings of the selected destination (including the table that checks the contents).
// The map is not always shown; it opens in a large dialog only when checking (map_dialog.tsx).
// The entry shows a file drop plus tiles for open data, URL and saved scenario. A schedule is above the import button (only for a URL).
// Open data can be opened directly from the banner of the data screen with ?entry=public. On a narrow width the list and settings are stacked vertically.
// A file drop is divided into steps (steps_view.tsx): 1 preread, 2 file selection, 3 deciding the destination, 4 done. The steps are shown under the header.
// URL, open data and raster have no steps.
// Step 3 is the table and file tree with the table's detail tabs (detail_view.tsx); for a list it is dest_view.tsx.
// Step 4 is done_view.tsx (list) and the job screen (job.tsx; a file with a single input). Going back from 4 to 3 lets the user choose the tables to import again.
// The step is the URL's ?step= (step and onStep; main/index.tsx navigates). Back goes one step at a time, and reloading goes to the entry

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
    },
    header: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem",
        minHeight: "44px",
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
    },
        /** Box that gives the drop frame and the tiles of the entry the same width */
    entry: {
        maxWidth: "640px",
        margin: "0 auto",
        padding: "0 1rem",
    },
    drop: {
        margin: "2rem 0 1.25rem",
        padding: "3rem 2rem",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: "0.75rem",
        textAlign: "center",
        cursor: "pointer",
        borderRadius: "8px",
    },
    tiles: {
        marginBottom: "2rem",
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
        gap: "0.75rem",
    },
    tile: {
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        justifyContent: "flex-start",
        gap: "0.25rem",
        padding: "0.875rem 1rem",
        borderRadius: "16px",
        textAlign: "left",
        height: "100%",
        width: "100%",
    },
} satisfies StyleSet

/** Tile of the entry (open data, URL, saved scenario). One without onClick is only guidance (cannot be pressed) */
const EntryTile = ({ icon, title, hint, onClick, tour }: { icon: ReactNode, title: string, hint: string, onClick?: () => void, tour?: string }) => {
    const hintId = useId()
        // Do not put a heading element inside the button (the accessible name is the title; the description is aria-describedby)
    const body = (
        <>
            <Box component="span" sx={{ display: "flex", alignItems: "center", gap: 1, color: onClick ? "primary.main" : "text.secondary" }}>
                {icon}
                <Typography component="span" variant="subtitle2" sx={{ fontWeight: 700, color: "text.primary" }}>{title}</Typography>
            </Box>
            <Typography id={hintId} component="span" variant="caption" sx={{ color: "text.secondary" }}>{hint}</Typography>
        </>
    )
    const sx = { border: 1, borderColor: "divider", bgcolor: "background.paper" }
    return onClick
        ? <ButtonBase style={styles.tile} sx={{ ...sx, "&:hover, &.Mui-focusVisible": { borderColor: "primary.main" } }} onClick={onClick} aria-label={title} aria-describedby={hintId} data-tour={tour}>{body}</ButtonBase>
        : <Box style={styles.tile} sx={{ ...sx, borderStyle: "dashed" }}>{body}</Box>
}

const hostOf = (url: string) => { try { return new URL(url).host } catch { return url } }

/**
  * entry, onEntryRead: the entry opened by URL (/import?entry=public; "Open data" of the data screen's banner), and removing it from the URL once opened (replace)
  * draft, onDraftRead: the AI import draft to open (from /draft/:uid), and clearing it once read (state of main/index.tsx)
  * importId, onJob: the job being viewed (/import/:id in the URL), and moving to / back from a job (main/index.tsx replaces)
  * step, onStep: the step in the URL (/import?step=) and writing a step to the URL (push unless replace)
  * detail, onDetail: whether the detail panel of step 3 is open (?detail=1), and pushing when opened / undoing what was pushed when closed
  * onOpenTable: opens an imported table (main/index.tsx pushes /table/:uid)
  * onAskAi: "Ask AI" of a failed card and of a table with issues in step 3 (opens the AI side sheet with a fixed sentence; absent when AI is not available)
 */
export const ImportView = ({ entry, onEntryRead, draft, onDraftRead, importId, onJob, step, onStep, detail, onDetail, onClose, onOpenTable, onAskAi }: {
    entry: ImportEntry | null
    onEntryRead: () => void
    draft: AiDraft | null
    onDraftRead: () => void
    importId: string | null
    onJob: (importId: string | null) => void
    step: ImportStep
    onStep: (step: ImportStep, replace: boolean) => void
    detail: boolean
    onDetail: (open: boolean, replace: boolean) => void
    onClose: () => void
    onOpenTable: (uid: string) => void
    onAskAi?: (prompt: string) => void
}) => {
    const L = useImportLocale()
    const s = useImportState({ onJob, importId, urlStep: step, onStep, urlDetail: detail, onDetail })
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("md"))
    const { preview, raster, rasterForm, batch, urlSource, form } = s
        // Entry tiles: open data (only in builds that have pack scenarios), from a URL, saved scenario (only when there is at least one)
    const userScenarios = useUserScenarios(!importId)
    const hasPacks = HasPackScenarios()
    const hasUserScenarios = (userScenarios.data ?? []).length > 0
    const openEntry = (e: ImportEntry) => { s.setDropError(null); s.setEntryPage(e) }
        // The entry given by URL (?entry=) is opened only once and removed from the URL (reload and back go to the import entry and the data screen as before)
    useEffect(() => {
        if (!entry) { return }
        if (!importId && (entry !== "public" || hasPacks)) { openEntry(entry) }
        onEntryRead()
        // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the URL gets an entry
    }, [entry])
        // An AI import draft is opened only once and cleared
    useEffect(() => {
        if (!draft) { return }
        s.startDraft(draft)
        onDraftRead()
        // eslint-disable-next-line react-hooks/exhaustive-deps -- only when a draft is passed in
    }, [draft])

        // Leaving the import screen (/import and /import/:id; both are the same ImportView) while uploading or while a file is chosen and being configured asks for confirmation.
        // Imports being sent (rasters too; sendings.ts) keep being sent and imported after leaving, and the progress is shown at the bottom right. Of those being sent, the ones that are not left
        // are the ones this screen (and its raster child) is sending (the table view, which also sends, is not shown at the same time).
        // What was uploaded only for the preview is abandoned on unmount. Closing the tab or reloading uses beforeunload
    const sending = useImportSendings().some(x => x.state.kind === "sending" && !x.detached)
    const configuring = importId === null && !batch && (!!preview || !!raster)
        // While sending one after another from a list (also while waiting for the import that creates the schema), the rest keeps being sent after leaving (the list of results cannot be shown)
    const batchSending = s.upload !== null && s.listMode
    const leaveMessage = sending ? L.leave_uploading : batchSending ? L.multi.leave_sending : s.stagedProgress !== null ? L.leave_staging : configuring ? L.leave_settings : null
    const shouldBlock = useCallback<ShouldBlockFn>(async ({ next }) =>
        !["/import", "/import/$id"].includes(next.routeId) && !!leaveMessage && !await getDialog().confirm(leaveMessage), [leaveMessage])
    useBlocker({ shouldBlockFn: shouldBlock, disabled: !leaveMessage })

        // There is no schema to create in, no privilege to create schemas, and no existing table to write to: nothing can be imported from the start, so say so at the entry and stop the drop area
        // (an exception to "red is only a mark and can be pressed". It opens again after a reload once a privilege is granted)
    const noTarget = !!s.targets.data && !s.targets.data.schemas.length && !s.targets.data.can_create_schema && !!s.tables.data && !s.existingTables.length
        // A regular user who has not chosen a role (the API's required) gets no import destinations. It is not for the administrator; choosing a role makes importing possible
        // In strict mode, with no usable role at all, nothing can be chosen, so say it cannot be used until the administrator grants one
    const authRoles = useAuthRoles().data
    const roleRequired = !!authRoles?.required
    const roleNone = roleRequired && !authRoles?.roles.length
    const dropzone = useDropzone({ multiple: false, disabled: noTarget, onDrop: files => { if (files[0]) { void s.choose(files[0]) } } })

        // The header's back: at the entry it goes back to data; elsewhere (steps, URL, open data, raster, job, result) it goes back to the import entry.
        // Going back to the entry discards the settings, so it asks for confirmation as leaving does
    const atEntry = !importId && !batch && !preview && !raster && !s.entryPage
    const backLabel = atEntry ? L.back : L.back_to_start
    const back = async () => {
        if (atEntry) { onClose(); return }
        if (leaveMessage && !await getDialog().confirm(leaveMessage)) { return }
        s.again()
    }

    const header = (
        <Box style={styles.header} sx={{ borderBottom: 1, borderColor: "divider", bgcolor: "background.paper" }}>
            <Tooltip title={backLabel}>
                <IconButton size="small" onClick={() => void back()} aria-label={backLabel}><Icon.Back fontSize="small" /></IconButton>
            </Tooltip>
            <Typography variant="subtitle1" noWrap sx={{ fontWeight: 700, flexShrink: 0 }}>{L.title}</Typography>
            {/* On a narrow width, the file name is ellipsized and "Choose another file" is only an icon */}
            {(preview ?? raster) && (urlSource
                ? <Tooltip title={urlSource.url}><Chip size="small" icon={<Icon.UrlSource />} label={`${hostOf(urlSource.url)} · ${(preview ?? raster)!.file.name}`} sx={{ minWidth: 0 }} /></Tooltip>
                : <Chip size="small" icon={<Icon.SelectedFile />} label={`${(preview ?? raster)!.file.name} (${FormatBytes((preview ?? raster)!.file.size)})`} sx={{ minWidth: 0 }} />)}
            <Box sx={{ flex: 1 }} />
            {(preview ?? raster) && !importId && (narrow
                ? <Tooltip title={L.change_file}><IconButton size="small" onClick={s.again} aria-label={L.change_file}><Icon.Import fontSize="small" /></IconButton></Tooltip>
                : <Button size="small" startIcon={<Icon.Import />} onClick={s.again} sx={{ flexShrink: 0 }}>{L.change_file}</Button>)}
        </Box>
    )

    const stepper = UsesSteps(s) && <ImportStepper s={s} importId={importId} />

        // Also show a job opened directly by URL or reached by back / forward. There is no chosen file, so "Fix settings" is not shown
    if (importId) {
        return (
            <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
                {header}
                <ImportDraftBand s={s} />
                {stepper}
                <Box style={styles.body}>
                    {s.scheduleError && <Alert severity="warning" sx={{ m: 2, mb: 0, whiteSpace: "pre-line" }}>{L.sync.schedule_failed.replace("{reason}", s.scheduleError)}</Alert>}
                    <ImportJob
                        importId={importId}
                        onOpenTable={onOpenTable}
                        onAgain={s.again}
                        onFix={preview || raster || s.entryPage ? () => s.setImportId(null) : undefined}
                        onAskAi={onAskAi}
                        unconfirmedSrid={s.singleUnconfirmed?.importId === importId ? s.singleUnconfirmed.srid : undefined}
                        usedScenario={s.singleUsedScenario?.importId === importId ? s.singleUsedScenario.uid : null}
                    />
                </Box>
            </Box>
        )
    }

        // Step 4, done: the result of importing chosen from a list (per table; done_view.tsx)
    if (batch) {
        return (
            <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
                {header}
                <ImportDraftBand s={s} />
                {stepper}
                <Box style={styles.body}>
                    <DoneStep s={s} batch={batch} onOpenTable={onOpenTable} onAskAi={onAskAi} />
                </Box>
            </Box>
        )
    }

    if (raster && rasterForm) {
        return (
            <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
                {header}
                <ImportDraftBand s={s} />
                <Box style={{ flex: 1, minHeight: 0 }}>
                    <RasterImport
                        file={raster.file}
                        detection={raster.detection}
                        form={rasterForm}
                        setForm={s.updateRasterForm}
                        onSubmitted={s.submitted}
                        urlSource={urlSource}
                        targets={s.targets.data}
                        tables={s.tables.data}
                    />
                </Box>
            </Box>
        )
    }

        // Entry of open data, from a URL and saved scenario (scenario_entry.tsx). Opening a URL sample goes to step 3 (the entry stays open; step 3 can go back to it)
    if (s.entryPage && !preview && !raster) {
        return (
            <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
                {header}
                <ImportDraftBand s={s} />
                <Box style={styles.body}>
                    <ScenarioEntry s={s} entry={s.entryPage} />
                </Box>
            </Box>
        )
    }

    const max = s.targets.data?.upload_max_bytes
        /** Where to drop a file (the entry and step 1; in step 1, dropping also reads another file after a file is open). compact: the small form of step 1 */
    const dropBox = (compact: boolean) => (
        <Box
            {...dropzone.getRootProps({ role: "button", "aria-label": L.drop.title })}
            style={compact ? { ...styles.drop, margin: 0, padding: "1.25rem 1rem" } : styles.drop}
            sx={{ border: 2, borderStyle: "dashed", borderColor: dropzone.isDragActive ? "primary.main" : "divider", bgcolor: dropzone.isDragActive ? "action.hover" : "background.paper", ...noTarget ? { opacity: 0.5, cursor: "default" } : {} }}
        >
            <input {...dropzone.getInputProps()} data-tour="import.drop.input" />
            <Icon.DropFile sx={{ fontSize: compact ? 32 : 48, color: "text.secondary" }} />
            <Typography variant={compact ? "subtitle2" : "h6"}>{L.drop.title}</Typography>
            {!compact && <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.drop.hint}</Typography>}
            {max && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.drop.max.replace("{size}", FormatBytes(max))}</Typography>}
            {s.dropError && <Alert severity="error" sx={{ py: 0 }}>{s.dropError}</Alert>}
        </Box>
    )

        // Steps 1 and 2. Step 3 is DetailStep below
    if (preview && UsesSteps(s) && ["drop", "files"].includes(s.step)) {
        return (
            <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
                {header}
                <ImportDraftBand s={s} />
                {stepper}
                <Box style={styles.body}>
                    {s.step === "drop" ? <DropStep s={s} drop={dropBox(true)} /> : <FilesStep s={s} />}
                </Box>
            </Box>
        )
    }

    if (!preview || !form) {
        return (
            <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
                {header}
                <ImportDraftBand s={s} />
                <Box style={styles.body}>
                    <Box style={styles.entry}>
                        {noTarget && <Alert severity="error" sx={{ whiteSpace: "pre-line" }}>{roleNone ? L.drop.role_none : roleRequired ? L.drop.role_required : L.drop.no_target}</Alert>}
                        {dropBox(false)}
                        {/* Other entries: open data (main, first), from a URL, saved scenario. Schedules are not an entry, so one line is added to the URL tile
                            (only for a URL; uploads are not covered).
                            data-tour="import.public" is what the guide's capture points at */}
                        <Box style={styles.tiles}>
                            {hasPacks && (
                                <EntryTile icon={<Icon.ImportPublicData />} title={L.scenario_entry.public.open} hint={L.scenario_entry.public.open_hint}
                                    onClick={noTarget ? undefined : () => openEntry("public")} tour="import.public" />
                            )}
                            <EntryTile icon={<Icon.UrlSource />} title={L.url.open} hint={s.targets.data?.sync.enabled ? `${L.url.open_hint}${L.url.open_sync}` : L.url.open_hint}
                                onClick={noTarget ? undefined : () => openEntry("url")} tour="import.url" />
                            {hasUserScenarios && (
                                <EntryTile icon={<Icon.Scenarios />} title={L.scenario_entry.user.open} hint={L.scenario_entry.user.open_hint}
                                    onClick={noTarget ? undefined : () => openEntry("scenario")} tour="import.scenario" />
                            )}
                        </Box>
                    </Box>
                </Box>
            </Box>
        )
    }

        // Step 3, deciding the destination: for a list (zip, layers) it is dest_view.tsx (files on the left, destinations on the right, joined by lines). A file with a single input keeps
        // the detail screen (detail_view.tsx). A URL sample (an entry without steps) uses the same screen
    return (
        <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
            {header}
            <ImportDraftBand s={s} />
            {stepper}
            <Box style={{ flex: 1, minHeight: 0 }}>
                {s.listMode ? <DestView s={s} onAskAi={onAskAi} /> : <DetailStep s={s} />}
            </Box>
            <MapDialog s={s} />
        </Box>
    )
}
