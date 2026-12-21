import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { Alert, Box, Button, Chip, LinearProgress, Paper, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import type { AnyObject } from "kazamap-shared/types"
import type { FontListItem, GetFontsResult, InstalledFontManifest } from "kazamap-shared/types/fonts"
import { useRef, useState } from "react"
import { ListSeparator } from "@_locales/punct"

// Font list in the country or region and map section of system settings.
// Shows GET /system/fonts (built in = in the image, added = volume), adds from a zip (POST /system/fonts) and deletes added ones
// (DELETE /system/fonts/:id). Adding and deleting take effect at once (separate from the settings "Continue to save"). Also reloads
// the map font list (GET /system/map).

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    item: {
        padding: "0.5rem 0.75rem",
        display: "flex",
        alignItems: "flex-start",
        gap: "0.75rem",
    },
    itemBody: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        gap: "0.125rem",
    },
    title: {
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "0.5rem",
    },
} satisfies StyleSet

const FONTS_QUERY_KEY = ["system", "fonts"]

/** reason and message of a failure body (ResponseApiError) */
const errorOf = (e: unknown): { reason: string, message: string } => {
    const data = (e as AxiosError<AnyObject>)?.response?.data
    return {
        reason: typeof data?.reason === "string" ? data.reason : "",
        message: typeof data?.message === "string" ? data.message : String((e as Error)?.message ?? e),
    }
}

export const FontsPanel = () => {
    const { settings: { fonts: L } } = useSetupLocale()
    const locale = useLocaleKey()
    const { GetFirst, PostFirst, DeleteFirst } = UseApiManager()
    const queryClient = useQueryClient()
    const list = useQuery({
        queryKey: FONTS_QUERY_KEY,
        queryFn: () => GetFirst<GetFontsResult>("system/fonts"),
        refetchOnWindowFocus: false,
        retry: false,
    })
    const fileRef = useRef<HTMLInputElement>(null)
    const [adding, setAdding] = useState(false)
    const [message, setMessage] = useState<{ severity: "success" | "error", text: string } | null>(null)

    const labelOf = (f: Pick<FontListItem, "id" | "label">) => f.label[locale] ?? f.label.en_US ?? Object.values(f.label)[0] ?? f.id
    const refresh = () => {
        void list.refetch()
        // Fonts selectable for layer labels (fonts in GET /system/map) change
        void queryClient.invalidateQueries({ queryKey: ["system", "map"] })
    }

    const add = async (file: File) => {
        setAdding(true)
        setMessage(null)
        try {
            const m = await PostFirst<InstalledFontManifest>("system/fonts", file, { headers: { "Content-Type": "application/zip" }, timeout: 0 })
            setMessage({ severity: "success", text: L.added.replace("{name}", m ? labelOf(m) : file.name) })
        } catch (e) {
            const { reason, message } = errorOf(e)
            setMessage({ severity: "error", text: L.add_failed.replace("{reason}", L.reasons[reason] ?? reason).replace("{message}", message) })
        } finally {
            setAdding(false)
            refresh()
        }
    }

    const remove = async (f: FontListItem) => {
        const name = labelOf(f)
        if (!await getDialog().confirm(L.remove_confirm.replace("{name}", name), { okLabel: L.remove, okProps: { color: "error" } })) { return }
        setMessage(null)
        try {
            await DeleteFirst(`system/fonts/${encodeURIComponent(f.id)}`)
        } catch (e) {
            setMessage({ severity: "error", text: L.remove_failed.replace("{message}", errorOf(e).message) })
        } finally {
            refresh()
        }
    }

    if (list.isError) {
        return <Alert severity="warning">{L.load_failed.replace("{message}", String((list.error as Error)?.message ?? list.error))}</Alert>
    }
    if (!list.data) { return null }

    return (
        <Box id="fonts" style={styles.root}>
            <Typography variant="subtitle2">{L.title}</Typography>
            <Typography variant="caption" color="text.secondary">{L.description}</Typography>
            {list.data.fonts.map(f => (
                <Paper key={f.id} variant="outlined" style={styles.item}>
                    <Box style={styles.itemBody}>
                        <Box style={styles.title}>
                            <Typography variant="body2" sx={{ fontWeight: "bold" }}>{labelOf(f)}</Typography>
                            <Chip size="small" variant="outlined" label={L.origin[f.origin]} />
                        </Box>
                        <Typography variant="caption" color="text.secondary">{L.fontstacks.replace("{names}", f.fonts.join(ListSeparator()))}</Typography>
                        {f.origin === "added" && (
                            <Typography variant="caption" color="text.secondary">
                                {[
                                    L.added_meta.replace("{date}", f.installed_at ? new Date(f.installed_at).toLocaleString() : "-").replace("{size}", FormatBytes(f.bytes ?? 0)),
                                    ...f.license ? [L.license.replace("{license}", f.license)] : [],
                                    ...f.version ? [L.version.replace("{version}", f.version)] : [],
                                ].join(ListSeparator())}
                            </Typography>
                        )}
                    </Box>
                    {f.origin === "added" && (
                        <Button size="small" color="error" startIcon={<Icon.Delete />} onClick={() => void remove(f)}>{L.remove}</Button>
                    )}
                </Paper>
            ))}
            {message && <Alert severity={message.severity} onClose={() => setMessage(null)}>{message.text}</Alert>}
            {list.data.added_available ? (
                <Box>
                    <input
                        ref={fileRef}
                        type="file"
                        accept=".zip,application/zip"
                        hidden
                        onChange={e => {
                            const file = e.target.files?.[0]
                            e.target.value = ""
                            if (file) { void add(file) }
                        }}
                    />
                    <Button size="small" variant="outlined" startIcon={<Icon.Add />} disabled={adding} onClick={() => fileRef.current?.click()}>
                        {adding ? L.adding : L.add}
                    </Button>
                    {adding && <LinearProgress sx={{ mt: 1 }} />}
                </Box>
            ) : (
                <Alert severity="info">{L.unavailable}</Alert>
            )}
        </Box>
    )
}
