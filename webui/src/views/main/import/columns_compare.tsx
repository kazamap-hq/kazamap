import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, Chip, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tabs, Typography } from "@mui/material"
import _ from "ansuko"
import { IsImportSystemSource } from "kazamap-shared/types/import"
import { useMemo, useState } from "react"
import { QueryGrid } from "../query/grid"
import type { TableIssue } from "./steps"
import { useDestSample } from "./dest"
import type { ImportState } from "./use_import_state"

// Table under the column-difference warning of step 4 that compares the columns and rows of the data being imported (source) with the destination table.
// Shown only when writing to an existing table. A toggle shows it below, with tabs for source and destination.
// Top: one row per file column and destination column side by side (rows with differences first). Bottom: tabs with sample rows
// (the first rows of the import data and of the destination table).
// Column marks come from the column names in the detail of the warnings (tableIssues in use_import_state.ts), so the check is not done again.
// A column matched to a destination column by alias takes the destination column name as its import name and gets "matched by alias", which can be turned off.

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
    },
    grid: {
        height: 220,
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
    },
    marks: {
        display: "flex",
        gap: "0.25rem",
        flexWrap: "wrap",
    },
} satisfies StyleSet

/** Length at which a default-value expression is shown (longer ones are truncated) */
const DEFAULT_SHOWN = 32

type Mark = "unknown" | "types" | "generated" | "missing" | "required" | "excluded"

/** One row of the side-by-side table (a file column and the destination column that matches its import name; either side may be missing) */
interface CompareLine {
    key: string
    source: { source: string, name: string, type: string | null, include: boolean } | null
    dest: { name: string, type: string, not_null?: boolean, default?: string | null } | null
    marks: Mark[]
}

/** Warning kind -> column mark (those on source columns and those on destination columns) */
const MARK_OF: Partial<Record<TableIssue["code"], Mark>> = {
    existing_added: "unknown",
    existing_excluded: "unknown",
    columns_unexcludable: "unknown",
    existing_types: "types",
    existing_generated: "generated",
    existing_missing: "missing",
    existing_removed: "missing",
    external_missing: "missing",
    columns_required: "required",
    columns_required_trigger: "required",
}
const SOURCE_MARKS: Mark[] = ["unknown", "types", "generated"]
/** Marks on destination columns (a type difference marks both sides; for columns whose values cannot be written, the mark comes from generated_columns on the destination) */
const DEST_MARKS: Mark[] = ["types", "missing", "required"]

const MarkChips = ({ marks }: { marks: Mark[] }) => {
    const C = useImportLocale().steps.detail.compare
    return (
        <Box style={styles.marks}>
            {marks.map(m => <Chip key={m} size="small" color={m === "excluded" ? "default" : m === "types" || m === "missing" ? "warning" : "error"} variant="outlined" label={C.marks[m]} sx={{ height: 18, fontSize: "0.6875rem" }} />)}
        </Box>
    )
}

export const ColumnsCompare = ({ s, issues }: { s: ImportState, issues: TableIssue[] }) => {
    const L = useImportLocale()
    const C = { ...L.steps.detail.compare, geom_source: L.steps.panel.geom_source }
    const [open, setOpen] = useState(false)
    const [tab, setTab] = useState<"source" | "dest">("source")
    const { uid, detail, columns: destColumns, rows: destSampled, loaded, error } = useDestSample(s, open, open && tab === "dest")
        // Column name -> mark (the detail of a warning is a list of column names)
    const marks = useMemo(() => {
        const m = new Map<string, Mark[]>()
        for (const i of issues) {
            const mark = MARK_OF[i.code]
            if (!mark) { continue }
            for (const name of i.detail ?? []) { m.set(name, _.uniq([...m.get(name) ?? [], mark])) }
        }
        return m
    }, [issues])
    const { form } = s
    if (!uid || !form || form.reference) { return null }
        // Source columns: columns to import (their names if columns is set, otherwise the preread columns)
    const sourceColumns = form.columns.length
        ? form.columns.map(c => ({ source: c.source, name: c.name, type: c.type ?? null, include: c.include }))
        : s.gridColumns.map(c => ({ source: c.name, name: c.name, type: null, include: true }))
    const destCols = detail?.columns ?? []
        // Side-by-side rows: file columns and the destination columns matched by import name. Destination-only columns go last.
        // Rows with a mark (differences) come first
    const nameOf = (c: { source: string, name: string }) => s.aliases.get(c.source) ?? s.translated.get(c.source) ?? c.name
    const used = new Set(sourceColumns.filter(c => c.include).map(nameOf))
    const lines: CompareLine[] = [
        ...sourceColumns.map(c => {
            const name = nameOf(c)
            const dest = c.include ? destCols.find(d => d.name === name) ?? null : null
            return {
                key: `s\u0000${c.source}`, source: c, dest,
                marks: !c.include ? ["excluded" as const] : [
                    ...(marks.get(name) ?? []).filter(m => SOURCE_MARKS.includes(m) || (dest && DEST_MARKS.includes(m))),
                    ...dest && detail?.generated_columns?.includes(dest.name) ? ["generated" as const] : [],
                ],
            }
        }),
                // Columns added by kazamap (kz_uid, etc.) are hidden when there is no difference (they are filled at import)
        ...destCols.filter(d => !used.has(d.name) && (!IsImportSystemSource(d.name) || marks.has(d.name))).map(d => ({
            key: `d\u0000${d.name}`, source: null, dest: d,
            marks: [...(marks.get(d.name) ?? []).filter(m => DEST_MARKS.includes(m)), ...detail?.generated_columns?.includes(d.name) ? ["generated" as const] : []],
        })),
    ]
        // Geometry columns built from positions and geometry columns of the destination (hiding them would make them look missing)
    const geomName = form.geometry.mode === "none" ? null : form.geometry.column.trim() || "geom"
    const destGeoms = detail?.geom_columns ?? []
    const geomType = (g: typeof destGeoms[number]) => `geometry(${g.geom_type}${g.srid ? `, ${g.srid}` : ""})`
    lines.push(
        ...geomName ? [{
            key: "g\u0000", source: { source: C.geom_source, name: geomName, type: "geometry", include: true },
            dest: (g => g ? { name: g.name, type: geomType(g) } : null)(destGeoms.find(g => g.name === geomName)), marks: [] as Mark[],
        }] : [],
        ...destGeoms.filter(g => g.name !== geomName).map(g => ({ key: `dg\u0000${g.name}`, source: null, dest: { name: g.name, type: geomType(g) }, marks: [] as Mark[] })),
    )
    const sorted = _.sortBy(lines, l => l.marks.length ? 0 : 1)
    const inferredOf = (source: string) => s.gridColumns.find(g => g.name === source)?.type
    return (
        <Box style={styles.root}>
            <Button
                size="small"
                onClick={() => setOpen(o => !o)}
                startIcon={open ? <Icon.Collapse /> : <Icon.Expand />}
                sx={{ alignSelf: "flex-start", textTransform: "none" }}
            >
                {open ? C.close : C.open}
            </Button>
            {open && (
                <Box sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
                    <TableContainer sx={{ maxHeight: 320, border: 1, borderColor: "divider", borderRadius: 1 }}>
                        <Table size="small" stickyHeader sx={{ tableLayout: "fixed", "& td": { verticalAlign: "top" } }}>
                            <colgroup><col style={{ width: "38%" }} /><col style={{ width: "38%" }} /><col style={{ width: "24%" }} /></colgroup>
                            <TableHead>
                                <TableRow>
                                    <TableCell>{C.cols.file_column}</TableCell>
                                    <TableCell>{C.tabs.dest.replace("{table}", `${s.target?.schema ?? ""}.${s.target?.table ?? ""}`)}</TableCell>
                                    <TableCell>{C.cols.note}</TableCell>
                                </TableRow>
                            </TableHead>
                            <TableBody>
                                {sorted.map(l => (
                                    <TableRow key={l.key} sx={{ opacity: l.source && !l.source.include ? 0.6 : 1 }}>
                                        <TableCell sx={{ fontFamily: "monospace", overflowWrap: "anywhere" }}>
                                            {l.source && (
                                                <>
                                                    {l.source.source}
                                                    {l.source.include && nameOf(l.source) !== l.source.source && <Box component="span" sx={{ color: "text.secondary" }}> → {nameOf(l.source)}</Box>}
                                                    {l.source.include && s.aliases.has(l.source.source) && (
                                                        <Chip
                                                            size="small"
                                                            color="success"
                                                            variant="outlined"
                                                            label={L.fields.alias_matched}
                                                            title={L.fields.alias_matched_hint}
                                                            onDelete={() => s.dismissAlias(l.source!.source)}
                                                            sx={{ ml: 0.5, height: 18, fontSize: "0.6875rem" }}
                                                        />
                                                    )}
                                                    <Box sx={{ color: "text.secondary", fontSize: "0.75rem", overflowWrap: "anywhere" }}>
                                                        {l.source.type ?? (t => t ? `${t} ${C.inferred}` : "")(inferredOf(l.source.source))}
                                                    </Box>
                                                </>
                                            )}
                                        </TableCell>
                                        <TableCell sx={{ fontFamily: "monospace", overflowWrap: "anywhere" }}>
                                            {l.dest && (
                                                <>
                                                    {l.dest.name}
                                                    <Box sx={{ color: "text.secondary", fontSize: "0.75rem", overflowWrap: "anywhere" }}>
                                                        {[l.dest.type, l.dest.not_null ? C.cols.not_null : null, l.dest.default ? `${C.cols.default} ${_.truncate(l.dest.default, { length: DEFAULT_SHOWN })}` : null].filter(Boolean).join(" · ")}
                                                    </Box>
                                                </>
                                            )}
                                        </TableCell>
                                        <TableCell><MarkChips marks={l.marks} /></TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </TableContainer>
                    {/* Sample rows (first rows of the import data and of the destination table) */}
                    <Box sx={{ border: 1, borderColor: "divider", borderRadius: 1 }}>
                        <Tabs value={tab} onChange={(_e, v: "source" | "dest") => setTab(v)} variant="fullWidth" sx={{ minHeight: 32, "& .MuiTab-root": { minHeight: 32, textTransform: "none", fontSize: "0.8125rem" } }}>
                            <Tab value="source" label={C.source_rows} />
                            <Tab value="dest" label={loaded ? FormatText(C.dest_rows, { n: destSampled.length }) : C.tabs.dest.replace("{table}", `${s.target?.schema ?? ""}.${s.target?.table ?? ""}`)} />
                        </Tabs>
                        {tab === "source" && (
                            <Box style={styles.grid}>
                                <QueryGrid columns={s.gridColumns} rows={s.gridRows} resetKey={s.readKey} headerParts={s.gridHeaderParts} />
                            </Box>
                        )}
                        {tab === "dest" && (error
                            ? <Typography variant="caption" component="div" sx={{ color: "text.secondary", p: 1 }}>{C.dest_rows_error}</Typography>
                            : (
                                <Box style={styles.grid}>
                                    <QueryGrid columns={destColumns} rows={destSampled} resetKey={uid} />
                                </Box>
                            ))}
                    </Box>
                </Box>
            )}
        </Box>
    )
}
