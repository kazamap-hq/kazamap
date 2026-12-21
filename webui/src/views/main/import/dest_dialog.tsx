import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import {
    Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, List, ListItemButton, Paper, Radio, RadioGroup, TextField, Typography, useMediaQuery,
} from "@mui/material"
import _ from "ansuko"
import { IsReservedSchemaName } from "kazamap-shared/types/import"
import { type ReactNode, useLayoutEffect, useRef, useState } from "react"
import { RowsOf } from "./dest"
import { MergeSameTargetTables, type MultiState } from "./multi_plan"
import { type ImportState, useExternalDetail } from "./use_import_state"

// Dialog to choose the destination in step 3 (deciding the destination): schema and table name fields on top, two panes below (schemas / table names with about N rows and an external-table label).
// The write mode is shown only for an existing table, and only the available ones (kazamap table = replace, append (update by UID if kz_uid exists); external table = append, update by key).
// None is selected by default and "Use this destination" cannot be pressed. A new table uses renameDest, same as the destination field (a hand-typed name is trusted).
// "Make it one..." in the bulk settings merges the selected files (inputs) into one destination (gatherInputs)

const NARROW_QUERY = "(max-width: 760px)"

const styles = {
    fields: {
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: "1rem",
    },
    panes: {
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: "1rem",
        marginTop: "1rem",
    },
    pane: {
        height: "200px",
        overflow: "auto",
    },
    paneHead: {
        position: "sticky",
        top: 0,
        zIndex: 1,
        padding: "0.375rem 0.75rem",
    },
    item: {
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: "0.5rem",
    },
    footer: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "1rem 1.5rem",
    },
    buttons: {
        display: "flex",
        justifyContent: "space-between",
        marginTop: "0.5rem",
    },
} satisfies StyleSet

/** Choice of write mode: replace / append for a kazamap table; insert (append without a key) / key:N (update by the Nth key) for an external table */
type DestChoice = "replace" | "append" | "insert" | `key:${number}`

/**
  * The open destination dialog (chooses the destination of the table tableId). scenario is the table name to preselect when opened (the "park" of "park already exists; put into park").
  * inputs are the files selected in the bulk settings (they are merged into one destination; tableId is the first file's table)
 */
export interface DestDialogTarget {
    tableId: string
    scenario?: string
    inputs?: string[]
}

/** Destination dialog (opened from openDestDialog in dest_view.tsx). The fields are recreated every time it opens */
export const DestDialog = ({ s, target, onClose }: { s: ImportState, target: DestDialogTarget | null, onClose: () => void }) =>
    target && <DestDialogBody key={`${target.tableId}\u0000${target.scenario ?? ""}\u0000${target.inputs?.join("\u0000") ?? ""}`} s={s} tableId={target.tableId} scenario={target.scenario} inputs={target.inputs} onClose={onClose} />

const DestDialogBody = ({ s, tableId, scenario, inputs, onClose }: { s: ImportState, tableId: string, scenario?: string, inputs?: string[], onClose: () => void }) => {
    const P = useImportLocale().steps.dest_dialog
    const narrow = useMediaQuery(NARROW_QUERY)
    const group = s.listGroups.find(g => g.key === tableId)
    const [schema, setSchema] = useState(group?.schema ?? "")
    const [table, setTable] = useState(scenario ?? group?.table ?? "")
        // When the current destination's existing table is opened, preselect the current write mode (a newly chosen table gets none selected)
    const [choice, setChoice] = useState<DestChoice | null>(() => !group || scenario || group.dest === "new" ? null
        : group.owner.conflictKey?.length ? "key:0" : group.group?.external ? "insert" : group.dest)
    const name = table.trim()
    const ex = s.existingTables.find(t => t.schema === schema && t.table === name)
    const detail = useExternalDetail(ex?.external ? ex.uid : null)
        // When opened, scroll the lists so that the selected schema and table are visible
    const panesRef = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        const t = setTimeout(() => panesRef.current?.querySelectorAll(".Mui-selected").forEach(e => e.scrollIntoView({ block: "nearest" })))
        return () => clearTimeout(t)
    }, [])
    if (!group) { return null }
    const reltuplesOf = (sch: string, tbl: string) => s.tables.data?.find(t => t.table_schema === sch && t.table_name === tbl)?.reltuples ?? null
        // Tables with the same name that cannot be written to (views, tables not imported by kazamap, etc.)
    const unwritable = !ex && !!s.tables.data?.some(t => t.table_schema === schema && t.table_name === name)
    const schemas = _.uniq([...s.targets.data?.schemas ?? [], ...s.externalSchemas, ...s.newSchemas])
    const known = [...s.targets.data?.existing_schemas ?? [], ...schemas].includes(schema)
    const tables = _.sortBy(s.existingTables.filter(t => t.schema === schema), t => t.table)
    const checked = group.rows.filter(r => r.row.checked)
        // If the selected files are all the files of this table, just change the destination (keeping the table's settings). Otherwise move them to a new table and merge
    const gathering = !!inputs && !(inputs.length === checked.length && checked.every(r => inputs.includes(r.row.input)))
        // Row count of the existing table (approximate) and rows to import (? if unknown)
    const approx = (n: number | null) => n === null ? "?" : Math.round(n).toLocaleString()
    const from = reltuplesOf(schema, name)
    const incoming = gathering ? RowsOf(s, { rows: s.listGroups.flatMap(g => g.rows).filter(x => inputs.includes(x.row.input)) }) : RowsOf(s, group)
    const sum = from !== null && incoming !== null ? from + incoming : null
    const keys = detail?.conflict_keys ?? []
    const usesUid = !!group.group?.usesUid
    const modes: { value: DestChoice, label: string, note: string }[] = !ex ? []
        : ex.external ? [
            { value: "insert", label: P.modes.insert, note: FormatText(P.notes.append, { from: approx(from), to: approx(sum) }) },
            ...keys.map((k, i) => ({ value: `key:${i}` as const, label: P.modes.key.replace("{key}", k.join(", ")), note: P.notes.key.replace("{key}", k.join(", ")) })),
        ] : [
            { value: "replace", label: P.modes.replace, note: FormatText(P.notes.replace, { from: approx(from), to: approx(incoming) }) },
            usesUid
                ? { value: "append", label: P.modes.uid, note: P.notes.uid }
                : { value: "append", label: P.modes.append, note: FormatText(P.notes.append, { from: approx(from), to: approx(sum) }) },
        ]
    const picked = modes.some(m => m.value === choice) ? choice : null
    const qualified = `${schema}.${name}`
    const state = !name || !schema ? null
        : ex ? { text: FormatText(P.exists, { name: qualified, rows: approx(from) }), color: "warning.dark" }
            : unwritable ? { text: P.unwritable.replace("{name}", qualified), color: "error.main" }
                                // Names starting with pg_ etc. cannot be created in PG (they would not be in the list even if they existed, so check here first)
                : IsReservedSchemaName(schema) ? { text: P.schema_reserved.replace("{schema}", schema), color: "error.main" }
                                // Even for an existing schema, it cannot be created in unless it is a schema that can be created in (CREATE privilege; targets.schemas)
                : known && !schemas.includes(schema) && !s.newSchemas.includes(schema) ? { text: P.schema_no_create.replace("{schema}", schema), color: "error.main" }
                : known ? { text: P.creates.replace("{name}", qualified), color: "text.secondary" }
                    : s.targets.data?.can_create_schema === false ? { text: P.schema_denied.replace("{schema}", schema), color: "error.main" }
                        : { text: P.creates_schema.replace("{schema}", schema).replace("{name}", qualified), color: "text.secondary" }
    const ok = !!state && !unwritable && (!ex || picked !== null)
    const confirm = () => {
        if (!ok) { return }
        onClose()
        const conflictKey = picked?.startsWith("key:") ? keys[Number(picked.slice(4))] ?? null : null
        if (gathering) {
            if (!ex) { s.gatherInputs(inputs, { name: qualified }) }
            else if (picked) { s.gatherInputs(inputs, { existing: ex.key, conflictKey, dest: picked === "replace" ? "replace" : "append" }) }
            return
        }
        if (!ex) { s.renameDest(tableId, qualified); return }
        const base = s.base
        if (!base || !picked) { return }
        const patched = (m: MultiState): MultiState => ({
            ...m,
            tables: m.tables.map(t => t.id === tableId
                ? { ...t, dest: picked === "replace" ? "replace" : "append", existing: ex.key, conflictKey, createSchema: false, shadows: null }
                : t),
        })
                // When it becomes the same destination as another table, merge them (same as the destination field and renameDest)
        s.setMultiRows(m => MergeSameTargetTables(patched(m), base.schema, tableId).state)
        const into = s.multi ? MergeSameTargetTables(patched(s.multi), base.schema, tableId).into : null
        if (into) { s.setDetailSel(sel => sel?.kind === "table" && sel.id === tableId ? { kind: "table", id: into } : sel) }
    }
    const pickTable = (tbl: string) => { setTable(tbl); setChoice(null) }
    return (
        <Dialog open onClose={onClose} fullWidth maxWidth="sm" fullScreen={narrow}>
            <DialogTitle sx={{ borderBottom: 1, borderColor: "divider" }}>
                {P.title}
                <Typography component="span" variant="body2" sx={{ ml: 1, color: "text.secondary", overflowWrap: "anywhere" }}>
                    {inputs ? FormatText(P.for_files, { n: inputs.length }) : checked.length === 1 ? P.for_file.replace("{name}", checked[0].row.input) : FormatText(P.for_files, { n: checked.length })}
                </Typography>
            </DialogTitle>
            <DialogContent sx={{ pt: "1rem !important" }}>
                <Box style={styles.fields}>
                    <TextField size="small" label={P.schema} value={schema} onChange={e => { setSchema(e.target.value.trim()); setChoice(null) }} />
                    <TextField
                        size="small"
                        label={P.table}
                        value={table}
                        onChange={e => { setTable(e.target.value); setChoice(null) }}
                        onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { confirm() } }}
                        autoFocus
                    />
                </Box>
                <Box ref={panesRef} style={styles.panes}>
                    <Pane head={P.schema}>
                        {schemas.map(x => (
                            <ListItemButton key={x} dense selected={x === schema} onClick={() => { setSchema(x); setChoice(null) }}>
                                <Typography variant="body2" sx={{ fontWeight: x === schema ? 700 : 400 }}>{x}</Typography>
                            </ListItemButton>
                        ))}
                    </Pane>
                    <Pane head={P.table}>
                        {tables.map(t => {
                            const n = reltuplesOf(t.schema, t.table)
                            return (
                                <ListItemButton key={t.key} dense selected={t.table === name} onClick={() => pickTable(t.table)}>
                                    <Box style={styles.item} sx={{ width: "100%", minWidth: 0 }}>
                                        <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 0 }}>
                                            <Typography variant="body2" noWrap sx={{ fontWeight: t.table === name ? 700 : 400 }}>{t.table}</Typography>
                                            {t.external && <Chip size="small" variant="outlined" label={P.external} sx={{ height: 18, fontSize: "0.625rem" }} />}
                                        </Box>
                                        {n !== null && <Typography variant="caption" sx={{ color: "text.secondary", flexShrink: 0 }}>{FormatText(P.rows, { n: approx(n) })}</Typography>}
                                    </Box>
                                </ListItemButton>
                            )
                        })}
                        {!tables.length && <Typography variant="caption" sx={{ display: "block", px: 1.5, py: 1, color: "text.secondary" }}>{P.empty}</Typography>}
                    </Pane>
                </Box>
            </DialogContent>
            <Box style={styles.footer} sx={{ bgcolor: "action.hover", borderTop: 1, borderColor: "divider" }}>
                {state && <Typography variant="body2" sx={{ color: state.color, fontWeight: 700 }}>{state.text}</Typography>}
                {modes.length > 0 && (
                    <Box>
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{P.how}</Typography>
                        <RadioGroup value={picked ?? ""} onChange={e => setChoice(e.target.value as DestChoice)}>
                            {modes.map(m => (
                                <FormControlLabel
                                    key={m.value}
                                    value={m.value}
                                    control={<Radio size="small" sx={{ alignSelf: "flex-start", py: 0.5 }} />}
                                    sx={{ alignItems: "flex-start", mr: 0 }}
                                    label={
                                        <Box sx={{ pt: 0.5 }}>
                                            <Typography variant="body2">{m.label}</Typography>
                                            <Typography variant="caption" sx={{ color: "text.secondary" }}>{m.note}</Typography>
                                        </Box>
                                    }
                                />
                            ))}
                        </RadioGroup>
                    </Box>
                )}
                <DialogActions style={styles.buttons} sx={{ p: 0 }}>
                    <Button variant="outlined" onClick={onClose}>{P.cancel}</Button>
                    <Button variant="contained" disabled={!ok} onClick={confirm}>{P.ok}</Button>
                </DialogActions>
            </Box>
        </Dialog>
    )
}

/** One of the two panes (heading and list) */
const Pane = ({ head, children }: { head: string, children: ReactNode }) => (
    <Paper variant="outlined" style={styles.pane}>
        <Typography variant="caption" component="div" style={styles.paneHead} sx={{ fontWeight: 700, color: "text.secondary", bgcolor: "background.paper", borderBottom: 1, borderColor: "divider" }}>{head}</Typography>
        <List dense disablePadding>{children}</List>
    </Paper>
)
