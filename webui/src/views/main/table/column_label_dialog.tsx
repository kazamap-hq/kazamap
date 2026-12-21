import { useTableLocale } from "@_src/locales/helper"
import {
    Alert,
    Button,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    TextField,
    Typography,
} from "@mui/material"
import { ColumnLabelsOf } from "kazamap-shared/helpers/kz_comment"
import { TABLE_LABEL_MAX_LENGTH, type TableDetail } from "kazamap-shared/types/tables"
import { useState } from "react"
import { type MetaMessage, useSaveTableMeta } from "./column_label"
import { LabelSeparator, Paren } from "@_locales/punct"

/**
 * Dialog to set or remove a column's alias. Closed when column is null.
 * Its contents are rebuilt each time it opens (the column name is passed as key). The caller checks the privilege (can_edit_meta)
 */
export const ColumnLabelDialog = ({ detail, column, fallback, onClose, onSaved }: {
    detail: TableDetail
    column: string
    /** Display name when the alias is removed (kz[name] in the column comment, then the scenario) */
    fallback: string | undefined
    onClose: () => void
    onSaved?: () => void
}) => {
    const { column_label: L } = useTableLocale()
    const save = useSaveTableMeta(detail)
    const initial = ColumnLabelsOf(detail.properties)[column] ?? ""
    const [value, setValue] = useState(initial)
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState<MetaMessage>()
    const trimmed = value.trim()

    const onSave = async () => {
        setSaving(true)
        setMessage(undefined)
        // If empty, remove the key (falls back to the display name from the comment or scenario)
        const res = await save({ column_labels: { [column]: trimmed || null } })
        setSaving(false)
        if (res.ok) {
            onSaved?.()
            onClose()
        } else {
            setMessage(res.message)
        }
    }

    return (
        <Dialog open onClose={saving ? undefined : onClose} maxWidth="xs" fullWidth>
            <DialogTitle>{L.title}</DialogTitle>
            <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                    {`${L.column}${LabelSeparator()}`}
                    <Typography component="span" variant="body2" sx={{ fontFamily: "monospace", color: "text.primary" }}>{column}</Typography>
                </Typography>
                <TextField
                    autoFocus
                    size="small"
                    label={L.label}
                    value={value}
                    disabled={saving}
                    placeholder={fallback ?? column}
                    onChange={e => setValue(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && trimmed !== initial) { void onSave() } }}
                    helperText={fallback ? `${L.hint}${Paren(L.fallback.replace("{value}", fallback))}` : L.hint}
                    slotProps={{ htmlInput: { maxLength: TABLE_LABEL_MAX_LENGTH } }}
                />
                {message && <Alert severity={message.severity} sx={{ py: 0 }}>{message.text}</Alert>}
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose} disabled={saving}>{L.cancel}</Button>
                <Button variant="contained" onClick={onSave} disabled={saving || trimmed === initial}
                    startIcon={saving ? <CircularProgress size={14} /> : undefined}>
                    {L.save}
                </Button>
            </DialogActions>
        </Dialog>
    )
}
