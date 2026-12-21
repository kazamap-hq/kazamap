import { useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Box,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    IconButton,
    Tooltip,
    Typography,
} from "@mui/material"
import type { CellEditKind } from "kazamap-shared/types/tables"
import { type FocusEvent, type KeyboardEvent, useState } from "react"
import { CodeEditor } from "@_components/code_editor"
import { fromDraft, toDraft } from "./edit_buffer"

// Cell editors of the grid: the in-cell editor (CellEditor) and the dialog for json and long text (ValueDialog).
// If the draft is confirmed unchanged, nothing happens (a difference in date-time notation alone is not a change)

const styles = {
    inline: {
        position: "absolute",
        top: 0,
        bottom: 0,
        left: 0,
        width: "100%",
        zIndex: 3,
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "2px",
        paddingInline: "2px",
        boxSizing: "border-box",
    },
    input: {
        flex: 1,
        minWidth: 0,
        height: "22px",
        font: "inherit",
        padding: "0 4px",
        boxSizing: "border-box",
        border: "1px solid",
        borderRadius: "2px",
        outline: "none",
        background: "transparent",
        color: "inherit",
    },
    nullButton: {
        minWidth: 0,
        padding: "0 4px",
        height: "20px",
        fontSize: "0.6875rem",
        lineHeight: 1,
    },
    dialogEditor: {
        height: "50vh",
        minHeight: "200px",
        overflow: "hidden",
        marginBottom: "0.25rem",
    },
} satisfies StyleSet

/** Width wider than the cell (a date-time picker does not fit the cell's default width) */
const MIN_WIDTHS: Partial<Record<CellEditKind, number>> = { date: 190, timestamp: 290, timestamptz: 290, time: 160 }

/** type of the input (dates and date-times use the browser's picker) */
const INPUT_TYPES: Partial<Record<CellEditKind, string>> = { date: "date", timestamp: "datetime-local", timestamptz: "datetime-local" }

/** Confirms: value (null is NULL). Calls cancel if the draft has not changed */
interface EditorProps {
    kind: CellEditKind
    /** Column type (used to check the integer / smallint range) */
    type: string
    column: string
    value: unknown
    onCommit: (value: unknown) => void
    onCancel: () => void
}

/** In-cell editor. Enter confirms, Esc cancels, and losing focus confirms */
export const CellEditor = ({ kind, type, column, value, onCommit, onCancel, onExpand }: EditorProps & { onExpand: () => void }) => {
    const { grid: { edit: L } } = useTableLocale()
    const initial = toDraft(kind, value)
    const [draft, setDraft] = useState(initial)
    const parsed = fromDraft(kind, type, draft)

    const commit = () => {
        if (draft === initial) { return onCancel() }
        if (!parsed) { return onCancel() }
        onCommit(parsed.value)
    }

    const common = {
        autoFocus: true,
        style: { ...styles.input, borderColor: parsed ? "currentColor" : "red" },
        onBlur: commit,
        // Select everything on open (typing replaces it)
        onFocus: (e: FocusEvent<HTMLInputElement | HTMLSelectElement>) => { if (e.currentTarget instanceof HTMLInputElement) { e.currentTarget.select() } },
        onKeyDown: (e: KeyboardEvent) => {
            e.stopPropagation()
            if (e.key === "Enter") { e.preventDefault(); commit() }
            if (e.key === "Escape") { e.preventDefault(); onCancel() }
        },
        "aria-label": column,
        title: parsed ? undefined : L.invalid,
    }

    return (
        <Box style={{ ...styles.inline, minWidth: MIN_WIDTHS[kind] }} sx={{ bgcolor: "background.paper", color: "text.primary", fontStyle: "normal", boxShadow: 2 }} onDoubleClick={e => e.stopPropagation()}>
            {kind === "boolean"
                ? (
                    <select {...common} value={draft} onChange={e => setDraft(e.target.value)}>
                        {draft === "" && <option value="">NULL</option>}
                        <option value="true">true</option>
                        <option value="false">false</option>
                    </select>
                )
                : (
                    <input
                        {...common}
                        type={INPUT_TYPES[kind] ?? "text"}
                        step={["timestamp", "timestamptz"].includes(kind) ? 0.001 : undefined}
                        value={draft}
                        onChange={e => setDraft(e.target.value)}
                    />
                )}
            {kind === "text" && (
                <Tooltip title={L.expand}>
                    {/* Keep mousedown from running blur (= confirm) first */}
                    <IconButton size="small" sx={{ p: "2px" }} onMouseDown={e => e.preventDefault()} onClick={onExpand}>
                        <Icon.ExpandToDialog sx={{ fontSize: 14 }} />
                    </IconButton>
                </Tooltip>
            )}
            <Tooltip title={L.set_null}>
                <Button size="small" variant="outlined" style={styles.nullButton} onMouseDown={e => e.preventDefault()}
                    onClick={() => value === null ? onCancel() : onCommit(null)}>
                    NULL
                </Button>
            </Tooltip>
        </Box>
    )
}

/** Dialog for json / jsonb and long text (the editor is Monaco; json also shows language validation, but whether it can be confirmed is decided by fromDraft) */
export const ValueDialog = ({ kind, type, column, value, onCommit, onCancel }: EditorProps) => {
    const { grid: { edit: L } } = useTableLocale()
    const initial = toDraft(kind, value)
    const [draft, setDraft] = useState(initial)
    const parsed = fromDraft(kind, type, draft)
    const commit = () => {
        if (draft === initial || !parsed) { return onCancel() }
        onCommit(parsed.value)
    }
    return (
        <Dialog open onClose={onCancel} maxWidth="md" fullWidth>
            <DialogTitle sx={{ fontSize: "1rem" }}>{column}</DialogTitle>
            <DialogContent>
                <Box style={styles.dialogEditor} sx={{ border: 1, borderColor: parsed ? "divider" : "error.main", borderRadius: 1 }}>
                    <CodeEditor
                        value={draft}
                        onChange={setDraft}
                        language={kind === "json" ? "json" : "plaintext"}
                        wordWrap={kind !== "json"}
                        onRun={commit}
                        autoFocus
                        selectAll
                    />
                </Box>
                <Typography variant="caption" sx={{ color: parsed ? "text.secondary" : "error.main" }}>
                    {!parsed ? L.invalid_json : kind === "json" ? L.json_hint : L.dialog_hint}
                </Typography>
            </DialogContent>
            <DialogActions>
                <Button onClick={() => value === null ? onCancel() : onCommit(null)}>{L.set_null}</Button>
                <Box sx={{ flex: 1 }} />
                <Button onClick={onCancel}>{L.cancel}</Button>
                <Button variant="contained" onClick={commit} disabled={!parsed}>{L.apply}</Button>
            </DialogActions>
        </Dialog>
    )
}
