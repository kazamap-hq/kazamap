import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { ImportUpload } from "@_views/main/import/upload"
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Link, Stack, Typography } from "@mui/material"
import _ from "ansuko"
import { BASEMAP_PACKAGE_MAX_BYTES, type BasemapPackageResult, CheckBasemapPackageTarget, ParseBasemapPackage } from "kazamap-shared/helpers/basemap_package"
import type { GeneratedBasemapDef } from "kazamap-shared/plugin/types"
import type { GeneratedBasemapImportRequest } from "kazamap-shared/types/generated_basemap"
import { useRef, useState } from "react"
import { Paren } from "@_locales/punct"

// Dialog to put a ready-made blank basemap in place from its two files: the description (.json) and the map (.pmtiles). For closed networks, and for files
// written out by another kazamap (generated_basemap_export.tsx). The description is read here to show what the files are and to mark a wrong pair; the button
// still works then, and the api and tile-server decide (the sha256 is checked only there).

const styles = {
    files: {
        margin: 0,
        paddingLeft: "1.25rem",
        fontFamily: "monospace",
        fontSize: "0.8rem",
        wordBreak: "break-all",
    },
} satisfies StyleSet

/** Page that lists the files of a release on GitHub (both files are there); elsewhere the description itself */
const sourcePage = (url: string): string => url.replace(/^(https:\/\/github\.com\/[^/]+\/[^/]+\/releases)\/download\/([^/]+)\/[^/]+$/, "$1/tag/$2")

interface Props {
    /** Definition of the basemap to replace (null: closed) */
    def: GeneratedBasemapDef | null
    /** Name of the basemap */
    name: string
    onClose: () => void
    /** Starts the import with the uploaded files. Throws the failure text */
    onStart: (request: GeneratedBasemapImportRequest) => Promise<void>
}

export const GeneratedBasemapImportDialog = ({ def, name, onClose, onStart }: Props) => {
    const { settings: { generated_basemaps: L } } = useSetupLocale()
    const locale = useLocaleKey()
    const [json, setJson] = useState<{ file: File, result: BasemapPackageResult } | null>(null)
    const [pmtiles, setPmtiles] = useState<File | null>(null)
    const [sending, setSending] = useState<number | null>(null)
    const [error, setError] = useState("")
    const uploads = useRef<ImportUpload[]>([])

    const dropUploads = () => {
        uploads.current.forEach(u => void u.cancel())
        uploads.current = []
    }
    const close = () => {
        dropUploads()
        setJson(null)
        setPmtiles(null)
        setSending(null)
        setError("")
        onClose()
    }

    // The two may be chosen together or one after the other
    const choose = async (files: File[]) => {
        dropUploads()
        setError("")
        const map = files.findLast(f => /\.pmtiles$/i.test(f.name))
        if (map) { setPmtiles(map) }
        const description = files.findLast(f => /\.json$/i.test(f.name))
        if (description) {
            const result = description.size > BASEMAP_PACKAGE_MAX_BYTES
                ? { package: null, error: `larger than ${BASEMAP_PACKAGE_MAX_BYTES} bytes` }
                : ParseBasemapPackage(await description.text())
            setJson({ file: description, result })
        }
    }

    const pkg = json?.result.package
    const problem = json?.result.error
        ?? (pkg && def ? CheckBasemapPackageTarget(pkg, def) : null)
        ?? (pkg && pmtiles && pkg.bytes !== pmtiles.size ? `${pmtiles.name}: ${pmtiles.size} bytes, expected ${pkg.bytes}` : null)

    const start = async () => {
        if (!json || !pmtiles) { return }
        setError("")
        setSending(0)
        const [description, map] = uploads.current = [new ImportUpload(json.file), new ImportUpload(pmtiles)]
        const both = [description, map]
        const total = _.sum(both.map(u => u.size)) || 1
        const stops = both.map(u => u.subscribe(() => setSending(_.sum(both.map(b => b.progress * b.size)) / total)))
        try {
            const [descriptionId, mapId] = await Promise.all(both.map(u => u.done))
            await onStart({ source: "files", uploads: { description: descriptionId, pmtiles: mapId } })
            // Moved by the api, so nothing is left to cancel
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
        <Dialog open={!!def} onClose={sending === null ? close : undefined} maxWidth="sm" fullWidth>
            <DialogTitle>{L.import_title.replace("{name}", name)}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5}>
                    <Typography variant="body2" color="text.secondary">{L.import_description}</Typography>
                    {def?.prebuilt && (
                        <Typography variant="body2">
                            <Link href={sourcePage(def.prebuilt.url)} target="_blank" rel="noopener noreferrer">{L.import_source.replace("{size}", FormatBytes(def.prebuilt.bytes))}</Link>
                        </Typography>
                    )}
                    <Box>
                        <Button component="label" variant="outlined" size="small" disabled={sending !== null}>
                            {L.upload_choose}
                            <input hidden type="file" multiple accept=".json,.pmtiles" onChange={e => { void choose([...e.target.files ?? []]); e.target.value = "" }} />
                        </Button>
                    </Box>
                    {(json || pmtiles) && (
                        <Box component="ul" style={styles.files}>
                            {[json?.file, pmtiles].map(f => f && <li key={f.name}>{f.name}{Paren(FormatBytes(f.size))}</li>)}
                        </Box>
                    )}
                    {(json || pmtiles) && !(json && pmtiles) && <Alert severity="info">{json ? L.import_missing_pmtiles : L.import_missing_json}</Alert>}
                    {problem && <Alert severity="warning">{L.errors.invalid_package.replace("{detail}", problem)}</Alert>}
                    {pkg && !problem && (
                        <Typography variant="body2" color="text.secondary">
                            {L.import_summary
                                .replace("{date}", new Date(pkg.built_at).toLocaleDateString(locale.replace("_", "-")))
                                .replace("{as_of}", _.min(Object.values(pkg.built_with.masters).flatMap(m => m.as_of ? [m.as_of] : []))?.slice(0, 4) ?? "-")
                                .replace("{tiles}", pkg.tile_count.toLocaleString())
                                .replace("{size}", FormatBytes(pkg.bytes))}
                        </Typography>
                    )}
                    {sending !== null && (
                        <Box>
                            <Typography variant="caption">{L.upload_sending.replace("{percent}", String(Math.floor(sending * 100)))}</Typography>
                            <LinearProgress variant="determinate" value={sending * 100} />
                        </Box>
                    )}
                    {error && <Alert severity="error">{L.import_failed.replace("{message}", error)}</Alert>}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={close}>{L.upload_cancel}</Button>
                <Button variant="contained" disabled={sending !== null || !json || !pmtiles} onClick={() => void start()}>{L.import_start}</Button>
            </DialogActions>
        </Dialog>
    )
}
