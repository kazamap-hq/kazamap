import UseApiManager from "@_manager/api"
import * as Icon from "@_resources/icons"
import { useSetupLocale } from "@_src/locales/helper"
import { FormatBytes } from "@_views/main/common/format_bytes"
import { DownloadText } from "@_views/main/style_export/build"
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Stack, Typography } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import type { GetGeneratedBasemapPackageResult } from "kazamap-shared/types/generated_basemap"
import { GeneratedErrorText, GeneratedRequestError } from "./generated_basemap_progress"
import { Paren } from "@_locales/punct"

// Dialog to write out the served blank basemap as two files (the description and the PMTiles), to put it in place in another kazamap
// (generated_basemap_import.tsx). One button per file, because browsers may block a second download started by one click.

/** Plain text of an attribution, which may be HTML (parsed without running or loading anything) */
const plainText = (html: string): string => new DOMParser().parseFromString(html, "text/html").body.textContent ?? ""

/** id is the basemap to write out (null: closed) */
export const GeneratedBasemapExportDialog = ({ id, name, onClose }: { id: string | null, name: string, onClose: () => void }) => {
    const { settings: { generated_basemaps: L } } = useSetupLocale()
    const { GetFirst } = UseApiManager()
    const result = useQuery({
        queryKey: ["generated_basemaps", "package", id],
        queryFn: () => GetFirst<GetGeneratedBasemapPackageResult>(`system/generated_basemaps/${encodeURIComponent(id!)}/package`)
            .catch(e => { throw new Error(GeneratedErrorText(L, GeneratedRequestError(e))) }),
        enabled: !!id,
        // The served version may have been replaced since the dialog was last open
        gcTime: 0,
        refetchOnWindowFocus: false,
        retry: false,
    })
    const pkg = result.data?.package

    return (
        <Dialog open={!!id} onClose={onClose} maxWidth="sm" fullWidth>
            <DialogTitle>{L.export_title.replace("{name}", name)}</DialogTitle>
            <DialogContent>
                <Stack spacing={1.5} sx={{ alignItems: "flex-start" }}>
                    <Typography variant="body2" color="text.secondary">{L.export_description}</Typography>
                    {result.isPending && <LinearProgress sx={{ width: "100%" }} />}
                    {result.isError && <Alert severity="error">{L.export_failed.replace("{message}", (result.error as Error).message)}</Alert>}
                    {pkg && (
                        <>
                            <Button variant="outlined" startIcon={<Icon.Download />} onClick={() => DownloadText(JSON.stringify(pkg, null, 2), `${pkg.basemap_id}.json`, "application/json")}>
                                {L.export_json}
                            </Button>
                            <Button variant="outlined" startIcon={<Icon.Download />} component="a" href={result.data!.url} download={pkg.file}>
                                {L.export_pmtiles}{Paren(FormatBytes(pkg.bytes))}
                            </Button>
                            <Typography variant="caption" color="text.secondary">{L.export_attribution.replace("{attribution}", plainText(pkg.attribution))}</Typography>
                        </>
                    )}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{L.export_close}</Button>
            </DialogActions>
        </Dialog>
    )
}
