import { CodeEditor } from "@_components/code_editor"
import { useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Button, Stack, Typography } from "@mui/material"
import { TRANSFORM_SOURCE } from "kazamap-shared/ingest/transform"
import { useState } from "react"
import type { ImportFormState } from "./plan"
import { Section } from "./settings"

// Editing the transform SQL.
// It does not read again while typing; "Apply" (Ctrl / Cmd + Enter) puts it into form.transform. The preview is read again with that value, and
// the column and geometry settings are rebuilt from the column names of the transform output (settings of columns with the same name stay; adopt in use_import_state.ts).
// The check is the same in the browser (preview.ts) and the server (read.ts) (shared/ingest/transform.ts). What does not pass in the browser before sending cannot be imported

const styles = {
    editor: {
        height: "180px",
        border: "1px solid",
        borderRadius: "4px",
        overflow: "hidden",
    },
} satisfies StyleSet

const PLACEHOLDER = `SELECT * FROM ${TRANSFORM_SOURCE}`

interface Props {
    form: ImportFormState
    update: (fn: (s: ImportFormState) => ImportFormState) => void
        /** Message when the transform did not pass in the preview */
    error: string | null
        /** The preview is being read again with the applied transform */
    reading: boolean
        /** No section box (the "Other settings" of the right pane) */
    bare?: boolean
        /** Explanation to add (for a destination that merges inputs, that source is the table after merging) */
    note?: string
}

export const TransformSettings = ({ form, update, error, reading, bare, note }: Props) => {
    const IL = useImportLocale()
    const L = IL.transform
    const [open, setOpen] = useState(!!form.transform)
    const [draft, setDraft] = useState(form.transform || PLACEHOLDER)
        // Follow changes from outside (e.g. choosing the file again) (compared with the previous value while rendering; no setState in an effect)
    const [applied, setApplied] = useState(form.transform)
    if (applied !== form.transform) {
        setApplied(form.transform)
        if (form.transform) {
            setDraft(form.transform)
            setOpen(true)
        }
    }

    const apply = () => update(f => ({ ...f, transform: draft.trim() === PLACEHOLDER ? "" : draft.trim() }))
    const clear = () => {
        update(f => ({ ...f, transform: "" }))
        setDraft(PLACEHOLDER)
        setOpen(false)
    }
    const dirty = (draft.trim() === PLACEHOLDER ? "" : draft.trim()) !== form.transform

    if (!open) {
        const button = <Button size="small" onClick={() => setOpen(true)}>{L.open}</Button>
        return (
            <Section title={L.title} aside={button} bare={bare}>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <Typography variant="caption" sx={{ color: "text.secondary", flex: 1 }}>{bare ? IL.labeled.replace("{label}", L.title).replace("{text}", L.hint) : L.hint}</Typography>
                    {bare && button}
                </Stack>
            </Section>
        )
    }
    return (
        <Section title={L.title} bare={bare}>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>{bare ? IL.labeled.replace("{label}", L.title).replace("{text}", L.hint) : L.hint}</Typography>
            {note && <Typography variant="caption" sx={{ color: "text.secondary" }}>{note}</Typography>}
            <Box style={styles.editor} sx={{ borderColor: "divider" }}>
                <CodeEditor value={draft} onChange={setDraft} language="pgsql" onRun={apply} />
            </Box>
            <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{L.rules}</Typography>
            {error && <Alert severity="error" sx={{ py: 0 }}>{error}</Alert>}
            {form.transform && !error && !dirty && !reading && <Alert severity="success" sx={{ py: 0 }}>{L.applied}</Alert>}
            <Stack direction="row" spacing={1} sx={{ justifyContent: "flex-end" }}>
                <Button size="small" onClick={clear}>{form.transform ? L.remove : L.close}</Button>
                <Button size="small" variant="contained" disabled={!dirty || reading} onClick={apply}>{L.apply}</Button>
            </Stack>
        </Section>
    )
}
