import { useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, FormControlLabel, MenuItem, Paper, Radio, RadioGroup, Stack, TextField, Typography } from "@mui/material"
import _ from "ansuko"
import { type ReactNode, useState } from "react"
import { PackText } from "./plan"
import { FileDropBox, PackScenarioList, PackScenarioSection, PackScenarioSources, SelectedPackScenario } from "./reference"
import { UrlImport } from "./url"
import type { EntrySource, ImportEntry, ImportState } from "./use_import_state"
import { UserScenariosDialog, WholeScenarioSummary } from "./user_scenarios"
import { useUserScenarios } from "./user_scenarios_query"

// Entries other than the file drop: open data, from a URL, and saved scenario. Open data can also be opened directly from the first button of the data screen's banner.
//   Open data: a list on the left (per distributor), and on the right the attribution, license and source (automatic fetch or file) of the chosen data.
//     For an automatic fetch, the step 3 settings (range, license confirmation, location) are shown below it, and the import is started from here
//   From a URL: only the url.tsx field (no scenario)
//   Saved scenario: choose a scenario, then a source (URL or file)
// The URL or file is passed to the import screen's file intake, and the chosen scenario is applied once the step 3 settings and the preview are ready
// (if it does not match, step 3 is told). The scenario's grouping rules are used for the sorting of step 2.
// When a file or URL is passed from the entry's drop field or URL field, the scenarios that match are offered as candidates (the marks in step 2, "Import with this scenario" in step 3); that is unchanged

const styles = {
    root: { padding: "1.5rem", display: "flex", justifyContent: "center" },
    section: { display: "flex", flexDirection: "column", gap: "0.5rem" },
} satisfies StyleSet

const Section = ({ title, children }: { title: string, children: ReactNode }) => (
    <Box style={styles.section}>
        <Typography variant="subtitle2">{title}</Typography>
        {children}
    </Box>
)

/** Choice of source (only when there are 2 or more) */
const SourcePicker = ({ sources, value, onChange }: { sources: EntrySource[], value: EntrySource, onChange: (v: EntrySource) => void }) => {
    const E = useImportLocale().scenario_entry
    return sources.length > 1 && (
        <Section title={E.source_label}>
            <RadioGroup row value={value} onChange={e => onChange(e.target.value as EntrySource)}>
                {sources.map(v => <FormControlLabel key={v} value={v} control={<Radio size="small" />} label={<Typography variant="body2">{E.sources[v]}</Typography>} />)}
            </RadioGroup>
        </Section>
    )
}

/** Open data (pack scenarios). A list on the left and the chosen data on the right (stacked vertically on a narrow width) */
const PublicEntry = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const E = L.scenario_entry
    const pack = SelectedPackScenario(s.referenceForm)
        // On a server that stops automatic fetching on a closed network (import.scenario_fetch: false), the file is the default (automatic fetch would only show an explanation that cannot be pressed)
    const fetchDisabled = s.targets.data?.scenario_fetch === false
    const packSources = pack ? PackScenarioSources(pack) : []
    const sources: EntrySource[] = fetchDisabled ? _.sortBy(packSources, v => v === "file" ? 0 : 1) : packSources
    const source: EntrySource = s.entryForm.source && sources.includes(s.entryForm.source) ? s.entryForm.source : sources[0]
    const close = () => s.setEntryPage(null)
    return (
        <Stack spacing={2}>
            <Typography variant="h6">{E.public.title}</Typography>
            <Typography variant="body2" sx={{ color: "text.secondary" }}>{E.public.hint}</Typography>
            {pack
                ? (
                    <Box sx={{ display: "grid", gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "minmax(240px, 320px) minmax(0, 1fr)" }, gap: 3, alignItems: "start" }}>
                        <PackScenarioList form={s.referenceForm} setForm={s.setReferenceForm} />
                        <Stack spacing={2} sx={{ minWidth: 0 }}>
                            <PackScenarioSection
                                source={source === "auto" ? "auto" : "file"} targets={s.targets.data} tables={s.tables.data} form={s.referenceForm} setForm={s.setReferenceForm}
                                onSubmitted={s.submittedFromEntry} onCancel={close} onFile={file => { void s.chooseFromEntry(file, null, { pack }) }}
                                sourcePicker={<SourcePicker sources={sources} value={source} onChange={v => s.setEntryForm(f => ({ ...f, source: v }))} />}
                                rulesNote={pack.seriesRules ? E.has_rules : undefined}
                            />
                            {s.dropError && <Alert severity="error">{s.dropError}</Alert>}
                            {source === "file" && <Typography variant="caption" sx={{ color: "text.secondary" }}>{E.pack_file_note.replace("{title}", PackText(L, pack.title))}</Typography>}
                        </Stack>
                    </Box>
                )
                : <Box><Button onClick={close}>{L.user_scenario.cancel}</Button></Box>}
        </Stack>
    )
}

/** Saved scenario: choose a scenario and pass it by URL or file */
const UserScenarioEntry = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const E = L.scenario_entry
    const U = L.user_scenario
    const [listOpen, setListOpen] = useState(false)
    const users = useUserScenarios().data ?? []
    const user = users.find(u => u.uid === s.entryForm.uid) ?? users[0] ?? null
    const sources: EntrySource[] = ["url", "file"]
    const source: EntrySource = s.entryForm.source && sources.includes(s.entryForm.source) ? s.entryForm.source : sources[0]
    const close = () => s.setEntryPage(null)
    return (
        <Stack spacing={2}>
            <Typography variant="h6">{E.user.title}</Typography>
            <Typography variant="body2" sx={{ color: "text.secondary" }}>{E.user.hint}</Typography>
            {user
                ? (
                    <>
                        <Stack spacing={1}>
                            <TextField select size="small" label={E.user_label} value={user.uid} onChange={e => s.setEntryForm(f => ({ ...f, uid: e.target.value }))}>
                                {users.map(u => <MenuItem key={u.uid} value={u.uid} dense>{u.title}</MenuItem>)}
                            </TextField>
                            {user.hint && <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{user.hint}</Typography>}
                            {user.tables && <Typography variant="caption" sx={{ color: "text.secondary" }}>{WholeScenarioSummary(U, user)}</Typography>}
                        </Stack>
                        <SourcePicker sources={sources} value={source} onChange={v => s.setEntryForm(f => ({ ...f, source: v }))} />
                        {source === "url"
                            ? <UrlImport targets={s.targets.data} onPicked={p => { void s.chooseFromEntry(p.file, p, { user }) }} onCancel={close} />
                            : (
                                <>
                                    <FileDropBox label={E.drop_file} onFile={file => { void s.chooseFromEntry(file, null, { user }) }} />
                                    <Box><Button onClick={close}>{U.cancel}</Button></Box>
                                </>
                            )}
                        {s.dropError && <Alert severity="error">{s.dropError}</Alert>}
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>{E.user_note.replace("{title}", user.title)}</Typography>
                    </>
                )
                : <Typography variant="body2" sx={{ color: "text.secondary" }}>{U.empty}</Typography>}
            <Box>
                <Button size="small" startIcon={<Icon.Scenarios />} onClick={() => setListOpen(true)}>{E.manage}</Button>
            </Box>
            <UserScenariosDialog open={listOpen} onClose={() => setListOpen(false)} />
        </Stack>
    )
}

/** From a URL (no scenario) */
const UrlEntry = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
        // URL of an AI import draft (even the sample is fetched automatically). Only before it is applied
    const source = s.aiDraft?.state === "pending" ? s.aiDraft.plan.source : null
    const draftUrl = source?.type === "url" ? { url: source.url, service: source.service, ...(source.resource ? { resource: source.resource } : {}) } : undefined
    return (
        <Stack spacing={2}>
            <Typography variant="h6">{L.url.title}</Typography>
            <UrlImport targets={s.targets.data} onPicked={p => { void s.chooseFromEntry(p.file, p, null) }} onCancel={() => s.setEntryPage(null)} initial={draftUrl} />
            {s.dropError && <Alert severity="error">{s.dropError}</Alert>}
        </Stack>
    )
}

export const ScenarioEntry = ({ s, entry }: { s: ImportState, entry: ImportEntry }) => (
    <Box style={styles.root}>
        <Paper variant="outlined" sx={{ p: 3, width: "100%", maxWidth: entry === "public" ? 1080 : 720 }}>
            {entry === "public" ? <PublicEntry s={s} /> : entry === "scenario" ? <UserScenarioEntry s={s} /> : <UrlEntry s={s} />}
        </Paper>
    </Box>
)
