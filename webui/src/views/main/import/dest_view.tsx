import { ClampText } from "@_src/components/clamp_text"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    alpha, Autocomplete, Box, Button, ButtonBase, Checkbox, Chip, FormControlLabel, IconButton, Link, Paper, TextField, Tooltip, Typography, useMediaQuery, useTheme,
} from "@mui/material"
import _ from "ansuko"
import { memo, type ReactNode, type RefObject, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { BulkActions, BulkPanel, ExcludeConfirm, type ExcludeRequest } from "./bulk"
import { CurvePath, FocusIssue, RowsOf, useIssueText } from "./dest"
import { DestDialog, type DestDialogTarget } from "./dest_dialog"
import { DetailPane, SubmitStatus } from "./detail_view"
import { Minimap } from "./minimap"
import { FileFolds, IsSelectableFile, SkipsFileStep, type TableIssue } from "./steps"
import { CountBadge, IssueBadges, SplitPath, UsesSteps } from "./steps_view"
import type { ImportState } from "./use_import_state"
import { WholeScenarioNotices } from "./user_scenarios"

// Step 3 (deciding the destination): files to import on the left, destination tables on the right.
// One row per destination (files of the same destination are grouped on the left, and the destination box is centered on the row). Lines are drawn per row (CurvePath, ResizeObserver; no drawing library is added).
// Four or more files grouped by series become one card. Issues are shown where their settings live (file box / destination box).
// Only for lists (zip, layers). A file with a single input keeps the detail of detail_view.tsx.
// Slots for other parts (one each): MinimapSlot (minimap), openDestDialog (DestDialog, the destination dialog), the contents of DetailPanel (detail panel),
// BulkSlot in BulkBar (bulk settings, bulk.tsx; its panel is BulkPanel in the same place as the detail panel)

const styles = {
    root: {
        position: "relative",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
    },
    scroller: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
    },
    band: {
        position: "sticky",
        top: 0,
        zIndex: 3,
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        flexWrap: "wrap",
        paddingBlock: "0.625rem",
        minHeight: "56px",
    },
    body: {
        display: "flex",
        gap: "1rem",
        paddingBlock: "0.75rem 2rem",
    },
    list: {
        position: "relative",
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
    },
    row: {
        position: "relative",
        display: "grid",
        alignItems: "center",
    },
    files: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        minWidth: 0,
    },
    lines: {
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        overflow: "visible",
    },
    fileBox: {
        display: "flex",
        alignItems: "flex-start",
        gap: "0.25rem",
        padding: "0.5rem 0.75rem 0.5rem 0.25rem",
        borderRadius: "12px",
        textAlign: "left",
        width: "100%",
    },
    fileMain: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        justifyContent: "flex-start",
        textAlign: "left",
        gap: "0.125rem",
        paddingTop: "0.375rem",
    },
    destBox: {
        display: "flex",
        flexDirection: "column",
        gap: "0.375rem",
        padding: "0.75rem",
        borderRadius: "12px",
        minWidth: 0,
    },
    destName: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
    issue: {
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
        width: "100%",
        justifyContent: "flex-start",
        textAlign: "left",
        padding: "0.25rem 0.5rem",
        borderRadius: "6px",
    },
    cardItem: {
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
        width: "100%",
        justifyContent: "flex-start",
        textAlign: "left",
        padding: "0.125rem 0.5rem",
        borderRadius: "6px",
    },
    off: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
        paddingTop: "0.5rem",
    },
    footer: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.75rem",
        flexWrap: "wrap",
        padding: "0.75rem 1.5rem",
    },
    panel: {
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        zIndex: 5,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
    },
    panelHead: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.5rem 0.75rem 0.5rem 1rem",
    },
} satisfies StyleSet

/** Width below which it becomes one column, with no lines and no destination box */
const NARROW_QUERY = "(max-width: 760px)"
/** Widths of the left, middle (lines) and right columns */
const COLUMNS = "minmax(240px, 380px) minmax(72px, 1fr) minmax(300px, 460px)"
/** Number of files grouped by series at which they become one card (with 3 or fewer files to import, a normal row) */
const SERIES_CARD_MIN = 4
/** Number of destinations from which "Only those with issues" is shown */
const ONLY_ISSUES_MIN = 8
/** Approximate height of a row that is not drawn (content-visibility: auto, so that hundreds of rows do not draw off-screen) */
const ROW_INTRINSIC = "auto 96px"

type ListGroup = ImportState["listGroups"][number]


/** One box on the left: a file, or a series card (inputs are those to import, off are those excluded) */
type DestItem = { kind: "file", key: string, input: string } | { kind: "card", key: string, inputs: string[], off: string[], name: string, sameName: boolean }

/** One row per destination */
interface DestRow {
    key: string
    group: ListGroup
    items: DestItem[]
        /** Files to import */
    inputs: string[]
}

/**
  * Rows per destination (a destination with no file to import is not shown) and excluded files outside cards. foldOf: input -> series (GroupImportSeries, same as step 2).
  * If the same series of the same destination has SERIES_CARD_MIN or more files, it is a card (excluded ones are inside the card). Excluded files that cannot be imported (e.g. a description .txt; canImport) are not shown
 */
const destRowsOf = (groups: ListGroup[], foldOf: Map<string, { key: string, label: string | null }>, canImport: (input: string) => boolean) => {
    const rows: DestRow[] = []
    const off: string[] = []
    for (const g of groups) {
        const checked = g.rows.filter(x => x.row.checked).map(x => x.row.input)
        const unchecked = g.rows.filter(x => !x.row.checked && canImport(x.row.input)).map(x => x.row.input)
        const byFold = _.groupBy(checked, i => foldOf.get(i)?.key ?? `\u0000${i}`)
        const carded = new Set(Object.entries(byFold).filter(([k, xs]) => !k.startsWith("\u0000") && xs.length >= SERIES_CARD_MIN).map(([k]) => k))
        off.push(...unchecked.filter(i => !carded.has(foldOf.get(i)?.key ?? "")))
        if (!checked.length) { continue }
        const items: DestItem[] = []
        const seen = new Set<string>()
        for (const input of checked) {
            const fold = foldOf.get(input)
            if (!fold || !carded.has(fold.key)) { items.push({ kind: "file", key: input, input }); continue }
            if (seen.has(fold.key)) { continue }
            seen.add(fold.key)
            const inputs = byFold[fold.key]
            const names = _.uniq(inputs.map(i => SplitPath(i).name))
            items.push({
                kind: "card", key: `${g.key}\u0000${fold.key}`, inputs, off: unchecked.filter(i => foldOf.get(i)?.key === fold.key),
                name: names.length === 1 ? names[0] : fold.label ?? names[0], sameName: names.length === 1,
            })
        }
        rows.push({ key: g.key, group: g, items, inputs: checked })
    }
    return { rows, off }
}

/** Name of a destination (with schema) */
const qualified = (g: ListGroup) => `${g.schema}.${g.table}`

/**
  * The whole of step 3: a fixed heading bar on top (heading, "Only those with issues", bulk bar), rows per destination, and a bottom bar (red and yellow counts and the import button).
  * Pressing a file (a series is a card) opens the detail panel from the right, covering the destinations
 */
/** onAskAi: "Ask AI" for a table with issues (puts the issue text in a sentence and opens the AI side sheet; absent when AI is not available) */
export const DestView = ({ s, onAskAi }: { s: ImportState, onAskAi?: (prompt: string) => void }) => {
    const L = useImportLocale()
    const P = L.steps.dest
    const narrow = useMediaQuery(NARROW_QUERY)
    const snapshot = s.preread
    const mergeSrid = !!s.base?.geometry.to4326
    const rules = s.seriesRules?.rules ?? null
    const foldOf = useMemo(() => {
                // Folded the same way as step 2 (with the grouping rules if there are any)
        const folds = snapshot ? FileFolds(snapshot, rules?.fold ?? "series", { mergeSrid, rules }) : []
        return new Map(folds.filter(f => f.inputs.length > 1).flatMap(f => f.inputs.map(i => [i.input, { key: f.key, label: f.label }] as const)))
    }, [snapshot, mergeSrid, rules])
    const { rows, off } = useMemo(() => {
                // A zip with a preread keeps only data-format entries (layers and entries without a preread are all kept)
        const kinds = new Map(snapshot?.inputs.map(i => [i.input, i]) ?? [])
        return destRowsOf(s.listGroups, foldOf, input => !snapshot || (k => !k || IsSelectableFile(k))(kinds.get(input)))
    }, [s.listGroups, foldOf, snapshot])
    const [onlyIssues, setOnlyIssues] = useState(false)
    const [picked, setPicked] = useState<string[]>([])
        // The last one opened (the selection frame stays after the panel closes; tables too) and whether it was opened as a series card (do not show "Exclude from import")
    const [lastOpen, setLastOpen] = useState<{ kind: "table" | "file", id: string } | null>(null)
    const [panelCard, setPanelCard] = useState<string | null>(null)
    const issues = s.tableIssues
    const sel = s.detailSel
    if (sel && (sel.kind !== lastOpen?.kind || sel.id !== lastOpen.id)) { setLastOpen(sel) }
    const hasIssue = (r: DestRow) => issues.ofTable(r.key).length > 0 || r.inputs.some(i => issues.ofFile(i).length > 0) || !!r.group.owner.shadows
    const filtering = onlyIssues && rows.length >= ONLY_ISSUES_MIN
    const shown = filtering ? rows.filter(hasIssue) : rows
    const items = rows.flatMap(r => r.items)
    const pickedFiles = items.filter(i => picked.includes(i.key)).flatMap(i => i.kind === "file" ? [i.input] : i.inputs)
        // Bulk settings panel (closed when a file detail is opened or the selection is cleared; the user can choose again while it is open)
    const [bulkOpen, setBulkOpen] = useState(false)
        // Confirmation for "Exclude from import" and "Undo" (bulk bar, detail panel)
    const [excluding, setExcluding] = useState<ExcludeRequest | null>(null)
    const exclude = (inputs: string[], done?: () => void) => { if (inputs.length) { setExcluding({ inputs, done }) } }
    if (bulkOpen && (sel || !pickedFiles.length)) { setBulkOpen(false) }
        // Rows are memoized (checking or filtering does not redraw every row). s changes only when the parent redraws
    const { selectFile, selectTable } = s
    const openFile = useCallback((input: string) => { setPanelCard(null); selectFile(input) }, [selectFile])
        // Pressing the destination box: detail of the table
    const openTable = useCallback((key: string) => { setPanelCard(null); selectTable(key) }, [selectTable])
    const openItem = useCallback((item: DestItem) => {
        if (item.kind === "file") { openFile(item.input); return }
        setPanelCard(item.key)
        selectFile(item.inputs[0])
    }, [openFile, selectFile])
        // Destination dialog (dest_dialog.tsx). scenario is the "park" of "put into park"
    const [destDialog, setDestDialog] = useState<DestDialogTarget | null>(null)
    const openDestDialog = useCallback((tableId: string, scenario?: string) => setDestDialog({ tableId, scenario }), [])
    const togglePick = useCallback((key: string, on: boolean) => setPicked(p => on ? _.uniq([...p, key]) : p.filter(k => k !== key)), [])
    const pickedSet = new Set(picked)
    const scrollerRef = useRef<HTMLDivElement>(null)
    return (
        <Box style={styles.root}>
            <Box ref={scrollerRef} style={styles.scroller}>
                <Box style={styles.band} sx={{ px: narrow ? 2 : 3, bgcolor: "background.default", borderBottom: 1, borderColor: "divider", boxShadow: "0 2px 4px rgba(0,0,0,0.06)" }}>
                    <Typography variant="h6">{P.title}</Typography>
                    {rows.length >= ONLY_ISSUES_MIN && (
                        <FormControlLabel
                            sx={{ m: 0, pr: 1.5, border: 1, borderColor: "divider", borderRadius: 999, bgcolor: "background.paper" }}
                            control={<Checkbox size="small" checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)} />}
                            label={<Typography variant="body2">{P.only_issues}</Typography>}
                        />
                    )}
                    <Box sx={{ flex: 1 }} />
                    <BulkBar
                        count={pickedFiles.length}
                        onOpen={pickedFiles.length === 1 ? () => { const item = items.find(i => i.key === picked[0]); if (item) { openItem(item) } } : null}
                        onClear={() => setPicked([])}
                        slot={pickedFiles.length > 0 && (
                            <BulkSlot
                                onOpen={pickedFiles.length > 1 ? () => { s.setDetailSel(null); setBulkOpen(true) } : null}
                                onRemove={() => exclude(pickedFiles, () => setPicked([]))}
                            />
                        )}
                    />
                </Box>
                {/* The body is side by side (list and bulk settings), so this goes above it */}
                <WholeScenarioNotices s={s} sx={{ px: narrow ? 2 : 3, pt: 1.5 }} />
                <Box style={styles.body} sx={{ px: narrow ? 2 : 3 }}>
                    <Box style={styles.list} role="list" aria-label={P.title}>
                        {!narrow && (
                            <Box style={styles.row} sx={{ gridTemplateColumns: COLUMNS }}>
                                <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary", pl: 0.5 }}>{P.files_head}</Typography>
                                <span />
                                <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary", pl: 0.5 }}>{P.tables_head}</Typography>
                            </Box>
                        )}
                        {narrow && <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary", pl: 0.5 }}>{P.files_head}</Typography>}
                        {shown.map(r => (
                            <DestRowView
                                key={r.key}
                                s={s}
                                row={r}
                                narrow={narrow}
                                onAskAi={onAskAi}
                                picked={r.items.filter(i => pickedSet.has(i.key)).map(i => i.key).join("\u0000")}
                                lastOpen={lastOpen?.kind === "file" && r.inputs.includes(lastOpen.id) ? lastOpen.id : null}
                                tableOpen={lastOpen?.kind === "table" && lastOpen.id === r.key}
                                onPick={togglePick}
                                onOpen={openItem}
                                onOpenFile={openFile}
                                onOpenTable={openTable}
                                onDestDialog={openDestDialog}
                            />
                        ))}
                        {shown.length < rows.length && (
                            <Typography variant="body2" sx={{ color: "text.secondary" }}>
                                {FormatText(P.rest, { n: rows.length - shown.length })}
                                <Link component="button" variant="body2" onClick={() => setOnlyIssues(false)} sx={{ ml: 2, verticalAlign: "baseline" }}>{P.show_all}</Link>
                            </Typography>
                        )}
                        {off.length > 0 && <OffList s={s} inputs={off} />}
                    </Box>
                    <MinimapSlot scroller={scrollerRef} />
                </Box>
            </Box>
            <DestFooter s={s} narrow={narrow} />
            <DestDialog s={s} target={destDialog} onClose={() => setDestDialog(null)} />
            {bulkOpen && (
                <BulkPanel s={s} inputs={pickedFiles} narrow={narrow} onClose={() => setBulkOpen(false)} onGather={tableId => setDestDialog({ tableId, inputs: pickedFiles })} />
            )}
            {sel && (
                <DetailPanel
                    s={s}
                    narrow={narrow}
                    card={panelCard}
                    onClose={() => { setPanelCard(null); s.setDetailSel(null) }}
                    onDestDialog={openDestDialog}
                    onExclude={input => exclude([input], () => { setPanelCard(null); s.setDetailSel(null) })}
                />
            )}
            <ExcludeConfirm s={s} request={excluding} onSettled={() => setExcluding(null)} />
        </Box>
    )
}

// ------------------------------------------------------------------ slots for other parts

/** Minimap (minimap.tsx). A row has data-dest-row; rows and boxes have data-level (stop / warn) */
const MinimapSlot = Minimap

/** Bulk settings and exclude from import (bulk.tsx). "Bulk settings | Exclude from import" when 2 or more files are selected */
const BulkSlot = BulkActions

/** Bulk bar in the heading bar (frame only): "Open detail" for one; "N files selected" with bulk actions and clear for 2 or more */
const BulkBar = ({ count, onOpen, onClear, slot }: { count: number, onOpen: (() => void) | null, onClear: () => void, slot: ReactNode }) => {
    const P = useImportLocale().steps.dest
    if (count === 0) { return null }
    return (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
            {onOpen
                ? <Button size="small" variant="outlined" onClick={onOpen}>{P.open_detail}</Button>
                : <Typography variant="body2" sx={{ fontWeight: 700, color: "primary.main" }}>{FormatText(P.picked, { n: count })}</Typography>}
            {slot}
            <Button size="small" onClick={onClear}>{P.clear}</Button>
        </Box>
    )
}

// ------------------------------------------------------------------ rows

interface Line { d: string, kind: "plain" | "merge" | "stop" }

/**
  * Batches measuring lines into one frame: reads the positions of all rows first and writes the lines afterwards (measuring per row made layout recalculate on every write, which took seconds with hundreds of rows).
  * Rows not drawn because of content-visibility: auto are not measured (they are measured on contentvisibilityautostatechange when they become visible)
 */
const measureQueue = new Map<HTMLElement, { read: () => Line[] | null, apply: (lines: Line[]) => void }>()
let measureFrame = 0
const scheduleMeasure = (row: HTMLElement, job: { read: () => Line[] | null, apply: (lines: Line[]) => void }) => {
    measureQueue.set(row, job)
    if (measureFrame) { return }
    measureFrame = requestAnimationFrame(() => {
        measureFrame = 0
        const jobs = [...measureQueue.entries()]
        measureQueue.clear()
        const read = jobs.map(([el, j]) => el.isConnected ? j.read() : null)
        jobs.forEach(([, j], k) => { const lines = read[k]; if (lines) { j.apply(lines) } })
    })
}

/** Redraws lines from the positions of the boxes in a row (when a row or box changes size, or a row that was not drawn becomes visible; not measured on scroll) */
const useRowLines = (rowRef: RefObject<HTMLDivElement | null>, deps: string, enabled: boolean, kind: Line["kind"]) => {
    const [lines, setLines] = useState<Line[]>([])
    useLayoutEffect(() => {
        const row = rowRef.current
        if (!row || !enabled) { setLines([]); return }
        const read = () => {
            if (row.firstElementChild?.checkVisibility?.({ contentVisibilityAuto: true }) === false) { return null }
            const base = row.getBoundingClientRect()
            const dest = row.querySelector<HTMLElement>("[data-dest-box]")?.getBoundingClientRect()
            if (!dest) { return null }
            const x2 = dest.left - base.left - 2
            const y2 = dest.top + dest.height / 2 - base.top
            return [...row.querySelectorAll<HTMLElement>("[data-file-box]")].map(el => {
                const r = el.getBoundingClientRect()
                return { d: CurvePath(r.right - base.left, r.top + r.height / 2 - base.top, x2, y2), kind }
            })
        }
        const apply = (next: Line[]) => setLines(prev => _.isEqual(prev, next) ? prev : next)
        const measure = () => scheduleMeasure(row, { read, apply })
        measure()
        const ro = new ResizeObserver(measure)
        ro.observe(row)
        row.querySelectorAll("[data-file-box], [data-dest-box]").forEach(el => ro.observe(el))
        row.addEventListener("contentvisibilityautostatechange", measure)
        return () => { ro.disconnect(); row.removeEventListener("contentvisibilityautostatechange", measure); measureQueue.delete(row) }
    }, [rowRef, deps, enabled, kind])
    return lines
}

/** One row per destination. picked: the checked boxes of this row (joined with \0 so that memo can compare them) */
const DestRowView = memo(({ s, row, narrow, picked: pickedKeys, lastOpen, tableOpen, onPick, onOpen, onOpenFile, onOpenTable, onDestDialog, onAskAi }: {
    s: ImportState, row: DestRow, narrow: boolean, picked: string, lastOpen: string | null, tableOpen: boolean,
    onPick: (key: string, on: boolean) => void, onOpen: (item: DestItem) => void, onOpenFile: (input: string) => void, onOpenTable: (key: string) => void,
    onDestDialog: (tableId: string, scenario?: string) => void, onAskAi?: (prompt: string) => void,
}) => {
    const picked = pickedKeys.split("\u0000")
    const theme = useTheme()
    const id = useId()
    const rowRef = useRef<HTMLDivElement>(null)
    const tableIssues = s.tableIssues.ofTable(row.key)
    const fileIssues = row.inputs.flatMap(i => s.tableIssues.ofFile(i))
    const stop = tableIssues.some(i => i.level === "stop")
    const merged = row.inputs.length > 1
    const kind: Line["kind"] = stop ? "stop" : merged ? "merge" : "plain"
    const lines = useRowLines(rowRef, row.items.map(i => i.key).join("\u0000"), !narrow, kind)
    const color = { plain: theme.palette.text.disabled, merge: theme.palette.primary.main, stop: theme.palette.error.main }
    const level = [...tableIssues, ...fileIssues].some(i => i.level === "stop") ? "stop" : [...tableIssues, ...fileIssues].length ? "warn" : ""
        // With one column: the destination box is not shown, so "-> public.shelter (merged)" goes in the file box and the table's issues below the row
    const inline = narrow ? <InlineDest group={row.group} merged={merged} /> : null
    const boxes = row.items.map(item => item.kind === "file"
        ? <FileBox key={item.key} s={s} input={item.input} picked={picked.includes(item.key)} selected={lastOpen === item.input} dest={inline} onPick={on => onPick(item.key, on)} onOpen={() => onOpen(item)} />
        : <CardBox key={item.key} s={s} item={item} picked={picked.includes(item.key)} selected={!!lastOpen && item.inputs.includes(lastOpen)} dest={inline} onPick={on => onPick(item.key, on)} onOpen={() => onOpen(item)} onOpenFile={onOpenFile} />)
    return (
        <Box
            ref={rowRef}
            role="listitem"
            data-dest-row={row.key}
            data-level={level}
            style={styles.row}
            sx={{ gridTemplateColumns: narrow ? "1fr" : COLUMNS, contentVisibility: "auto", containIntrinsicSize: ROW_INTRINSIC }}
        >
            <Box style={styles.files}>
                {boxes}
                {narrow && <ShadowsLine group={row.group} onDestDialog={onDestDialog} />}
                {narrow && <IssueLines s={s} issues={tableIssues} onAskAi={onAskAi} />}
            </Box>
            {!narrow && <span />}
            {!narrow && <DestBox s={s} group={row.group} merged={merged} files={row.inputs.length} issues={tableIssues} selected={tableOpen} onOpen={() => onOpenTable(row.key)} onDestDialog={onDestDialog} onAskAi={onAskAi} />}
            {!narrow && (
                <svg style={styles.lines} aria-hidden>
                    <defs>
                        <marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                            <path d="M0,0 L10,5 L0,10 z" fill={color[kind]} />
                        </marker>
                    </defs>
                    {lines.map((l, k) => (
                        <path key={k} d={l.d} fill="none" stroke={color[l.kind]} strokeWidth={l.kind === "plain" ? 1.5 : 2} strokeDasharray={l.kind === "stop" ? "6 4" : undefined} markerEnd={`url(#${id}-arrow)`} />
                    ))}
                </svg>
            )}
        </Box>
    )
})

/** Shape and count of a file ("point, 3 rows") */
const useMetaText = () => {
    const L = useImportLocale()
    return (s: ImportState, inputs: string[]) => {
        const facts = inputs.map(i => s.prereadFactsOf(i))
        const shapes = _.uniq(facts.flatMap(f => f?.shape ? [(L.multi.shapes as Record<string, string>)[f.shape] ?? f.shape] : []))
        const counts = facts.map(f => f?.rows ?? null)
        const rows = counts.every(n => n !== null) ? _.sum(counts as number[]) : null
        return [shapes.join(L.steps.fix.list_join), rows !== null ? FormatText(L.steps.dest.rows, { n: rows }) : null].filter(Boolean).join(L.list_separator)
    }
}

/** Red / yellow of a box (data-level; the minimap uses it for the mark of each box) */
const levelOf = (issues: TableIssue[]) => issues.some(i => i.level === "stop") ? "stop" : issues.length ? "warn" : ""

/** Border and background of a box (selected, checked) */
const boxSx = (picked: boolean, selected: boolean) => ({
    borderColor: selected || picked ? "primary.main" : "divider",
    borderWidth: selected ? 2 : 1,
    bgcolor: picked ? "primary.container" : "background.paper",
})

/** File box: checkbox (bulk), name, shape and count, number of file issues. Pressing opens the detail panel */
const FileBox = ({ s, input, picked, selected, dest, onPick, onOpen }: {
    s: ImportState, input: string, picked: boolean, selected: boolean, dest: ReactNode, onPick: (on: boolean) => void, onOpen: () => void,
}) => {
    const P = useImportLocale().steps.dest
    const meta = useMetaText()
    const label = s.multiInputs?.inputs.find(i => i.name === input)?.label ?? input
    const { dir, name } = SplitPath(label)
    const issues = s.tableIssues.ofFile(input)
    return (
        <Paper variant="outlined" data-file-box data-level={levelOf(issues)} style={styles.fileBox} sx={boxSx(picked, selected)}>
            <Checkbox size="small" checked={picked} onChange={e => onPick(e.target.checked)} slotProps={{ input: { "aria-label": P.check.replace("{input}", label) } }} />
            <ButtonBase style={styles.fileMain} onClick={onOpen} title={input}>
                <Typography variant="body2" sx={{ fontFamily: "monospace", overflowWrap: "anywhere" }}>
                    {dir && <Box component="span" sx={{ color: "text.secondary" }}>{dir}</Box>}
                    <Box component="span" sx={{ fontWeight: 700 }}>{name}</Box>
                </Typography>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{meta(s, [input])}</Typography>
                {dest}
            </ButtonBase>
            <Box sx={{ pt: 0.75 }}><IssueBadges issues={issues} /></Box>
        </Paper>
    )
}

/**
  * Series card: "bldg.shp x 40 files", shape and count, same names in different folders, number excluded. Files with issues are listed in rows even when folded
  * (pressing opens that file's detail), and "Show files inside" shows the rest and the excluded ones (strikethrough + restore)
 */
const CardBox = ({ s, item, picked, selected, dest, onPick, onOpen, onOpenFile }: {
    s: ImportState, item: Extract<DestItem, { kind: "card" }>, picked: boolean, selected: boolean, dest: ReactNode, onPick: (on: boolean) => void, onOpen: () => void,
    onOpenFile: (input: string) => void,
}) => {
    const L = useImportLocale()
    const P = L.steps.dest
    const meta = useMetaText()
    const [open, setOpen] = useState(false)
    const issuesOf = (input: string) => s.tableIssues.ofFile(input)
    const problems = item.inputs.filter(i => issuesOf(i).length > 0)
    const rest = item.inputs.filter(i => !problems.includes(i))
    const all = item.inputs.flatMap(issuesOf)
    const labelOf = (input: string) => s.multiInputs?.inputs.find(i => i.name === input)?.label ?? input
    const fileItem = (input: string) => (
        <ButtonBase key={input} style={styles.cardItem} sx={{ bgcolor: "surface.container", "&:hover": { bgcolor: "action.hover" } }} onClick={e => { e.stopPropagation(); onOpenFile(input) }}>
            <Typography variant="caption" sx={{ fontFamily: "monospace", flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{labelOf(input)}</Typography>
            {issuesOf(input).length > 0 && <><IssueBadges issues={issuesOf(input)} small /><Go /></>}
        </ButtonBase>
    )
    const sub = [meta(s, item.inputs), item.sameName ? P.card_same_name : null, item.off.length ? FormatText(P.card_off, { n: item.off.length }) : null].filter(Boolean).join(L.list_separator)
    return (
        <Paper variant="outlined" data-file-box data-level={levelOf(all)} style={styles.fileBox} sx={boxSx(picked, selected)}>
            <Checkbox size="small" checked={picked} onChange={e => onPick(e.target.checked)} slotProps={{ input: { "aria-label": P.check.replace("{input}", item.name) } }} />
            <Box style={styles.fileMain}>
                <ButtonBase onClick={onOpen} sx={{ display: "flex", flexDirection: "column", alignItems: "flex-start", textAlign: "left", borderRadius: 1 }}>
                    <Typography variant="body2" sx={{ fontFamily: "monospace", fontWeight: 700, overflowWrap: "anywhere" }}>{FormatText(P.card, { name: item.name, n: item.inputs.length })}</Typography>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{sub}</Typography>
                    {dest}
                </ButtonBase>
                {problems.length > 0 && <Box sx={{ display: "flex", flexDirection: "column", gap: 0.25, mt: 0.5 }}>{problems.map(fileItem)}</Box>}
                <Link component="button" variant="caption" onClick={() => setOpen(o => !o)} sx={{ alignSelf: "flex-start", mt: 0.25 }} aria-expanded={open}>{open ? P.card_close : P.card_open}</Link>
                {open && (
                    <Box sx={{ display: "flex", flexDirection: "column", gap: 0.25 }}>
                        {rest.map(fileItem)}
                        {item.off.map(input => (
                            <Box key={input} style={styles.cardItem}>
                                <Typography variant="caption" sx={{ fontFamily: "monospace", flex: 1, minWidth: 0, overflowWrap: "anywhere", textDecoration: "line-through", color: "text.secondary" }}>{labelOf(input)}</Typography>
                                <Link component="button" variant="caption" onClick={() => s.checkInput(input, true)}>{P.restore}</Link>
                            </Box>
                        ))}
                    </Box>
                )}
            </Box>
            <Box sx={{ pt: 0.75 }}><IssueBadges issues={all} /></Box>
        </Paper>
    )
}

/** The > after an issue or notice text (no border, slightly dimmer) */
const Go = () => <Box component="span" aria-hidden sx={{ opacity: 0.6, fontWeight: 700, px: 0.25 }}>›</Box>

/** Issue lines of a destination box or a one-column file box (text and > on a red or yellow background; pressing goes to the field of that issue) */
/** Issue lines of a table (pressing goes to where to fix it). With onAskAi, only one "Ask AI" per table with issues (no extra buttons; the issue text goes into the sentence) */
const IssueLines = ({ s, issues, onAskAi }: { s: ImportState, issues: TableIssue[], onAskAi?: (prompt: string) => void }) => {
    const text = useIssueText()
    const P = useImportLocale().steps.dest
    const askAi = () => {
        const g = s.listGroups.find(x => x.key === issues[0]?.tableId)
        onAskAi?.(P.ask_ai_text.replace("{table}", g ? qualified(g) : "").replace("{issues}", issues.map(i => `- ${textOf(i)}`).join("\n")))
    }
    const textOf = (issue: TableIssue) => {
                // The name of an existing table was typed by hand
        if (issue.code !== "exists") { return text(s, issue) }
        const g = s.listGroups.find(x => x.key === issue.tableId)
        const rows = s.tables.data?.find(t => t.table_schema === g?.schema && t.table_name === g?.table)?.reltuples ?? null
        return (rows !== null ? FormatText(P.exists, { rows: Math.round(rows) }) : P.exists_unknown).replace("{table}", g?.table ?? "")
    }
    return (
        <>
            {issues.map((i, k) => (
                <ClampText
                    key={k}
                    variant="caption"
                    sx={{ color: i.level === "stop" ? "error.main" : "text.primary", fontWeight: i.level === "stop" ? 700 : 400, whiteSpace: "pre-line" }}
                    boxSx={{ width: "100%" }}
                    wrap={(t, toggle) => (
                        <ButtonBase
                            component="div"
                            style={{ ...styles.issue, flexDirection: "column", alignItems: "flex-start", gap: 0 }}
                            sx={theme => ({ bgcolor: alpha(i.level === "stop" ? theme.palette.error.main : theme.palette.warning.main, 0.12), "&:hover": { bgcolor: alpha(i.level === "stop" ? theme.palette.error.main : theme.palette.warning.main, 0.2) } })}
                            onClick={() => FocusIssue(s, i)}
                        >
                            {t}
                            {toggle}
                        </ButtonBase>
                    )}
                >
                    {textOf(i)}<Go />
                </ClampText>
            ))}
            {onAskAi && issues.length > 0 && (
                <Link component="button" variant="caption" onClick={askAi} sx={{ alignSelf: "flex-start" }}>{P.ask_ai}</Link>
            )}
        </>
    )
}

/**
  * Destination field: normally underlined text such as "public.shelter"; pressing it opens a field (choose from candidates or type freely).
  * It opens with everything selected. Enter or leaving the field commits and changes the destination (not while typing); Esc cancels. Candidates are existing tables and "schema.".
  * When a "schema." candidate is chosen, the field stays open so the user can continue typing the table name
 */
const DestNameField = ({ value, label, options, onCommit }: { value: string, label: string, options: string[], onCommit: (v: string) => void }) => {
    const [editing, setEditing] = useState(false)
    const [draft, setDraft] = useState(value)
    const finish = (v: string) => {
        setEditing(false)
        if (v.trim() && v.trim() !== value) { onCommit(v.trim()) }
    }
    if (!editing) {
        return (
            <Link
                component="button"
                variant="body2"
                onClick={() => { setDraft(value); setEditing(true) }}
                aria-label={label}
                sx={{ flex: 1, minWidth: 0, textAlign: "left", fontFamily: "monospace", fontWeight: 700, color: "text.primary", textDecorationColor: "currentColor", overflowWrap: "anywhere" }}
            >
                {value}
            </Link>
        )
    }
    return (
        <Autocomplete
            freeSolo
            size="small"
            options={options}
            inputValue={draft}
            onInputChange={(_e, v) => setDraft(v)}
            onChange={(_e, v) => { if (typeof v === "string" && !v.endsWith(".")) { finish(v) } }}
            onBlur={() => finish(draft)}
            sx={{ flex: 1, minWidth: 0 }}
            renderInput={params => (
                <TextField
                    {...params}
                    autoFocus
                    onFocus={e => (e.target as HTMLInputElement).select()}
                    onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setDraft(value); setEditing(false) } }}
                    slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps.htmlInput, "aria-label": label, style: { fontFamily: "monospace" } } }}
                />
            )}
        />
    )
}

/** Avoided an existing table and used name_1: "shelter already exists; put into shelter". With one column, shown below the row */
const ShadowsLine = ({ group, onDestDialog }: { group: ListGroup, onDestDialog: (tableId: string, scenario?: string) => void }) => {
    const L = useImportLocale()
    const P = L.steps.dest
    const shadows = group.owner.shadows
    if (!shadows) { return null }
    return (
        <Typography variant="caption" sx={{ color: "warning.dark" }}>
            {P.shadows.replace("{table}", shadows)}{L.list_separator}
            <Link component="button" variant="caption" onClick={() => onDestDialog(group.key, shadows)} sx={{ verticalAlign: "baseline" }}>{P.shadows_into.replace("{table}", shadows)}</Link>
        </Typography>
    )
}

/**
  * Destination box: destination field (DestNameField), choice (destination dialog), row count (for an existing table, the write mode and about N rows),
  * "park already exists; put into park", and the table's issues. When coming back from step 5: a checkbox to import again and the previous result. Pressing opens the table's detail
 */
const DestBox = ({ s, group, merged, files, issues, selected, onOpen, onDestDialog, onAskAi }: {
    s: ImportState, group: ListGroup, merged: boolean, files: number, issues: TableIssue[], selected: boolean, onOpen: () => void, onDestDialog: (tableId: string, scenario?: string) => void,
    onAskAi?: (prompt: string) => void,
}) => {
    const L = useImportLocale()
    const P = L.steps.dest
    const D = L.steps.detail
    const stop = issues.some(i => i.level === "stop")
    const rows = RowsOf(s, group)
    const n = rows ?? "?"
    const existing = group.dest !== "new" ? s.tables.data?.find(t => t.table_schema === group.schema && t.table_name === group.table) ?? null : null
    const approx = existing?.reltuples !== null && existing?.reltuples !== undefined ? Math.round(existing.reltuples).toLocaleString() : "?"
    const sub = group.dest !== "new"
        ? FormatText(P.existing_mode, { rows: approx, mode: modeOf(P, group), n })
        : [rows !== null ? FormatText(P.rows, { n }) : null, files > 1 ? FormatText(P.merge, { n: files }) : null].filter(Boolean).join(L.list_separator)
    const retrying = s.retrySkip !== null && !!group.group
        // Field candidates: existing tables and the schemas that can be chosen ("schema.")
    const destOptions = useMemo(() => _.uniq([
        ...[...s.targets.data?.schemas ?? [], ...s.externalSchemas, ...s.newSchemas].map(x => `${x}.`),
        ...s.existingTables.map(t => `${t.schema}.${t.table}`),
    ]), [s.targets.data, s.externalSchemas, s.newSchemas, s.existingTables])
    const result = s.resultOf(group.key)
    return (
        <Paper
            variant="outlined"
            data-dest-box
            data-level={levelOf(issues)}
            style={styles.destBox}
                        // Pressing the box opens the table's detail. The field, buttons and issue lines have their own actions
            onClick={e => { if (!(e.target as HTMLElement).closest("button, a, input, textarea, [role=combobox]")) { onOpen() } }}
            sx={{ borderColor: stop ? "error.main" : merged || selected ? "primary.main" : "divider", borderWidth: stop || selected ? 2 : 1, cursor: "pointer", "&:hover": { bgcolor: "action.hover" } }}
        >
            <Box style={styles.destName}>
                {retrying && (
                    <Checkbox
                        size="small"
                        checked={!(s.retrySkip ?? []).includes(group.key)}
                        onChange={e => s.setRetryTable(group.key, e.target.checked)}
                        sx={{ p: 0.25 }}
                        slotProps={{ input: { "aria-label": D.retry.check.replace("{table}", qualified(group)) } }}
                    />
                )}
                <DestNameField value={qualified(group)} label={P.table_label.replace("{name}", qualified(group))} options={destOptions} onCommit={v => s.renameDest(group.key, v)} />
                <Button size="small" variant="outlined" onClick={() => onDestDialog(group.key)} sx={{ flexShrink: 0 }}>{P.pick}</Button>
            </Box>
            <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, flexWrap: "wrap" }}>
                {result && <Chip size="small" color={result.state === "failed" ? "error" : result.state === "succeeded" ? "success" : "default"} label={D.retry[result.state]} sx={{ height: 18, fontSize: "0.625rem" }} />}
                <ButtonBase onClick={onOpen} sx={{ borderRadius: 1, textAlign: "left" }}>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{sub}</Typography>
                </ButtonBase>
            </Box>
            <ShadowsLine group={group} onDestDialog={onDestDialog} />
            <IssueLines s={s} issues={issues} onAskAi={onAskAi} />
        </Paper>
    )
}

/** How to write to an existing table (same names as the destination dialog; update by key of an external table and update by kz_uid of a file are shown as such) */
const modeOf = (P: ReturnType<typeof useImportLocale>["steps"]["dest"], group: ListGroup) =>
    group.dest === "replace" ? P.modes.replace
        : group.group?.external && group.owner.conflictKey?.length ? P.modes.key.replace("{key}", group.owner.conflictKey.join(", "))
            : group.group?.usesUid ? P.modes.uid : P.modes.append

/** Destination in a one-column file box ("-> public.shelter (merged)") */
const InlineDest = ({ group, merged }: { group: ListGroup, merged: boolean }) => {
    const P = useImportLocale().steps.dest
    return (
        <Typography variant="caption" sx={{ color: "primary.main", fontFamily: "monospace", fontWeight: 700, overflowWrap: "anywhere" }}>
            {(merged ? P.inline_merge : P.inline).replace("{table}", qualified(group))}
        </Typography>
    )
}

/** "Files not imported (N)" under the list, and restore (those excluded inside a series card stay in the card) */
const OffList = ({ s, inputs }: { s: ImportState, inputs: string[] }) => {
    const P = useImportLocale().steps.dest
    const labelOf = (input: string) => s.multiInputs?.inputs.find(i => i.name === input)?.label ?? input
    return (
        <Box style={styles.off}>
            <Typography variant="caption" sx={{ fontWeight: 700, color: "text.secondary" }}>{P.off_list.replace("{n}", String(inputs.length))}</Typography>
            {inputs.map(input => (
                <Box key={input} sx={{ display: "flex", alignItems: "center", gap: 1.5, pl: 0.5 }}>
                    <Typography variant="body2" sx={{ fontFamily: "monospace", color: "text.secondary", textDecoration: "line-through", overflowWrap: "anywhere" }}>{labelOf(input)}</Typography>
                    <Link component="button" variant="body2" onClick={() => s.checkInput(input, true)}>{P.restore}</Link>
                </Box>
            ))}
        </Box>
    )
}

// ------------------------------------------------------------------ detail panel

/**
  * Detail panel (covers the destinations from the right). Top: name, "- Exclude from import" (confirmation dialog, undo = ExcludeConfirm; not shown in the detail of a series card), close.
  * The contents are DetailPane in detail_view.tsx (from a destination box, the table's detail; from a file box or series card, the file's detail)
 */
const DetailPanel = ({ s, narrow, card, onClose, onDestDialog, onExclude }: {
    s: ImportState, narrow: boolean, card: string | null, onClose: () => void, onDestDialog: (tableId: string, scenario?: string) => void, onExclude: (input: string) => void,
}) => {
    const P = useImportLocale().steps.dest
    const sel = s.detailSel
    if (!sel) { return null }
    const title = sel.kind === "file"
        ? s.multiInputs?.inputs.find(i => i.name === sel.id)?.label ?? sel.id
        : (g => g ? qualified(g) : "")(s.listGroups.find(g => g.key === sel.id))
    const remove = sel.kind === "file" && !card ? () => onExclude(sel.id) : null
    return (
        <Paper elevation={8} square style={styles.panel} sx={{ width: narrow ? "100%" : "min(760px, 62%)", bgcolor: "background.paper" }} role="dialog" aria-label={title}>
            <Box style={styles.panelHead} sx={{ borderBottom: 1, borderColor: "divider" }}>
                <Typography variant="subtitle1" sx={{ fontFamily: "monospace", fontWeight: 700, flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{title}</Typography>
                {remove && <Button size="small" variant="outlined" color="inherit" onClick={remove} sx={{ color: "text.secondary", borderColor: "divider", flexShrink: 0 }}>{P.remove}</Button>}
                <Tooltip title={P.close}><IconButton onClick={onClose} aria-label={P.close}><Icon.Close /></IconButton></Tooltip>
            </Box>
            <Box sx={{ flex: 1, minHeight: 0 }}>
                <DetailPane s={s} card={card} onDestDialog={onDestDialog} />
            </Box>
        </Paper>
    )
}

// ------------------------------------------------------------------ bottom bar

/**
  * Bottom bar: back on the left, red and yellow counts ("To decide", "To check"; pressing goes to the first red, or the first yellow if none), "Import N tables (M rows)" on the right.
  * The button can be pressed even when red remains. With one column: "1 Decide 3 Check" and a full-width button
 */
const DestFooter = ({ s, narrow }: { s: ImportState, narrow: boolean }) => {
    const L = useImportLocale()
    const P = L.steps.dest
    const D = L.steps.detail
    const { stops, warns } = s.tableIssues
    const retrying = s.retrySkip !== null
    const picked = s.submitDests.map(g => g.key)
    const counts = s.listGroups.filter(g => g.group && picked.includes(g.key)).map(g => RowsOf(s, g))
    const rows = counts.length && counts.every(n => n !== null) ? _.sum(counts as number[]) : null
    const values = { tables: picked.length, rows: rows ?? 0 }
    const label = FormatText(retrying ? (rows !== null ? D.footer.submit_retry : D.footer.submit_retry_tables) : rows !== null ? P.submit : P.submit_tables, values)
    const count = (n: number, color: "error" | "warning", text: string, first: TableIssue) => (
        <ButtonBase onClick={() => FocusIssue(s, first)} sx={{ gap: 0.75, borderRadius: 1, px: 0.5 }}>
            <CountBadge n={n} color={color} />
            <Typography variant="body2" sx={{ fontWeight: 700, color: color === "error" ? "error.main" : "warning.dark" }}>{text}</Typography>
        </ButtonBase>
    )
    const back = UsesSteps(s) ? <Button variant="outlined" color="inherit" onClick={() => s.goStep(s.preview && SkipsFileStep(s.preview.file) ? "drop" : "files")}>{L.steps.back}</Button> : <span />
    const issues = (
        <Box sx={{ display: "flex", alignItems: "center", gap: 2 }}>
            {stops.length > 0 && count(stops.length, "error", narrow ? P.stops_short : P.stops, stops[0])}
            {warns.length > 0 && count(warns.length, "warning", narrow ? P.warns_short : P.warns, warns[0])}
        </Box>
    )
    const submit = <Button variant="contained" size="large" disabled={!s.canSubmit} onClick={s.submit} fullWidth={narrow} sx={{ borderRadius: 999 }} data-tour="import.submit">{label}</Button>
    return (
        <Box sx={{ borderTop: 1, borderColor: "divider", bgcolor: "background.paper" }}>
            <SubmitStatus s={s} />
            {narrow ? (
                <Box sx={{ display: "flex", flexDirection: "column", gap: 1, p: 1.5 }}>
                    <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}>{back}{issues}</Box>
                    {submit}
                </Box>
            ) : (
                <Box style={styles.footer}>
                    {back}
                    <Box sx={{ display: "flex", alignItems: "center", gap: 3, flexWrap: "wrap", justifyContent: "flex-end" }}>
                        {issues}
                        {retrying && !picked.length && s.dests.length > 0 && <Typography variant="caption" sx={{ color: "text.secondary" }}>{D.retry.none}</Typography>}
                        {submit}
                    </Box>
                </Box>
            )}
        </Box>
    )
}
