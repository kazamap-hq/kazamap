import UseApiManager from "@_manager/api"
import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { GuideLink } from "@_components/guide"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { ImportUpload } from "@_views/main/import/upload"
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Link, Stack, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import type { GetRegionMasterDetailFilesResult } from "kazamap-shared/types/generated_basemap"
import { useRef, useState } from "react"
import { Paren } from "@_locales/punct"

// Dialog to build a blank basemap from uploaded source boundary files, for closed networks. Lists the needed file names and sources from
// GET /system/generated_basemaps/detail_files, matches the chosen files to scenarios by name, uploads them with tus (the same
// /imports/uploads as imports) and passes them as uploads to POST .../build. Missing or unlisted files only get a mark (the button still
// works; if files are missing the api job fails with missing_file).
// One whole file (e.g. the nationwide N03) can replace the per-value files (whole). The whole file is read at once, so when the api
// environment has less memory than recommended, a warning dialog appears before building (confirming builds anyway).

const styles = {
    files: {
        margin: 0,
        paddingLeft: "1.25rem",
        fontFamily: "monospace",
        fontSize: "0.8rem",
        wordBreak: "break-all",
    },
} satisfies StyleSet

interface Props {
    open: boolean
    /** Name of the basemap to build */
    name: string
    /** Endpoint listing the needed files (default: blank basemap source boundaries; search town blocks use system/geocode_places/files) */
    filesPath?: string
    /** Title (default: the blank basemap "Build {name} from source boundary files") */
    title?: string
    /** Estimate text shown before building */
    estimate: string
    onClose: () => void
    /** Starts building with the uploaded files (scenario -> upload id). Throws the failure reason */
    onStart: (uploads: Record<string, string[]>) => Promise<void>
}

export const GeneratedBasemapUploadDialog = ({ open, name, filesPath = "system/generated_basemaps/detail_files", title, estimate, onClose, onStart }: Props) => {
    const { settings: { generated_basemaps: L } } = useSetupLocale()
    const locale = useLocaleKey()
    const { GetFirst } = UseApiManager()
    const detail = useQuery({
        queryKey: ["generated_basemaps", "detail_files", filesPath],
        queryFn: () => GetFirst<GetRegionMasterDetailFilesResult>(filesPath),
        enabled: open,
        retry: false,
    })
    const [files, setFiles] = useState<File[]>([])
    const [sending, setSending] = useState<number | null>(null)
    const [error, setError] = useState("")
    const uploads = useRef<ImportUpload[]>([])
    const scenarios = (detail.data?.scenarios ?? []).map(p => ({ ...p, whole: p.whole ?? [] }))
    const memory = detail.data?.memory
    const titleOf = (t: Record<string, string>) => t[locale] ?? t.en_US ?? Object.values(t)[0] ?? ""

    // Match the chosen files to scenarios by name. If the whole file is there, read it (missing files are judged against the whole file)
    const chosen = scenarios.map(p => {
        const picked = files.filter(f => [...p.files, ...p.whole].some(n => n.name === f.name))
        const whole = !!p.whole.length && p.whole.every(n => picked.some(f => f.name === n.name))
        return { scenario: p, files: picked, whole }
    }).filter(c => c.files.length)
    const missing = chosen.flatMap(c => (c.whole ? c.scenario.whole : c.scenario.files).filter(n => !c.files.some(f => f.name === n.name)).map(n => n.name))
    const unknown = files.filter(f => !scenarios.some(p => [...p.files, ...p.whole].some(n => n.name === f.name))).map(f => f.name)
    // Reading the whole file at once, with less memory than recommended
    const lowMemory = chosen.some(c => c.whole) && !!memory?.bytes && memory.bytes < memory.recommended_bytes
    const [memoryWarning, setMemoryWarning] = useState(false)

    const close = () => {
        uploads.current.forEach(u => void u.cancel())
        uploads.current = []
        setFiles([])
        setSending(null)
        setError("")
        setMemoryWarning(false)
        onClose()
    }

    const start = async () => {
        setError("")
        setSending(0)
        const started = chosen.map(c => ({ scenario: c.scenario.scenario, uploads: c.files.map(f => new ImportUpload(f)) }))
        uploads.current = started.flatMap(s => s.uploads)
        const total = _.sum(uploads.current.map(u => u.size)) || 1
        const update = () => setSending(_.sum(uploads.current.map(u => u.progress * u.size)) / total)
        const stops = uploads.current.map(u => u.subscribe(update))
        try {
            const ids = await Promise.all(started.map(async s => [s.scenario, await Promise.all(s.uploads.map(u => u.done))] as const))
            await onStart(Object.fromEntries(ids))
            uploads.current = []
            close()
        } catch (e) {
            setError(String((e as Error)?.message ?? e))
            setSending(null)
        } finally {
            stops.forEach(stop => stop())
        }
    }

    return (
        <Dialog open={open} onClose={sending === null ? close : undefined} maxWidth="sm" fullWidth>
            <DialogTitle>{title ?? L.upload_title.replace("{name}", name)}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5}>
                    <Typography variant="body2" color="text.secondary">{L.upload_description}</Typography>
                    {detail.isPending && <LinearProgress />}
                    {detail.isError && <Alert severity="error">{L.upload_files_failed.replace("{message}", String((detail.error as Error)?.message ?? detail.error))}</Alert>}
                    {scenarios.map(p => (
                        <Box key={p.scenario}>
                            <Typography variant="body2" sx={{ fontWeight: 700 }}>{titleOf(p.title)}</Typography>
                            <Typography variant="caption" color="text.secondary">{L.upload_approx.replace("{size}", FormatBytes(p.approx_bytes))}</Typography>
                            <Box component="ul" style={styles.files}>
                                {p.files.map(f => (
                                    <li key={f.name}><Link href={f.url} target="_blank" rel="noopener noreferrer">{f.name}</Link></li>
                                ))}
                            </Box>
                            {!!p.whole.length && (
                                <>
                                    <Typography variant="caption" color="text.secondary">{L.upload_whole}</Typography>
                                    <Box component="ul" style={styles.files}>
                                        {p.whole.map(f => (
                                            <li key={f.name}><Link href={f.url} target="_blank" rel="noopener noreferrer">{f.name}</Link></li>
                                        ))}
                                    </Box>
                                </>
                            )}
                        </Box>
                    ))}
                    <Box>
                        <Button component="label" variant="outlined" size="small" disabled={sending !== null || !scenarios.length}>
                            {L.upload_choose}
                            <input hidden type="file" multiple onChange={e => { setFiles([...e.target.files ?? []]); e.target.value = "" }} />
                        </Button>
                    </Box>
                    {!!files.length && (
                        <Box component="ul" style={styles.files}>
                            {files.map(f => <li key={f.name}>{f.name}{Paren(FormatBytes(f.size))}</li>)}
                        </Box>
                    )}
                    {!!missing.length && <Alert severity="warning">{L.upload_missing.replace("{names}", missing.join(", "))}</Alert>}
                    {!!unknown.length && <Alert severity="info">{L.upload_unknown.replace("{names}", unknown.join(", "))}</Alert>}
                    <Typography variant="caption" color="text.secondary">{estimate}</Typography>
                    {sending !== null && (
                        <Box>
                            <Typography variant="caption">{L.upload_sending.replace("{percent}", String(Math.floor(sending * 100)))}</Typography>
                            <LinearProgress variant="determinate" value={sending * 100} />
                        </Box>
                    )}
                    {error && <Alert severity="error">{L.upload_failed.replace("{message}", error)}</Alert>}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={close}>{L.upload_cancel}</Button>
                <Button variant="contained" disabled={sending !== null || !chosen.length} onClick={() => lowMemory ? setMemoryWarning(true) : void start()}>{L.upload_start}</Button>
            </DialogActions>
            {/* Warning when memory is low for reading the whole file at once (confirming builds anyway) */}
            <Dialog open={memoryWarning} onClose={() => setMemoryWarning(false)} maxWidth="xs" fullWidth>
                <DialogTitle>{L.memory_title}</DialogTitle>
                <DialogContent>
                    <Typography variant="body2">
                        {L.memory_body
                            .replace("{memory}", memory?.bytes ? FormatBytes(memory.bytes) : "-")
                            .replace("{recommended}", memory ? FormatBytes(memory.recommended_bytes) : "-")}
                    </Typography>
                    {/* Blank basemap section of the guide */}
                    <Box sx={{ mt: 1 }}><GuideLink guide="system-settings" section="8.2" /></Box>
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setMemoryWarning(false)}>{L.memory_back}</Button>
                    <Button color="warning" variant="contained" onClick={() => { setMemoryWarning(false); void start() }}>{L.memory_continue}</Button>
                </DialogActions>
            </Dialog>
        </Dialog>
    )
}
