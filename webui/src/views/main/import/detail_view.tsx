import { ClampText } from "@_src/components/clamp_text"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, alpha, Autocomplete, Box, Button, ButtonBase, Chip, LinearProgress, Link, ListItemButton, Menu, MenuItem, Stack, Tab, Table, TableBody, TableCell, TableContainer, TableHead,
    TableRow, Tabs, TextField, type Theme, Typography, useMediaQuery,
} from "@mui/material"
import { keyframes, useTheme } from "@mui/material/styles"
import _ from "ansuko"
import { createContext, Fragment, type ReactNode, useContext, useEffect, useRef, useState } from "react"
import { QueryGrid } from "../query/grid"
import { AiAssistButton, type AiAssistProps } from "./ai_assist"
import { ColumnsCompare } from "./columns_compare"
import { FocusIssue, useDestSample, useIssueText } from "./dest"
import { ImportMap } from "./import_map"
import { InputReadKeysOf } from "./multi_plan"
import { ApplyColumnPreset, EffectiveSwap, ImportErrorText, ImportIssueText, ParseSrid, SridLabel } from "./plan"
import { PrereadSampleOf } from "./preread"
import { PreviewGrid, TableWideGrid } from "./preview_pane"
import { ColumnPresetNotices, ExternalWriteOf, ReadSettings, ScheduleSettings } from "./settings"
import {
    ColumnsItem, HintNotices, InputReadsDialog, MergeItem, PositionItem, SplitItem, SridItem, TableKeysField, TableStructureItem, TargetHeader, TopNotices, WriteModeItem,
} from "./settings_pane"
import { CollectFileIssues, DETAIL_TABS, type DetailTab, SkipsFileStep, type TableIssue } from "./steps"
import { ChoiceSelect, CountBadge, EncodingFix, SampleGrid, UsesSteps } from "./steps_view"
import { TransformSettings } from "./transform"
import type { ImportState } from "./use_import_state"
import { ErrorReportNumber } from "@_components/error_report"
import { Hint } from "@_components/hint"
import { LabelSeparator } from "@_locales/punct"

// Step 3 detail screens. The list view shows a panel (DetailPane) that slides over the right side of the destination view (dest_view.tsx);
// a single-input file gets a full screen (DetailStep) with a switch between the source file and the destination table at the top.
// Clicking a destination box opens the table detail (TablePane: issue navigation, tabs for basics, columns, position, read settings and SQL, and below it the output table and map of the whole table).
// Clicking a file opens the file detail (FilePane: destination, encoding, CRS, per-file read settings and SQL, and below it the file's output and the source data).
// Issues are split into table issues and file issues. Settings stay where they were: table settings in table.override, file settings in MultiRow.reads and srid. The Plan is not changed.

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
    },
    single: {
        flex: 1,
        minHeight: 0,
        width: "100%",
        maxWidth: "880px",
        margin: "0 auto",
    },
    pane: {
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        paddingBottom: "1.5rem",
    },
    nav: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        margin: "0.5rem 1rem 0",
        padding: "0.375rem 0.75rem",
        borderRadius: "8px",
        minHeight: "40px",
    },
    row: {
        display: "grid",
        gridTemplateColumns: "5.5rem minmax(0, 1fr)",
        columnGap: "0.75rem",
        padding: "0.75rem 1rem",
    },
    rowNarrow: {
        gridTemplateColumns: "minmax(0, 1fr)",
        rowGap: "0.25rem",
    },
    rowBody: {
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: "0.5rem",
        minWidth: 0,
    },
    views: {
        margin: "1rem 1rem 0",
    },
    /** Page of only the table and map on a narrow screen */
    viewPage: {
        height: "60vh",
        borderRadius: "8px",
        overflow: "hidden",
    },
    view: {
        height: "300px",
        borderRadius: "0 0 8px 8px",
        overflow: "hidden",
    },
    footer: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.75rem",
        flexWrap: "wrap",
        padding: "0.625rem 1rem",
    },
    section: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.75rem 1rem",
    },
} satisfies StyleSet

type ListGroup = ImportState["listGroups"][number]

/** Number of CRS candidate chips (same as the map dialog) */
const SRID_CHIPS = 6
/** Number of rows in the source data sample */
const SOURCE_ROWS = 20

/** Blink when jumping to a field. A fast yellow blink was too harsh, so it is a slow light-blue blink, twice. */
const flashing = keyframes`
    0%, 100% { background-color: transparent; }
    50% { background-color: rgba(100, 181, 246, 0.22); }
`

/** Field an issue jumps to */
type Field = "dest" | "mode" | "position" | "columns" | "srid" | "encoding" | "read" | "sql" | "schedule"

/** Issue -> field (where in the tab to jump to) */
const fieldOf = (i: TableIssue): Field => {
    if (i.code === "encoding") { return "encoding" }
    if (["srid_unconfirmed", "no_srid", "probing", "srid_override"].includes(i.code)) { return "srid" }
    // Files of different formats merged into one table: go to the field that splits the destination
    if (["schema_exists", "schema_reserved", "schema_no_create", "schema_denied", "format_mixed"].includes(i.code)) { return "dest" }
    if (i.code === "invalid" && i.tab === "basic") { return ["schema", "table"].includes(String(i.issue?.path[1] ?? "")) ? "dest" : "mode" }
    return ({ basic: "mode", columns: "columns", position: "position", read: "read", sql: "sql", schedule: "schedule" } as const)[i.tab]
}

/** Whether two issues are the same (to find, in the panel list, the issue pressed from a destination box or the footer bar) */
const sameIssue = (a: TableIssue, b: TableIssue) => a.tableId === b.tableId && a.code === b.code && a.input === b.input && a.file === b.file
    && (a.detail ?? []).join("\u0000") === (b.detail ?? []).join("\u0000") && a.issue?.path.join(".") === b.issue?.path.join(".")

/** What a field in the panel knows: the field to blink, and the issues to show under the field (only when there are 2 or more) */
const PaneContext = createContext<{ flash: { field: Field, n: number } | null, lines: (field: Field) => TableIssue[], text: (i: TableIssue) => string }>({
    flash: null, lines: () => [], text: () => "",
})

/**
 * On a narrow screen (below sm) the detail is a list of headings only, then a page for the pressed item. The parts are the same as on a wide screen; only the layout differs.
 * page: heading of the open page (the field name is not shown when it equals the heading)
 */
const NarrowContext = createContext<{ narrow: boolean, page: string | null }>({ narrow: false, page: null })

/** Item on a narrow screen (key: same as the issue target; node: contents of the opened page) */
type Section = { key: string, title: string, node: ReactNode }

/** Background color for red and yellow */
const issueBg = (level: TableIssue["level"], a: number) => (theme: { palette: { error: { main: string }, warning: { main: string } } }) =>
    alpha(level === "stop" ? theme.palette.error.main : theme.palette.warning.main, a)

/** Field an issue jumps to (scrolls to it and blinks; with 2 or more issues, the same text is shown below) */
const FieldBox = ({ name, children }: { name: Field, children: ReactNode }) => {
    const { flash, lines, text } = useContext(PaneContext)
    const { narrow } = useContext(NarrowContext)
    const ref = useRef<HTMLDivElement>(null)
    const on = flash?.field === name
    const n = flash?.n ?? 0
    useEffect(() => { if (on) { ref.current?.scrollIntoView({ block: "center", behavior: "smooth" }) } }, [on, n])
    const own = lines(name)
    return (
        <Box ref={ref} key={on ? n : 0} data-field={name} sx={on ? { animation: `${flashing} 1.2s ease-in-out 2`, borderRadius: 1 } : undefined}>
            {children}
            {own.length > 0 && (
                <Box sx={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 0.5, px: 2, pb: 1, mt: -0.5, ml: narrow ? 0 : "6.25rem" }}>
                    {own.map((i, k) => (
                        <ClampText key={k} variant="caption" boxSx={theme => ({ px: 1, py: 0.25, borderRadius: 1, bgcolor: issueBg(i.level, 0.12)(theme) })} sx={{ color: i.level === "stop" ? "error.main" : "text.primary", fontWeight: i.level === "stop" ? 700 : 400, whiteSpace: "pre-line" }}>
                            {text(i)}
                        </ClampText>
                    ))}
                </Box>
            )}
        </Box>
    )
}

/** Field row (name on the left, contents on the right; same shape as Item in settings.tsx). On a narrow screen the name goes above (omitted when equal to the page heading) */
const Row = ({ title, children }: { title: string, children: ReactNode }) => {
    const { narrow, page } = useContext(NarrowContext)
    return (
        <Box style={narrow ? { ...styles.row, ...styles.rowNarrow } : styles.row} sx={{ borderBottom: 1, borderColor: "divider" }}>
            {!(narrow && title === page) && (
                <Box sx={{ pt: 0.5 }}>
                    <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary" }}>{title}</Typography>
                </Box>
            )}
            <Box style={styles.rowBody}>{children}</Box>
        </Box>
    )
}

/** The > after an issue or notice text */
const Go = () => <Box component="span" aria-hidden sx={{ opacity: 0.6, fontWeight: 700, px: 0.5 }}>›</Box>

/** Bottom tabs (dest: sample of the existing table, in the table detail when appending or replacing) */
type View = "out" | "map" | "src" | "dest"

// ---------------------------------------------------------------- Single-input file: full screen

/** Preread input for a single-input file (entry when it is one file inside a zip) */
const singleInputOf = (s: ImportState) => s.preread?.inputs.find(i => i.kind === "data" && (!s.form?.entry || i.input === s.form.entry))?.input ?? null

/**
 * Step 3 for a single-input file: heading, the switch at the top (source file | destination table, with counts showing which has issues),
 * detail (same contents as the list panel) and the import button at the bottom. If nothing is open: the file when only the file has issues, otherwise the table.
 */
export const DetailStep = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const D = L.steps.detail
    const P = L.steps.panel
    const input = singleInputOf(s)
    const fileIssues = s.tableIssues.issues.filter(i => i.owner === "file")
    const tableIssues = s.tableIssues.issues.filter(i => i.owner === "table")
    const side = s.detailSel?.kind ?? (fileIssues.length && !tableIssues.length ? "file" : "table")
    const pick = (v: "file" | "table") => v === "file" ? s.selectFile(input ?? "") : s.selectTable(s.dests[0]?.key ?? "")
    const label = (text: string, xs: TableIssue[]) => {
        const stops = xs.filter(i => i.level === "stop").length
        return (
            <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.75 }}>
                {text}
                {stops > 0 && <CountBadge n={stops} color="error" small />}
                {xs.length > stops && <CountBadge n={xs.length - stops} color="warning" small />}
            </Box>
        )
    }
    return (
        <Box style={styles.root}>
            <Box sx={{ px: 2, pt: 1.25, borderBottom: 1, borderColor: "divider" }}>
                <Typography variant="h6">{D.title}</Typography>
                <Tabs value={side} onChange={(_e, v: "file" | "table") => pick(v)} aria-label={D.title} sx={{ minHeight: 40, "& .MuiTab-root": { minHeight: 40 } }}>
                    <Tab value="file" label={label(P.side.file, fileIssues)} />
                    <Tab value="table" label={label(P.side.table, tableIssues)} />
                </Tabs>
            </Box>
            <Box style={styles.single} sx={{ borderInline: 1, borderColor: "divider", bgcolor: "background.paper" }}>
                {!s.form ? <LinearProgress />
                    : side === "file" ? <FilePane key="file" s={s} group={null} input={input} />
                        : <TablePane key="table" s={s} group={null} input={input} />}
            </Box>
            <DetailFooter s={s} />
        </Box>
    )
}

// ---------------------------------------------------------------- Detail contents

/**
 * Contents of the list panel: the table detail when a table is selected (the shown input belongs to that table), the file detail when a file is selected.
 * onDestDialog: opens the destination picker dialog. card: opened as a series card (dest_view.tsx; shows the detail of the first file).
 */
export const DetailPane = ({ s, onDestDialog }: { s: ImportState, card?: string | null, onDestDialog?: (tableId: string, scenario?: string) => void }) => {
    const sel = s.detailSel
    if (!s.form || !sel) { return <LinearProgress /> }
    const group = s.listGroups.find(x => sel.kind === "table" ? x.key === sel.id : x.rows.some(r => r.row.input === sel.id)) ?? null
    if (!group || s.active?.key !== group.key) { return <LinearProgress /> }
    if (sel.kind === "file") { return <FilePane key={`file\u0000${sel.id}`} s={s} group={group} input={sel.id} /> }
    const input = group.rows.some(r => r.row.input === s.previewing) ? s.previewing : null
    return <TablePane key={`table\u0000${group.key}`} s={s} group={group} input={input} onDestDialog={onDestDialog} />
}

/** Issue navigation and field blinking. onIssue: called when the navigation moves to an issue (the table detail switches tab) */
const usePaneNav = (s: ImportState, issues: TableIssue[], group: ListGroup | null, sectionOf: (i: TableIssue) => string, onIssue?: (i: TableIssue) => void) => {
    const L = useImportLocale()
    const issueText = useIssueText()
    const [cur, setCur] = useState(0)
    const [flash, setFlash] = useState<{ field: Field, n: number } | null>(null)
    // Page open on a narrow screen (null is the list of headings). Jumping to an issue opens that item's page.
    const [open, setOpen] = useState<string | null>(null)
    const jump = (k: number) => {
        const i = issues[k]
        if (!i) { return }
        setCur(k)
        onIssue?.(i)
        setOpen(sectionOf(i))
        setFlash(f => ({ field: fieldOf(i), n: (f?.n ?? 0) + 1 }))
    }
    // An issue was pressed from a destination box, a file box or the footer bar (FocusIssue; the opener already switched the tab): go to the field of that issue (compared with the previous marker during render)
    const focus = s.detailFocus
    const [seenFocus, setSeenFocus] = useState(0)
    if (focus && focus.n !== seenFocus) {
        setSeenFocus(focus.n)
        const k = issues.findIndex(i => sameIssue(i, focus.issue))
        if (k >= 0) {
            setCur(k)
            setOpen(sectionOf(issues[k]))
            setFlash(f => ({ field: fieldOf(issues[k]), n: (f?.n ?? 0) + 1 }))
        }
    }
    const text = (i: TableIssue) => {
        // The name of an existing table was typed by hand
        if (i.code !== "exists" || !group) { return issueText(s, i) }
        const rows = existingRowsOf(s, group)
        const D = L.steps.dest
        return (rows !== null ? FormatText(D.exists, { rows }) : D.exists_unknown).replace("{table}", group.table)
    }
    const ctx = { flash, lines: (field: Field) => issues.length >= 2 ? issues.filter(i => fieldOf(i) === field) : [], text }
    return { cur: Math.min(cur, Math.max(0, issues.length - 1)), jump, text, ctx, open, setOpen, sectionOf }
}

/**
 * Frame of a detail: issue navigation on top, head (tabs of the table detail), lead (failure reason etc.), then the contents.
 * On a narrow screen, sections are shown instead of head and children, as a list of headings then item pages.
 */
const PaneShell = ({ s, issues, nav, head, lead, sections, children }: {
    s: ImportState, issues: TableIssue[], nav: ReturnType<typeof usePaneNav>, head?: ReactNode, lead?: ReactNode, sections: Section[], children: ReactNode,
}) => {
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("sm"))
    const L = useImportLocale()
    const page = narrow ? sections.find(x => x.key === nav.open) ?? null : null
    return (
        <PaneContext.Provider value={nav.ctx}>
            <Box style={styles.pane} sx={{ bgcolor: "background.paper" }}>
                <IssueNav issues={issues} cur={nav.cur} text={nav.text} onJump={nav.jump} />
                {!narrow && head}
                {page && (
                    <ButtonBase onClick={() => nav.setOpen(null)} aria-label={`${L.steps.back}${LabelSeparator()}${page.title}`} sx={{ justifyContent: "flex-start", gap: 1, px: 1.5, py: 1, borderBottom: 1, borderColor: "divider", flexShrink: 0 }}>
                        <Icon.Back fontSize="small" />
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{page.title}</Typography>
                    </ButtonBase>
                )}
                {/* Scroll to the top when the page changes (the box is rebuilt by key; the blink scroll for an issue jump runs after that) */}
                <Box key={page?.key ?? ""} style={styles.body}>
                    {!page && <TopNotices s={s} />}
                    {!page && lead}
                    {!narrow ? children
                        : page ? <NarrowContext.Provider value={{ narrow: true, page: page.title }}>{page.node}</NarrowContext.Provider>
                            : sections.map(x => {
                                const own = issues.filter(i => nav.sectionOf(i) === x.key)
                                return (
                                    <ListItemButton key={x.key} divider onClick={() => nav.setOpen(x.key)} sx={{ gap: 1, py: 1.25 }}>
                                        <Typography variant="body2" sx={{ flex: 1, fontWeight: 700 }}>{x.title}</Typography>
                                        {own.length > 0 && <Box component="span" sx={{ width: 8, height: 8, borderRadius: "50%", bgcolor: own.some(i => i.level === "stop") ? "error.main" : "warning.main" }} />}
                                        <Icon.Forward fontSize="small" sx={{ color: "text.secondary" }} />
                                    </ListItemButton>
                                )
                            })}
                </Box>
            </Box>
        </PaneContext.Provider>
    )
}

/** Items of the bottom table and map on a narrow screen (same order as the Views tabs on a wide screen; one page each) */
const viewSections = (s: ImportState, input: string | null, file: boolean, merged: boolean, P: ReturnType<typeof useImportLocale>["steps"]["panel"]): Section[] => {
    const views: View[] = ["out", "map", ...file ? ["src" as const] : [], ...!file && WritesExistingOf(s) ? ["dest" as const] : []]
    const title = (v: View) => v === "out" ? (merged ? P.views.out_table : P.views.out) : v === "map" ? (merged ? P.views.map_table : P.views.map) : P.views[v]
    return views.map(v => ({ key: `view:${v}`, title: title(v), node: <Views s={s} input={input} file={file} wide={merged} view={v} onView={() => {}} only /> }))
}

/** Whether to append to or replace an existing table (shows the "existing table" tab below) */
const WritesExistingOf = (s: ImportState) => !!s.target?.existing && ["replace", "append"].includes(s.target.ifExists ?? "")

/**
 * Table detail: issue navigation, tabs (basics, columns, position, read settings, SQL), and below it the output table and map (the whole table when files are merged).
 * input: the input shown (belongs to that table)
 */
const TablePane = ({ s, group, input, onDestDialog }: { s: ImportState, group: ListGroup | null, input: string | null, onDestDialog?: (tableId: string, scenario?: string) => void }) => {
    const P = useImportLocale().steps.panel
    const form = s.form!
    const issues = group ? s.tableIssues.ofTable(group.key) : s.tableIssues.issues.filter(i => i.owner === "table")
    // A reference does not show columns or position. The schedule tab is shown only for a URL import when the server can run schedules.
    const tabs = DETAIL_TABS.filter(t => !(form.reference && ["columns", "position"].includes(t)) && (t !== "schedule" || SchedulableOf(s)))
    const tab = tabs.includes(s.detailTab) ? s.detailTab : "basic"
    const [view, setView] = useState<View>("out")
    const merged = (group?.rows.filter(x => x.row.checked).length ?? 1) > 1
    const hasCandidates = !!s.assist.candidates && form.geometry.mode !== "none"
    // While the position tab shows CRS candidates, the map below shows the output (compared with the previous tab during render)
    const [shownTab, setShownTab] = useState(tab)
    if (tab !== shownTab) {
        setShownTab(tab)
        if (tab === "position" && hasCandidates) { setView("map") }
    }
    const nav = usePaneNav(s, issues, group, i => i.tab, i => { if (i.tab !== tab) { s.setDetailTab(i.tab) } })
    const openTab = (t: DetailTab) => { s.setDetailTab(t); nav.setOpen(t) }
    const tabNode = (t: DetailTab) => (
        <>
            {t === "basic" && <BasicTab s={s} group={group} input={input} onDestDialog={onDestDialog} onTab={openTab} onSql={() => openTab("sql")} issues={issues} />}
            {t === "columns" && !form.reference && <ColumnsTab s={s} issues={issues} />}
            {t === "position" && !form.reference && <PositionTab s={s} group={group} input={input} issues={issues} onPick={() => setView("map")} />}
            {t === "read" && <ReadTab s={s} input={input} />}
            {t === "sql" && <SqlTab s={s} />}
            {t === "schedule" && SchedulableOf(s) && <ScheduleTab s={s} />}
        </>
    )
    const sections: Section[] = [...tabs.map(t => ({ key: t, title: P.tabs[t], node: tabNode(t) })), ...viewSections(s, input, false, merged, P)]
    const head = (
        <Tabs value={tab} onChange={(_e, v: DetailTab) => s.setDetailTab(v)} variant="scrollable" allowScrollButtonsMobile aria-label={P.tab_label} sx={{ px: 1, borderBottom: 1, borderColor: "divider", minHeight: 40, flexShrink: 0 }}>
            {tabs.map(t => {
                const own = issues.filter(i => i.tab === t)
                return (
                    <Tab
                        key={t}
                        value={t}
                        sx={{ minHeight: 40 }}
                        label={(
                            <Box component="span" sx={{ display: "inline-flex", alignItems: "center", gap: 0.5 }}>
                                {P.tabs[t]}
                                {own.length > 0 && <Box component="span" sx={{ width: 7, height: 7, borderRadius: "50%", bgcolor: own.some(i => i.level === "stop") ? "error.main" : "warning.main" }} />}
                            </Box>
                        )}
                    />
                )
            })}
        </Tabs>
    )
    return (
        <PaneShell s={s} issues={issues} nav={nav} head={head} sections={sections} lead={<LastFailed s={s} tableId={group?.key ?? "single"} hasStop={issues.some(i => i.level === "stop")} />}>
            {tabNode(tab)}
            <Views s={s} input={input} file={false} wide={merged} view={view === "src" ? "out" : view} onView={setView} />
        </PaneShell>
    )
}

/**
 * File detail: issue navigation for the file, destination (move to another table, go to the table detail), encoding, CRS, per-file read settings and SQL (merged table),
 * and below it the file's output table and map and the source data. input: the input shown (this file)
 */
const FilePane = ({ s, group, input }: { s: ImportState, group: ListGroup | null, input: string | null }) => {
    const L = useImportLocale()
    const P = L.steps.panel
    const form = s.form!
    const issues = input ? s.tableIssues.ofFile(input) : s.tableIssues.issues.filter(i => i.owner === "file")
    const nav = usePaneNav(s, issues, group, fieldOf)
    const [view, setView] = useState<View>("out")
    const [readsOpen, setReadsOpen] = useState(false)
    const merged = (group?.rows.filter(x => x.row.checked).length ?? 1) > 1
    const fileIssue = encodingIssueOf(s, input)
    const canRead = !!group && (group.rows.length > 1) && InputReadKeysOf(form.format).some(k => k !== "encoding")
    const label = input ? s.multiInputs?.inputs.find(i => i.name === input)?.label ?? input : ""
    const sections: Section[] = [
        ...group && input ? [{
            key: "dest", title: P.dest, node: (
                <FieldBox name="dest">
                    <FileDest s={s} group={group} input={input} merged={merged} />
                </FieldBox>
            ),
        }] : [],
        ...fileIssue ? [{
            key: "encoding", title: P.encoding, node: (
                <FieldBox name="encoding">
                    <Row title={P.encoding}>
                        <Box sx={{ width: "100%" }}><EncodingFix s={s} issue={fileIssue} files={[fileIssue]} bare /></Box>
                    </Row>
                </FieldBox>
            ),
        }] : [],
        ...!form.reference && form.geometry.mode !== "none" ? [{
            key: "srid", title: P.srid, node: (
                <FieldBox name="srid">
                    <FileSrid s={s} input={input} onPick={() => setView("map")} />
                </FieldBox>
            ),
        }] : [],
        ...canRead && input ? [{
            key: "read", title: P.reads_file, node: (
                <FieldBox name="read">
                    <Row title={P.reads_file}>
                        <Button size="small" onClick={() => setReadsOpen(true)}>{P.reads_open}</Button>
                    </Row>
                </FieldBox>
            ),
        }] : [],
        ...merged && group && input ? [{
            key: "sql", title: P.sql_file, node: (
                <FieldBox name="sql">
                    <SqlFileHead title={P.sql_file} />
                    <ColumnMapping s={s} input={input} group={group} />
                </FieldBox>
            ),
        }] : [],
    ]
    return (
        <PaneShell s={s} issues={issues} nav={nav} sections={[...sections, ...viewSections(s, input, true, false, P)]}>
            {sections.map(x => <Fragment key={x.key}>{x.node}</Fragment>)}
            <Views s={s} input={input} file wide={false} view={view === "dest" ? "out" : view} onView={setView} />
            {readsOpen && input && <InputReadsDialog s={s} input={input} label={label} onClose={() => setReadsOpen(false)} />}
        </PaneShell>
    )
}

/** Heading of the per-file SQL (not shown on a narrow screen because it equals the page heading) */
const SqlFileHead = ({ title }: { title: string }) => {
    const { narrow } = useContext(NarrowContext)
    if (narrow) { return null }
    return (
        <Box sx={{ px: 2, pt: 1.5 }}>
            <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary" }}>{title}</Typography>
        </Box>
    )
}

/** Material for the encoding field of a file that has an encoding sample (only files whose encoding was seen in preread) */
const encodingIssueOf = (s: ImportState, input: string | null) => {
    const p = input ? s.preread?.inputs.find(i => i.input === input) ?? null : null
    return p?.facts?.encoding ? CollectFileIssues([p], s.fileFixOf).files[0] ?? null : null
}

/** Destination in the file detail: the file's destination (move to another table; split into a new table when merged) and a link to the table detail */
const FileDest = ({ s, group, input, merged }: { s: ImportState, group: ListGroup, input: string, merged: boolean }) => {
    const L = useImportLocale()
    const P = L.steps.panel
    const D = L.steps.detail
    return (
        <Row title={P.dest}>
            <Stack direction="row" sx={{ gap: 1.5, alignItems: "center", flexWrap: "wrap" }}>
                <TextField
                    select
                    size="small"
                    value={group.key}
                    onChange={e => s.moveInput(input, e.target.value === "\u0000new" ? null : e.target.value)}
                    slotProps={{ htmlInput: { "aria-label": P.move } }}
                    sx={{ minWidth: 220 }}
                >
                    {s.listGroups.filter(g => g.rows.some(r => r.row.checked) || g.key === group.key).map(g => <MenuItem key={g.key} value={g.key} dense sx={{ fontFamily: "monospace" }}>{g.table ? `${g.schema}.${g.table}` : D.no_name}</MenuItem>)}
                    {merged && <MenuItem value={"\u0000new"} dense>{P.move_new}</MenuItem>}
                </TextField>
                <Link component="button" variant="body2" onClick={() => s.selectTable(group.key)}>{P.open_table}<Go /></Link>
            </Stack>
        </Row>
    )
}

/** CRS in the file detail: the candidates while they are shown, otherwise the file's CRS and "More..." (map dialog) */
const FileSrid = ({ s, input, onPick }: { s: ImportState, input: string | null, onPick: () => void }) => {
    const L = useImportLocale()
    const P = L.steps.panel
    if (s.assist.candidates) { return <SridChoice s={s} input={input} onPick={onPick} /> }
    const srid = ParseSrid(s.form!.geometry.srid) ?? s.fileSrid.srid
    return (
        <Row title={P.srid}>
            <Stack direction="row" sx={{ gap: 1, alignItems: "center", flexWrap: "wrap" }}>
                <Typography variant="body2">{srid ? SridLabel(L, srid) : "—"}</Typography>
                <Chip clickable size="small" variant="outlined" onClick={() => s.openMap()} label={P.srid_more} />
            </Stack>
        </Row>
    )
}

/** Estimated row count of an existing table (pg_class.reltuples; null when unknown) */
const existingRowsOf = (s: ImportState, g: Pick<ListGroup, "schema" | "table">) =>
    (n => n === null || n === undefined ? null : Math.max(0, Math.round(n)))(s.tables.data?.find(t => t.table_schema === g.schema && t.table_name === g.table)?.reltuples)

/** Issue navigation: one issue shows only its text and ">"; two or more show the red/yellow counts, prev/next arrows and the current issue text (press for the list). Pressing jumps to the field in that tab and blinks. Hidden with 0 issues. */
const IssueNav = ({ issues, cur, text, onJump }: { issues: TableIssue[], cur: number, text: (i: TableIssue) => string, onJump: (k: number) => void }) => {
    const P = useImportLocale().steps.panel
    const [menu, setMenu] = useState<HTMLElement | null>(null)
    if (!issues.length) { return null }
    const stops = issues.filter(i => i.level === "stop").length
    const warns = issues.length - stops
    const level = stops ? "stop" : "warn"
    const i = issues[cur]
    const lineSx = (x: TableIssue) => ({ fontWeight: 700, color: x.level === "stop" ? "error.main" : "warning.dark", textAlign: "left", minWidth: 0, overflowWrap: "anywhere", whiteSpace: "pre-line" }) as const
    const line = (x: TableIssue) => <Typography variant="body2" component="span" sx={lineSx(x)}>{text(x)}<Go /></Typography>
    // Current issue text (a long list of column names is cut to 2 lines with "show all"; the list menu shows the full text)
    const current = (wrap: (t: ReactNode, toggle: ReactNode) => ReactNode, boxSx: { flex?: number, maxWidth?: string }) => (
        <ClampText variant="body2" component="span" sx={lineSx(i)} wrap={wrap} boxSx={boxSx}>{text(i)}<Go /></ClampText>
    )
    return (
        <Box style={styles.nav} sx={theme => ({ bgcolor: issueBg(level, 0.12)(theme), flexShrink: 0 })}>
            {stops > 0 && <CountBadge n={stops} color="error" />}
            {warns > 0 && <CountBadge n={warns} color="warning" />}
            {issues.length === 1 ? (
                current((t, toggle) => <ButtonBase component="div" onClick={() => onJump(0)} sx={{ flexDirection: "column", alignItems: "flex-start", borderRadius: 1, px: 0.5 }}>{t}{toggle}</ButtonBase>, { flex: 1 })
            ) : (
                <>
                    <Box sx={{ flex: 1 }} />
                    <Button size="small" color="inherit" onClick={() => onJump((cur - 1 + issues.length) % issues.length)} aria-label={P.prev} sx={{ minWidth: 0, px: 1 }}>‹</Button>
                    <Button size="small" color="inherit" onClick={() => onJump((cur + 1) % issues.length)} aria-label={P.next} sx={{ minWidth: 0, px: 1 }}>›</Button>
                    {current((t, toggle) => (
                        <ButtonBase component="div" onClick={e => setMenu(e.currentTarget)} sx={{ flexDirection: "column", alignItems: "flex-start", borderRadius: 1, px: 0.5 }} aria-haspopup="menu">
                            <Box sx={{ display: "flex", alignItems: "center", minWidth: 0 }}>{t}<Box component="span" sx={{ fontSize: "0.75rem", color: "text.secondary" }}>▾</Box></Box>
                            {toggle}
                        </ButtonBase>
                    ), { maxWidth: "60%" })}
                    <Menu anchorEl={menu} open={!!menu} onClose={() => setMenu(null)} slotProps={{ paper: { sx: { maxWidth: 480 } } }}>
                        {issues.map((x, k) => (
                            <ListItemButton key={k} dense selected={k === cur} onClick={() => { setMenu(null); onJump(k) }} sx={{ gap: 1 }}>
                                <CountBadge n={k + 1} color={x.level === "stop" ? "error" : "warning"} small />
                                {line(x)}
                            </ListItemButton>
                        ))}
                    </Menu>
                </>
            )}
        </Box>
    )
}

/** Table that failed to import (when coming back from step 4): the reason (PG message), as a hint for fixing it */
const LastFailed = ({ s, tableId, hasStop }: { s: ImportState, tableId: string, hasStop: boolean }) => {
    const L = useImportLocale()
    const D = L.steps.detail
    const last = s.resultOf(tableId)
    if (last?.state !== "failed") { return null }
    // If it failed validation before sending (no job), the reason is the same as the red text above, so it is not shown twice
    if (!last.result.importId && hasStop) { return null }
    const record = last.record
    return (
        <Alert severity="error" sx={{ py: 0, mx: 2, mt: 1 }}>
            <Typography variant="caption" component="div" sx={{ whiteSpace: "pre-line" }}>
                {D.retry.last_failed.replace("{reason}", !last.result.importId ? last.result.error ?? "" : record?.status === "canceled" ? L.job.canceled : ImportErrorText(L, record?.error?.reason, record?.plan))}
            </Typography>
            {record?.error?.message && <Typography variant="caption" component="div" sx={{ fontFamily: "monospace", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{record.error.message}</Typography>}
        </Alert>
    )
}

/** What is passed to the AI assist button (reasons are only those to ask for in that tab; no button without them) */
const useAiProps = (s: ImportState, reasons: AiAssistProps["reasons"]): AiAssistProps | null => {
    const { form, preview, result, options } = s
    if (!form || !preview || !result || !options) { return null }
    return {
        ai: s.targets.data?.ai, reasons: s.assistReasons.filter(r => reasons.includes(r)), preview, options, form, result, rawRows: s.rawRows, onApply: s.applyAssist,
        scope: s.listMode ? s.active?.key : undefined, keepLabels: s.keepLabels, fixedNames: s.fixedNames,
    }
}

// ---------------------------------------------------------------- Basics tab

/** Destination field (list; can also be changed in the detail): type "schema.table" and press Enter, or leave the field, to decide (same renameDest as the destination box); or pick in the dialog */
const DestField = ({ s, group, onDestDialog }: { s: ImportState, group: ListGroup, onDestDialog?: (tableId: string, scenario?: string) => void }) => {
    const P = useImportLocale().steps.panel
    const value = `${group.schema}.${group.table}`
    const [draft, setDraft] = useState(value)
    const [prev, setPrev] = useState(value)
    if (prev !== value) { setPrev(value); setDraft(value) }
    const options = _.uniq([
        ...[...s.targets.data?.schemas ?? [], ...s.externalSchemas, ...s.newSchemas].map(x => `${x}.`),
        ...s.existingTables.map(t => `${t.schema}.${t.table}`),
    ])
    const commit = (v: string) => { if (v.trim() && v.trim() !== value) { s.renameDest(group.key, v.trim()) } }
    return (
        <Stack direction="row" sx={{ gap: 1, alignItems: "center", width: "100%" }}>
            <Autocomplete
                freeSolo
                size="small"
                options={options}
                inputValue={draft}
                onInputChange={(_e, v, reason) => { if (reason !== "reset") { setDraft(v) } }}
                onChange={(_e, v) => { if (typeof v === "string" && !v.endsWith(".")) { setDraft(v); commit(v) } }}
                sx={{ flex: 1, minWidth: 0 }}
                renderInput={params => (
                    <TextField
                        {...params}
                        onBlur={() => commit(draft)}
                        onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setDraft(value) } }}
                        slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, "aria-label": P.dest, style: { fontFamily: "monospace", fontWeight: 700 } } }}
                    />
                )}
            />
            {onDestDialog && <Button size="small" variant="outlined" onClick={() => onDestDialog(group.key)} sx={{ flexShrink: 0 }}>{P.pick}</Button>}
        </Stack>
    )
}

/** Name for a new table (name_1, name_2, ...; unused by existing tables and other destinations) */
const freeNameOf = (s: ImportState, schema: string, table: string) => {
    const used = new Set([
        ...(s.tables.data ?? []).filter(t => t.table_schema === schema).map(t => t.table_name),
        ...s.listGroups.filter(g => g.schema === schema).map(g => g.table),
    ])
    let k = 1
    while (used.has(`${table}_${k}`)) { k++ }
    return `${table}_${k}`
}

/**
 * Write mode (list; shows a summary and a "Change" button that opens the destination picker dialog). The key field for tables that keep history is below.
 * Something that cannot be written to (a view, etc.) stays as the current write mode.
 */
const WriteSummary = ({ s, group, onDestDialog }: { s: ImportState, group: ListGroup, onDestDialog?: (tableId: string, scenario?: string) => void }) => {
    const L = useImportLocale()
    const P = L.steps.panel
    const ex = s.target?.existing ?? null
    const g = group.group
    if (ex && !ex.imported && !ex.external) { return <WriteModeItem s={s} /> }
    const rows = existingRowsOf(s, group)
    const approx = rows !== null ? rows.toLocaleString() : "?"
    const external = ex?.external && g ? ExternalWriteOf(g.dest === "new" ? null : g.dest, g.conflictKey) : null
    const text = !ex ? P.new_table
        : g?.problem === "exists" || group.dest === "new" ? FormatText(P.existing_choose, { rows: approx })
            : FormatText(P.existing, { rows: approx, mode: external && external !== "error" ? L.sync.external.writes[external] : P.modes[group.dest === "replace" ? "replace" : "append"] })
    return (
        <Row title={P.mode}>
            <Typography variant="body2">
                {text}
                {ex && onDestDialog && (
                    <Link component="button" variant="body2" onClick={() => onDestDialog(group.key, group.table)} sx={{ ml: 1, verticalAlign: "baseline" }}>
                        {g?.problem === "exists" || group.dest === "new" ? P.choose : P.change}
                    </Link>
                )}
            </Typography>
            <TableKeysField s={s} />
        </Row>
    )
}

/** Ways out for columns that cannot be emptied: below the write mode, "Replace instead", "Make a new table park_1" and "Fill values with SQL" */
const RequiredEscapes = ({ s, group, onSql }: { s: ImportState, group: ListGroup | null, onSql: () => void }) => {
    const P = useImportLocale().steps.panel
    const ex = s.target?.existing ?? null
    const schema = group?.schema ?? s.target?.schema ?? ""
    const table = group?.table ?? s.target?.table.trim() ?? ""
    const name = freeNameOf(s, schema, table)
    return (
        <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap", px: 2, pb: 1.5, ml: "6.25rem" }}>
            {ex?.imported && <Button size="small" variant="outlined" onClick={() => s.setTargetIfExists("replace")}>{P.escape_replace}</Button>}
            <Button size="small" variant="outlined" onClick={() => group ? s.renameDest(group.key, `${schema}.${name}`) : s.setTargetTable(name)}>{P.escape_new.replace("{table}", name)}</Button>
            <Button size="small" variant="outlined" onClick={onSql}>{P.escape_sql}</Button>
        </Stack>
    )
}

/** Summary of how the position is built (always shown in the basics tab): from an address column, from longitude/latitude columns, Japan Plane Rectangular zone 9 (guessed) converted to lon/lat, or the file's own shape. Pressing opens the position tab. */
const usePositionText = () => {
    const L = useImportLocale()
    const P = L.steps.panel.pos
    return (s: ImportState, input: string | null) => {
        const g = s.form!.geometry
        if (g.mode === "none") { return P.none }
        const quote = (xs: (string | null | undefined)[]) => xs.filter((x): x is string => !!x).map(x => L.steps.detail.column_quote.replace("{name}", x)).join(L.steps.detail.column_join)
        const how = g.mode === "native" ? null
            : P.columns.replace("{cols}", g.mode === "xy" ? quote([g.x, g.y]) : g.mode === "geocode" ? quote(g.sources ?? []) : quote([g.source]))
        const srid = ParseSrid(g.srid) ?? s.fileSrid.srid
        // Guessed: the CRS is not decided by the file (candidates are shown) and not confirmed yet
        const estimated = !!srid && !!s.assist.candidates && !(input ? s.fileFixOf(input).srid : g.sridConfirmed ? srid : null)
        const crs = srid ? (estimated ? P.estimated.replace("{name}", SridLabel(L, srid)) : SridLabel(L, srid)) : null
        const to4326 = !!srid && srid !== 4326 && (!!g.to4326 || !!s.activeGroup?.warnings.includes("to4326_auto"))
        const main = g.mode === "native" ? (estimated ? crs : P.native) : [how, ["geocode", "code_join", "grid"].includes(g.mode) ? null : estimated ? crs : null].filter(Boolean).join(L.list_separator)
        return `${main}${to4326 ? P.to4326 : ""}`
    }
}

const BasicTab = ({ s, group, input, issues, onDestDialog, onTab, onSql }: {
    s: ImportState, group: ListGroup | null, input: string | null, issues: TableIssue[],
    onDestDialog?: (tableId: string, scenario?: string) => void, onTab: (t: DetailTab) => void, onSql: () => void,
}) => {
    const L = useImportLocale()
    const P = L.steps.panel
    const positionText = usePositionText()
    const required = issues.some(i => i.code === "columns_required" && i.level === "stop")
    return (
        <>
            {/* Reference data import, reader rasters of region packs, etc. (things that change how the import is done when pressed) */}
            <HintNotices s={s} ai={false} />
            <FieldBox name="dest">
                {group ? <Row title={P.dest}><DestField s={s} group={group} onDestDialog={onDestDialog} /></Row> : <TargetHeader s={s} />}
            </FieldBox>
            <FieldBox name="mode">
                {group ? <WriteSummary s={s} group={group} onDestDialog={onDestDialog} /> : <WriteModeItem s={s} />}
                {required && <RequiredEscapes s={s} group={group} onSql={onSql} />}
            </FieldBox>
            {!s.form!.reference && (
                <Row title={P.position}>
                    <Link component="button" variant="body2" onClick={() => onTab("position")} sx={{ textAlign: "left", color: "text.primary", textDecoration: "none" }}>
                        {positionText(s, input)}<Go />
                    </Link>
                </Row>
            )}
            <TableStructureItem s={s} />
            <MergeItem s={s} />
        </>
    )
}

// ---------------------------------------------------------------- Columns tab

/** Columns: comparison with the existing table (side-by-side table and sample rows), "Add columns to the table and import" for columns the destination lacks (fit_columns; owner only), column settings, and "Translate to English (AI)" */
const ColumnsTab = ({ s, issues }: { s: ImportState, issues: TableIssue[] }) => {
    const P = useImportLocale().steps.panel
    const form = s.form!
    const ai = useAiProps(s, ["names"])
    const ex = s.target?.existing
    const canFit = !!ex?.imported && issues.some(i => i.code === "existing_excluded") && !form.fit_columns
    return (
        <>
            <FieldBox name="columns">
                <Box style={styles.section}>
                    <ColumnsCompare s={s} issues={issues} />
                    {canFit && <Button size="small" variant="outlined" onClick={() => s.update(f => ({ ...f, fit_columns: true }))} sx={{ alignSelf: "flex-start" }}>{P.fit}</Button>}
                    {ai && <AiAssistButton {...ai} label={P.ai_names} />}
                </Box>
                <ColumnPresetNotices presets={s.presets} onApplyPreset={p => s.update(f => ApplyColumnPreset(f, p))} />
                <ColumnsItem s={s} defaultOpen />
            </FieldBox>
        </>
    )
}

// ---------------------------------------------------------------- Position tab

/** CRS candidates: the guess (top candidate) is selected and can be imported as is. Pressing another candidate shows that position on the map (onPick); "Use this" confirms (pressing the guessed candidate confirms zone 9). More candidates are in the map dialog. */
const SridChoice = ({ s, input, onPick }: { s: ImportState, input: string | null, onPick: () => void }) => {
    const L = useImportLocale()
    const P = L.steps.panel
    const [touched, setTouched] = useState(false)
    const narrow = useMediaQuery((theme: Theme) => theme.breakpoints.down("sm"))
    const g = s.form!.geometry
    const candidates = s.assist.candidates
    if (!candidates || g.mode === "none") { return null }
    const xy = g.mode === "xy"
    const flipped = candidates.flipped ?? false
    const bases = (candidates.result?.ranking.ranked ?? []).filter(c => !c.variantOf && (xy || !EffectiveSwap(c, flipped))).slice(0, SRID_CHIPS)
    const estimated = bases[0] ?? null
    const srid = ParseSrid(g.srid)
    const current = bases.find(c => c.srid === srid && !EffectiveSwap(c, flipped)) ?? null
    const confirmed = input ? s.fileFixOf(input).srid : g.sridConfirmed ? srid : null
    const pick = (c: typeof bases[number]) => {
        const swap = xy && EffectiveSwap(c, flipped)
        s.update(f => ({ ...f, geometry: { ...f.geometry, srid: String(c.srid), sridConfirmed: false, ...(swap ? { x: f.geometry.y, y: f.geometry.x } : {}) } }))
        setTouched(true)
        onPick()
    }
    const keyOf = (c: typeof bases[number]) => `${c.srid}\u0000${c.swap}`
    const labelOf = (c: typeof bases[number]) => c === estimated ? P.pos.estimated.replace("{name}", SridLabel(L, c.srid)) : SridLabel(L, c.srid)
    const confirm = () => {
        if (!srid) { return }
        if (input) { s.confirmFileSrid(input, srid) } else { s.update(f => ({ ...f, geometry: { ...f.geometry, sridConfirmed: true } })) }
    }
    return (
        <Row title={P.srid}>
            {candidates.computing && <LinearProgress sx={{ width: "100%" }} />}
            <Stack direction="row" sx={{ gap: 0.75, flexWrap: narrow ? "nowrap" : "wrap", alignItems: "center", width: narrow ? "100%" : undefined }}>
                {narrow
                    ? <ChoiceSelect value={current ? keyOf(current) : null} options={bases.map(c => ({ value: keyOf(c), label: labelOf(c) }))} onChange={v => { const c = bases.find(x => keyOf(x) === v); if (c) { pick(c) } }} label={P.srid} />
                    : bases.map(c => {
                        const on = current === c
                        return (
                            <Chip
                                key={keyOf(c)}
                                clickable
                                color={on ? "primary" : "default"}
                                variant={on ? "filled" : "outlined"}
                                onClick={() => pick(c)}
                                aria-pressed={on}
                                label={labelOf(c)}
                            />
                        )
                    })}
                <Chip clickable variant="outlined" onClick={() => s.openMap()} label={P.srid_more} sx={{ flexShrink: 0 }} />
            </Stack>
            {touched && srid !== null && srid !== confirmed && (
                <Button variant="contained" size="small" onClick={confirm}>
                    {current && current === estimated ? P.srid_confirm.replace("{name}", SridLabel(L, current.srid)) : P.srid_apply}
                </Button>
            )}
        </Row>
    )
}

/** File CRS issue that is not decided (shown as a table issue; candidates are also shown in the position tab) */
const TABLE_SRID_CODES: TableIssue["code"][] = ["srid_unconfirmed", "no_srid", "probing"]

const PositionTab = ({ s, group, input, issues, onPick }: { s: ImportState, group: ListGroup | null, input: string | null, issues: TableIssue[], onPick: () => void }) => {
    const L = useImportLocale()
    const P = L.steps.panel
    const form = s.form!
    const ai = useAiProps(s, ["geometry", "srid"])
    const { narrow } = useContext(NarrowContext)
    const srids = _.uniq((group?.rows ?? []).filter(x => x.row.checked).flatMap(x => x.srid.state === "known" || (x.srid.state === "unknown" && x.srid.srid) ? [x.srid.srid as number] : []))
    const fileSrids = srids.length ? srids : s.fileSrid.srid ? [s.fileSrid.srid] : []
    const g = form.geometry
    const tableId = group?.key ?? s.dests[0]?.key
    const coarse = tableId ? s.tableIssues.ofTable(tableId).find(i => ["geocode_coarse", "geocode_coarse_all"].includes(i.code)) : undefined
    return (
        <>
            <FieldBox name="position">
                <PositionItem s={s} mixedSrids={srids} />
                {/* Clears the yellow warning for an address that only reaches the municipality */}
                {coarse && (
                    <Box sx={{ px: 2, pb: 1, ml: narrow ? 0 : "6.25rem" }}>
                        <Button size="small" variant="outlined" color="inherit" onClick={() => s.acceptGeocode(coarse.tableId)}>{P.geocode_ok}</Button>
                    </Box>
                )}
            </FieldBox>
            {/* The CRS is in the file detail. Candidates are shown here only for table issues where the file's CRS is undecided (a guess that needs confirmation, still checking, etc.) */}
            <FieldBox name="srid">
                {issues.some(i => TABLE_SRID_CODES.includes(i.code)) && <SridChoice s={s} input={input} onPick={onPick} />}
                <SridItem s={s} srids={fileSrids} />
            </FieldBox>
            {g.mode !== "none" && (
                <Row title={L.fields.geometry_column}>
                    <TextField
                        size="small"
                        value={g.column}
                        onChange={e => s.update(f => ({ ...f, geometry: { ...f.geometry, column: e.target.value } }))}
                        error={!!s.issue("geometry.column")}
                        helperText={s.issue("geometry.column")}
                        slotProps={{ htmlInput: { "aria-label": L.fields.geometry_column, style: { fontFamily: "monospace" } } }}
                    />
                </Row>
            )}
            <SplitItem s={s} />
            {ai && <Box sx={{ px: 2, pt: 1 }}><AiAssistButton {...ai} label={P.ai_suggest} /></Box>}
        </>
    )
}

// ---------------------------------------------------------------- Read settings tab

/** Read settings (table detail): reading options such as format and header. The encoding of a file with an encoding sample is in the file detail. */
const ReadTab = ({ s, input }: { s: ImportState, input: string | null }) => {
    const L = useImportLocale()
    const P = L.steps.panel
    const ai = useAiProps(s, ["layout"])
    return (
        <>
            <FieldBox name="read">
                <Box style={styles.section}>
                    <ReadSettings bare hideInputs={s.listMode} hideEncoding={!!encodingIssueOf(s, input)} form={s.form!} update={s.update} preview={s.shownResult} />
                    {s.shownReads && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.multi.reads_shown}</Typography>}
                </Box>
            </FieldBox>
            {ai && <Box sx={{ px: 2, pt: 1 }}><AiAssistButton {...ai} label={P.ai_suggest} /></Box>}
        </>
    )
}

// ---------------------------------------------------------------- Schedule tab

/** Whether to show the schedule: a URL import (not an uploaded file), not a reference, and the server can run schedules */
const SchedulableOf = (s: ImportState) => !!s.urlSource && !s.form?.reference && !!s.targets.data?.sync.enabled

/** Schedule (Sync tables): moved from above the footer bar to the end of the tabs. Hints on meaning and mechanism on top. */
const ScheduleTab = ({ s }: { s: ImportState }) => {
    const S = useImportLocale().sync
    if (!s.form || !s.targets.data) { return null }
    return (
        <FieldBox name="schedule">
            <Box style={styles.section}>
                <Hint kind="hint" id="import.schedule_about"><Box component="span" sx={{ whiteSpace: "pre-line" }}>{S.schedule_about}</Box></Hint>
                <ScheduleSettings form={s.form} update={s.update} targets={s.targets.data} list={s.listMode} whole={s.wholeSchedule} appendNoKey={s.scheduleAppendNoKey} external={!!s.dests[0]?.external} />
            </Box>
        </FieldBox>
    )
}

// ---------------------------------------------------------------- SQL tab

/** SQL (table detail): the table's SQL. The per-file SQL is in the file detail. */
const SqlTab = ({ s }: { s: ImportState }) => (
    <FieldBox name="sql">
        <Box style={styles.section}>
            <TransformSettings
                bare
                form={s.form!}
                update={s.update}
                error={s.read?.key === s.readKey ? s.read.transformError ?? null : null}
                reading={s.reading}
            />
        </Box>
    </FieldBox>
)

/** SQL identifier (quoted with "") */
const quoteIdent = (name: string) => `"${name.replaceAll("\"", "\"\"")}"`

/**
 * Per-file SQL: matches this file's columns to the columns of the other files of the same table (from preread). The mapping chosen in cells can be written out as SQL,
 * and the SQL is kept as the file's read settings (transform in source.input_reads).
 */
const ColumnMapping = ({ s, input, group }: { s: ImportState, input: string, group: ListGroup }) => {
    const L = useImportLocale()
    const D = L.steps.detail
    const shown = s.previewing === input
    const facts = s.prereadFactsOf(input)?.columns ?? (shown ? s.shownResult?.columns.map(c => ({ name: c.name, type: c.geometry ? "GEOMETRY" : c.duckType })) ?? [] : [])
    const isGeometry = (c: { type: string }) => /^GEOMETRY/i.test(c.type)
    const columns = facts.filter(c => !isGeometry(c)).map(c => c.name)
    // The file's geometry column passes through as is
    const geometryColumns = facts.filter(isGeometry).map(c => c.name)
    const row = group.rows.find(x => x.row.input === input)?.row
    const [sql, setSql] = useState(row?.reads?.transform ?? "")
    const others = group.rows.filter(x => x.row.input !== input && x.row.checked)
    // Table columns: columns of the other files (known from preread; in heading order)
    const target = _.uniq(others.flatMap(x => s.prereadFactsOf(x.row.input)?.columns.filter(c => !isGeometry(c)).map(c => c.name) ?? []))
    // This file's column -> table column name (free input; candidates are the other files' columns). Default is the column with the same name (case-insensitive), or the name as is.
    const [map, setMap] = useState<Record<string, string>>(() => Object.fromEntries(columns.map(c => [c, target.find(t => t.toLowerCase() === c.toLowerCase()) ?? c])))
    const [trying, setTrying] = useState(false)
    const [tried, setTried] = useState<{ columns: string[], rows: (string | null)[][] } | { error: string } | null>(null)
    const lower = (xs: string[]) => new Set(xs.map(x => x.toLowerCase()))
    const mine = lower(columns)
    const theirs = lower(target)
    const differ = [...columns.filter(c => !theirs.has(c.toLowerCase())), ...target.filter(t => !mine.has(t.toLowerCase()))]
    // Emptied columns are not included. Columns whose name is unchanged get no AS.
    const generate = () => setSql(`SELECT\n${[
        ...columns.flatMap(c => (t => !t ? [] : [t === c ? `  ${quoteIdent(c)}` : `  ${quoteIdent(c)} AS ${quoteIdent(t)}`])((map[c] ?? c).trim())),
        ...geometryColumns.map(c => `  ${quoteIdent(c)}`),
    ].join(",\n")}\nFROM source`)
    const applied = row?.reads?.transform ?? ""
    const tryRead = () => {
        setTrying(true)
        s.tryFileSql(input, sql)
            .then(r => setTried({ columns: r.columns.map(c => c.name), rows: r.rows }))
            .catch(e => setTried({ error: String((e as Error)?.message ?? e) }))
            .finally(() => setTrying(false))
    }
    const apply = (value: string) => {
        const rest = _.omit(row?.reads ?? {}, ["transform"])
        s.setInputReads(input, value.trim() ? { ...rest, transform: value } : rest)
    }
    return (
        <Box style={styles.section}>
            {differ.length > 0 && columns.length > 0 && target.length > 0 && <Alert severity="warning" sx={{ py: 0 }}><ClampText variant="body2" sx={{ whiteSpace: "pre-line" }}>{D.file.mapping_mismatch.replace("{names}", differ.join(L.steps.fix.list_join))}</ClampText></Alert>}
            {columns.length > 0 && target.length > 0 && (
                <Box sx={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 0.75, alignItems: "center" }}>
                    <Typography variant="caption" sx={{ fontWeight: 700 }}>{D.file.mapping_source}</Typography>
                    <Typography variant="caption" sx={{ fontWeight: 700 }}>{D.file.mapping_target}</Typography>
                    {columns.map(c => (
                        <Box key={c} sx={{ display: "contents" }}>
                            <Typography variant="body2" sx={{ fontFamily: "monospace", overflowWrap: "anywhere" }}>{c}</Typography>
                            <Autocomplete
                                freeSolo
                                size="small"
                                options={target}
                                inputValue={map[c] ?? c}
                                onInputChange={(_e, v) => setMap(m => ({ ...m, [c]: v }))}
                                renderInput={params => <TextField {...params} placeholder={D.file.mapping_skip} slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, "aria-label": c, style: { fontFamily: "monospace" } } }} />}
                            />
                        </Box>
                    ))}
                </Box>
            )}
            {columns.length > 0 && target.length > 0 && <Box><Button size="small" onClick={generate}>{D.file.mapping_generate}</Button></Box>}
            <TextField
                multiline
                minRows={4}
                value={sql}
                onChange={e => setSql(e.target.value)}
                placeholder="SELECT * FROM source"
                slotProps={{ htmlInput: { "aria-label": L.steps.panel.sql_file, style: { fontFamily: "monospace", fontSize: "0.8125rem" }, spellCheck: false } }}
            />
            <Stack direction="row" sx={{ gap: 1, alignItems: "center", flexWrap: "wrap" }}>
                <Button size="small" disabled={!sql.trim() || trying} onClick={tryRead}>{D.file.mapping_try}</Button>
                <Button size="small" variant="contained" disabled={sql === applied} onClick={() => apply(sql)}>{D.file.mapping_apply}</Button>
                {applied && <Button size="small" onClick={() => { setSql(""); apply("") }}>{D.file.mapping_clear}</Button>}
            </Stack>
            {trying && <LinearProgress />}
            {tried && "error" in tried && <Alert severity="warning" sx={{ py: 0 }}>{D.file.mapping_try_failed.replace("{message}", tried.error)}</Alert>}
            {tried && "rows" in tried && (
                <TableContainer sx={{ maxHeight: 240, border: 1, borderColor: "divider", borderRadius: 1 }}>
                    <Table size="small" stickyHeader aria-label={D.file.mapping_try}>
                        <TableHead><TableRow>{tried.columns.map(c => <TableCell key={c} sx={{ fontFamily: "monospace", whiteSpace: "nowrap" }}>{c}</TableCell>)}</TableRow></TableHead>
                        <TableBody>
                            {tried.rows.map((r, i) => (
                                <TableRow key={i}>{r.map((v, j) => <TableCell key={j} sx={{ whiteSpace: "nowrap", color: v === null ? "text.disabled" : undefined }}>{v ?? "NULL"}</TableCell>)}</TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </TableContainer>
            )}
        </Box>
    )
}

// ---------------------------------------------------------------- Bottom tabs: output table, map, source data

/**
 * Bottom tabs: output table and output map (the position placed with the CRS of the candidate pressed in the position tab). In the table detail of a merged table (wide), the whole table
 * (the first rows loaded into DuckDB by preread). In the file detail (file): the file's output and the source data (the preread sample read with the chosen encoding).
 * In the table detail when appending to or replacing an existing table: the "existing table" tab (its first rows).
 */
const Views = ({ s, input, file, wide: merged, view, onView, only }: { s: ImportState, input: string | null, file: boolean, wide: boolean, view: View, onView: (v: View) => void, only?: boolean }) => {
    const L = useImportLocale()
    const P = L.steps.panel
    const theme = useTheme()
    const facts = input ? s.prereadFactsOf(input) : null
    const encoding = (input ? s.fileFixOf(input).encoding : null) ?? facts?.encoding?.encoding ?? "utf-8"
    const sample = view === "src" && facts ? PrereadSampleOf(facts, encoding, SOURCE_ROWS) : null
    // Output table and map of a merged table cover the whole table (first rows loaded into DuckDB by preread). Read only while they are viewed.
    const wide = merged && s.tableWideView.wide
    // Only when appending to or replacing an existing table, the "existing table" tab is shown (otherwise falls back to the output table)
    const writesExisting = !file && WritesExistingOf(s)
    const shown = view === "dest" && !writesExisting ? "out" : view
    const dest = useDestSample(s, shown === "dest", shown === "dest")
    const { setView } = s.tableWideView
    useEffect(() => {
        setView(wide && (shown === "out" || shown === "map") ? shown : null)
        return () => setView(null)
    }, [wide, shown, setView])
    const others = wide && shown === "map" ? s.tableWideView.others : null
    return (
        <Box style={styles.views}>
            {!only && <Tabs value={shown} onChange={(_e, v: View) => onView(v)} variant="scrollable" sx={{ minHeight: 36, borderBottom: 1, borderColor: "divider", "& .MuiTab-root": { minHeight: 36, textTransform: "none", fontSize: "0.8125rem" } }}>
                <Tab value="out" label={wide ? P.views.out_table : P.views.out} />
                <Tab value="map" label={wide ? P.views.map_table : P.views.map} />
                {file && <Tab value="src" label={P.views.src} />}
                {writesExisting && <Tab value="dest" label={P.views.dest} />}
            </Tabs>}
            {/* only: a page with just one item on a narrow screen (no tabs, taller) */}
            <Box style={only ? styles.viewPage : styles.view} sx={{ border: 1, borderTop: only ? 1 : 0, borderColor: "divider" }}>
                {shown === "out" && (wide ? <TableWideGrid s={s} /> : <PreviewGrid s={s} />)}
                {shown === "map" && (
                    <ImportMap
                        preview={s.preview}
                        features={s.assist.features}
                        ghosts={s.ghosts}
                        // Whole table: other files in the same color (pressing does not show attributes)
                        others={others?.fc}
                        othersColor={others ? theme.palette.primary.main : undefined}
                        fitAll={!!others}
                        notices={s.notices}
                        loading={s.reading || s.assist.featuresLoading || !!others?.loading}
                        fitKey={input ?? undefined}
                    />
                )}
                {shown === "dest" && (dest.error
                    ? <Typography variant="body2" sx={{ color: "text.secondary", p: 2 }}>{L.steps.detail.compare.dest_rows_error}</Typography>
                    : (
                        <Box sx={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }}>
                            {!dest.loaded && <LinearProgress />}
                            <QueryGrid columns={dest.columns} rows={dest.rows} resetKey={dest.uid ?? ""} />
                        </Box>
                    ))}
                {shown === "src" && (sample
                    ? <Box sx={{ height: "100%", overflow: "auto" }}><SampleGrid columns={sample.columns} rows={sample.rows} /></Box>
                    : <Typography variant="body2" sx={{ color: "text.secondary", p: 2 }}>{P.src_none}</Typography>)}
            </Box>
        </Box>
    )
}

// ---------------------------------------------------------------- Bottom: import button (single-input file)

/** Footer bar (single-input file): back, red/yellow counts (press to go to the first red, or the first yellow if none), and the import button (can be pressed even with red issues left) */
const DetailFooter = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const D = L.steps.detail
    const P = L.steps.dest
    const { form } = s
    const { stops, warns } = s.tableIssues
    if (!form) { return null }
    // If one entry in a zip is selected, the row count of that entry (with the first data input, another file's row count could show)
    const rows = s.preread?.inputs.find(i => i.kind === "data" && (!form.entry || i.input === form.entry))?.facts?.rows ?? null
    const label = FormatText(rows !== null ? P.submit : P.submit_tables, { tables: 1, rows: rows ?? 0 })
    const count = (n: number, color: "error" | "warning", text: string, first: TableIssue) => (
        <ButtonBase onClick={() => FocusIssue(s, first)} sx={{ gap: 0.75, borderRadius: 1, px: 0.5 }}>
            <CountBadge n={n} color={color} />
            <Typography variant="body2" sx={{ fontWeight: 700, color: color === "error" ? "error.main" : "warning.dark" }}>{text}</Typography>
        </ButtonBase>
    )
    return (
        <Box sx={{ borderTop: 1, borderColor: "divider", bgcolor: "background.paper" }}>
            <SubmitStatus s={s} />
            <Box style={styles.footer}>
                {UsesSteps(s) ? <Button variant="outlined" color="inherit" onClick={() => s.goStep(s.preview && SkipsFileStep(s.preview.file) ? "drop" : "files")}>{L.steps.back}</Button> : <span />}
                <Box sx={{ display: "flex", alignItems: "center", gap: 2, flexWrap: "wrap", justifyContent: "flex-end" }}>
                    {stops.length > 0 && count(stops.length, "error", P.stops, stops[0])}
                    {warns.length > 0 && count(warns.length, "warning", P.warns, warns[0])}
                    {(s.reading || (!s.result && !s.transformErrorShown)) && !stops.length && <Typography variant="caption" sx={{ color: "text.secondary" }}>{D.footer.waiting}</Typography>}
                    <Button variant="contained" size="large" startIcon={<Icon.Import />} disabled={!s.canSubmit} onClick={s.submit} sx={{ borderRadius: 999 }} data-tour="import.submit">{label}</Button>
                </Box>
            </Box>
        </Box>
    )
}

/** Reason it could not be sent and sending progress, above the footer bar (the schedule is in a tab of the table detail). Also used in the footer bar of step 3 destination (dest_view.tsx). */
export const SubmitStatus = ({ s }: { s: ImportState }) => {
    const L = useImportLocale()
    const { form } = s
    if (!form) { return null }
    return (
        <Box sx={{ px: 2, pt: 1, display: "flex", flexDirection: "column", gap: 1 }}>
            {s.submitError && (
                <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>
                    {s.submitError.reason ? ImportErrorText(L, s.submitError.reason) : L.errors.submit_failed}
                    {s.submitError.message && <Typography variant="caption" component="div">{s.submitError.message}</Typography>}
                    {s.submitError.issues.slice(0, 6).map((i, k) => <Typography key={k} variant="caption" component="div">{ImportIssueText(L, i, form.columns)}</Typography>)}
                    <ErrorReportNumber report={s.submitError.report} hint />
                </Alert>
            )}
            {s.upload !== null && (
                <Box>
                    <LinearProgress variant="determinate" value={s.upload * 100} />
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.uploading.replace("{p}", String(Math.round(s.upload * 100)))}</Typography>
                    <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{L.upload_resume}</Typography>
                </Box>
            )}
            {s.waitingSchema && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.multi.waiting_schema}</Typography>}
        </Box>
    )
}
