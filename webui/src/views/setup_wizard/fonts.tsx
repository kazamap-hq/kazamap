import UseApiManager from "@_manager/api"
import { useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { Alert, Box, Button, Card, CardContent, IconButton, LinearProgress, Stack, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import type { AnyObject } from "kazamap-shared/types"
import { SETUP_FONTS_MAX, type GetSetupFontsResult, type PostSetupFontResult, type SetupFontResult } from "kazamap-shared/types/fonts"
import { useRef } from "react"
import { ListSeparator } from "@_locales/punct"

// "Add other fonts" in setup: a small card placed below the geocode places card (geocode_places.tsx), and the result on the apply screen.
//   SetupFontsCard: shown only when the storage is writable (available in GET /setup/fonts). Choosing a zip uploads it at once to temporary storage (POST /setup/fonts) and keeps a token.
//     The contents are checked and added after POST /setup has written the settings (the fonts in the body). Removed ones are not sent (the API deletes temporary files after 24 hours).
//   SetupFontsProgress: the result on the apply screen (event: fonts of the POST /setup SSE). Fonts that did not get in can be added again from "Fonts" in the system settings.

const styles = {
    header: {
        display: "flex",
        alignItems: "flex-start",
        gap: "0.75rem",
    },
    row: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
} satisfies StyleSet

/** One chosen zip (screen state; the token exists once the temporary upload is done) */
export interface SetupFontFile {
    key: string
    name: string
    size: number
    token: string | null
    error: string | null
}

/** The fonts of the POST /setup body (only those already uploaded; name is for showing the result and the API does not read it) */
export const SetupFontsPayload = (files: readonly SetupFontFile[]): { token: string, name: string }[] =>
    files.filter(f => f.token).map(f => ({ token: f.token!, name: f.name }))

/** Whether a zip is still uploading (the Start button is disabled then: starting before the upload ends would leave that zip out) */
export const SetupFontsUploading = (files: readonly SetupFontFile[]): boolean => files.some(f => !f.token && !f.error)

interface CardProps {
    value: readonly SetupFontFile[]
    onChange: (update: (files: SetupFontFile[]) => SetupFontFile[]) => void
}

/** Card to choose font zips in setup; uploads each one at once and reports the state through onChange */
export const SetupFontsCard = ({ value, onChange }: CardProps) => {
    const { fonts: L } = useSetupLocale()
    const { GetFirst, PostFirst } = UseApiManager()
    const fileRef = useRef<HTMLInputElement>(null)
    const available = useQuery({
        queryKey: ["setup", "fonts"],
        queryFn: () => GetFirst<GetSetupFontsResult>("setup/fonts").then(r => !!r?.available),
        refetchOnWindowFocus: false,
        retry: false,
    })
    if (!available.data) { return null }

    const upload = async (file: File) => {
        const key = `${file.name}:${file.size}:${Date.now()}`
        onChange(files => [...files, { key, name: file.name, size: file.size, token: null, error: null }])
        try {
            const r = await PostFirst<PostSetupFontResult>("setup/fonts", file, { headers: { "Content-Type": "application/zip" }, timeout: 0 })
            onChange(files => files.map(f => f.key === key ? { ...f, token: r?.token ?? null, error: r?.token ? null : "no token" } : f))
        } catch (e) {
            const data = (e as AxiosError<AnyObject>)?.response?.data
            const message = typeof data?.message === "string" ? data.message : String((e as Error)?.message ?? e)
            onChange(files => files.map(f => f.key === key ? { ...f, error: message } : f))
        }
    }
    const uploading = SetupFontsUploading(value)

    return (
        <Card variant="outlined" sx={{ borderRadius: 2 }}>
            <CardContent>
                <Stack spacing={1}>
                    <Box style={styles.header}>
                        <Icon.Add color="primary" sx={{ fontSize: 32 }} />
                        <Box>
                            <Typography variant="subtitle1" sx={{ fontWeight: 700, lineHeight: 1.4 }}>{L.title}</Typography>
                            <Typography variant="body2" color="text.secondary">{L.description}</Typography>
                        </Box>
                    </Box>
                    {value.map(f => (
                        <Box key={f.key} style={styles.row}>
                            {f.token ? <Icon.Success color="success" fontSize="small" /> : f.error ? <Icon.Error color="error" fontSize="small" /> : null}
                            <Typography variant="body2" color={f.error ? "error" : undefined} sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                                {f.error
                                    ? L.upload_failed.replace("{name}", f.name).replace("{message}", f.error)
                                    : f.token ? L.staged.replace("{name}", f.name).replace("{size}", FormatBytes(f.size)) : L.uploading.replace("{name}", f.name)}
                            </Typography>
                            <IconButton size="small" aria-label={L.remove} title={L.remove} onClick={() => onChange(files => files.filter(g => g.key !== f.key))}>
                                <Icon.Close fontSize="small" />
                            </IconButton>
                        </Box>
                    ))}
                    {uploading && <LinearProgress />}
                    <Box>
                        <input
                            ref={fileRef}
                            type="file"
                            accept=".zip,application/zip"
                            hidden
                            multiple
                            onChange={e => {
                                const files = Array.from(e.target.files ?? []).slice(0, Math.max(0, SETUP_FONTS_MAX - value.length))
                                e.target.value = ""
                                for (const file of files) { void upload(file) }
                            }}
                        />
                        <Button size="small" variant="outlined" startIcon={<Icon.Add />} disabled={value.length >= SETUP_FONTS_MAX} onClick={() => fileRef.current?.click()}>
                            {L.choose}
                        </Button>
                    </Box>
                    {!!value.length && <Typography variant="caption" color="text.secondary">{L.note}</Typography>}
                </Stack>
            </CardContent>
        </Card>
    )
}

/** Result on the apply screen (names maps token -> name of the chosen file) */
export const SetupFontsProgress = ({ results, names }: { results: readonly SetupFontResult[], names: Record<string, string> }) => {
    const { fonts: L, settings: { fonts: S } } = useSetupLocale()
    if (!results.length) { return null }
    return (
        <Card>
            <CardContent>
                <Stack spacing={1}>
                    <Box style={styles.row}>
                        {results.every(r => r.id) && <Icon.Success color="success" fontSize="small" />}
                        <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>{L.progress_title}</Typography>
                    </Box>
                    {results.map(r => {
                        const name = names[r.token] ?? r.token
                        return r.id
                            ? <Typography key={r.token} variant="body2" color="text.secondary">{L.installed.replace("{name}", name).replace("{fonts}", r.fonts.join(ListSeparator()))}</Typography>
                            : (
                                // The reason is a translated short phrase (the detail message is the API's English, so it is shown only when there is no translation)
                                <Alert key={r.token} severity="warning" sx={{ py: 0 }} title={r.message ?? undefined}>
                                    {L.failed.replace("{name}", name).replace("{reason}", S.reasons[r.reason ?? ""] ?? r.message ?? r.reason ?? "")}
                                </Alert>
                            )
                    })}
                </Stack>
            </CardContent>
        </Card>
    )
}
