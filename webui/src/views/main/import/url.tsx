import UseApiManager from "@_manager/api"
import { useImportLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, LinearProgress, MenuItem, Stack, TextField, Typography } from "@mui/material"
import type { AxiosError, AxiosResponse } from "axios"
import { GuessUrlService, URL_FILE_SERVICES, URL_RESOURCE_SERVICES, URL_SERVICES, UrlFilename, type UrlService } from "kazamap-shared/ingest/url_source"
import type { ImportTargets, ImportUrlInspection } from "kazamap-shared/types/import"
import { useEffect, useRef, useState } from "react"
import { ImportErrorText } from "./plan"

// Entry of importing from a URL: enter the URL -> guess the file type (can be changed) -> confirm (POST /imports/inspect;
// choose a CKAN resource, an ArcGIS layer, a WFS feature type or an OGC API collection) -> fetch a sample for the preview -> go to the same wizard as a file import (index.tsx).
// The server fetches from the URL for the import (the Plan's source is url; no file is sent).
// A sample is fetched by the browser if it is a single file that can be fetched directly (CORS passes); otherwise through the API (POST /imports/sample).
// Feature services need pages to be combined, so they always go through the API (only the first page)

/** Contents of source of the Plan (type: "url") */
export interface UrlSourceInput {
    url: string
    service: UrlService
    resource?: string
}

/** After a sample is fetched: the file (for the preview) and source of the Plan. truncated means only the head (line-based text cut at the limit, or the first page of features) */
export interface UrlPicked {
    file: File
    source: UrlSourceInput
    truncated: boolean
}

/** Line-based text (the head alone can be previewed; same as FetchUrlSample of the API) */
const LINE_FORMAT = /\.(csv|tsv|txt|tab|ndjson|jsonl)$/i

/**
  * Fetches directly from the browser (only when CORS passes; no credentials are sent). If maxBytes is exceeded, line-based text is cut at the last newline,
  * and others return null (the API refuses at the same limit, so the caller shows preview_too_large). If it cannot be fetched, throws (to switch to the API)
 */
const fetchDirect = async (url: string, maxBytes: number): Promise<{ data: Blob, name: string, truncated: boolean } | null> => {
    const res = await fetch(url, { mode: "cors", credentials: "omit", redirect: "follow" })
    if (!res.ok || !res.body) { throw new Error(`HTTP ${res.status}`) }
    const name = UrlFilename(res.url || url, res.headers.get("content-type"), res.headers.get("content-disposition"))
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) { break }
        if (size + value.length > maxBytes) {
            await reader.cancel()
            if (!LINE_FORMAT.test(name)) { return null }
            chunks.push(value.subarray(0, maxBytes - size))
            const all = new Uint8Array(maxBytes)
            let at = 0
            for (const c of chunks) { all.set(c, at); at += c.length }
            const end = all.lastIndexOf(0x0a)
            return { data: new Blob([all.subarray(0, end > 0 ? end + 1 : all.length)]), name, truncated: true }
        }
        chunks.push(value)
        size += value.length
    }
    return { data: new Blob(chunks as BlobPart[]), name, truncated: false }
}

/** API error (when received as an arraybuffer, the body is turned back into JSON) */
const apiError = (e: unknown): { reason: string | null, message: string | null } => {
    let data = (e as AxiosError<unknown>)?.response?.data as unknown
    if (data instanceof ArrayBuffer) {
        try { data = JSON.parse(new TextDecoder().decode(data)) } catch { data = null }
    }
    const d = data as { reason?: string, message?: string } | null
    return { reason: d?.reason ?? null, message: d?.message ?? (d ? null : String((e as Error)?.message ?? e)) }
}

/**
  * Field that checks a URL and fetches a sample (when the source in the entry is a URL; it is a field inside the entry).
  * initial: the URL of an AI import draft. It is put in the field, and the steps from confirmation (passing the API's check) to fetching the sample proceed automatically.
  * If it stops partway (choosing a resource, cannot be fetched), the field is left as it is for the user to continue
 */
export const UrlImport = ({ targets, onPicked, onCancel, initial }: {
    targets: ImportTargets | null | undefined
    onPicked: (picked: UrlPicked) => void
    onCancel: () => void
    initial?: UrlSourceInput
}) => {
    const L = useImportLocale()
    const LU = L.url
    const { Post, PostFirst } = UseApiManager()
    const [url, setUrl] = useState(initial?.url ?? "")
    const [service, setService] = useState<UrlService | null>(initial?.service ?? null)
    const [inspection, setInspection] = useState<ImportUrlInspection | null>(null)
    const [resource, setResource] = useState<string>("")
    const [busy, setBusy] = useState<"inspect" | "sample" | null>(null)
    const [error, setError] = useState<{ reason: string | null, message: string | null } | null>(null)

    const guessed = url.trim() ? GuessUrlService(url) : null
    const effective = service ?? guessed ?? "file"
    const disabled = targets?.url_fetch === false
    const needsResource = URL_RESOURCE_SERVICES.includes(effective)
    const chosen = inspection?.resources.find(r => r.id === resource) ?? null

    const changeUrl = (v: string) => {
        setUrl(v)
        setService(null)
        setInspection(null)
        setResource("")
        setError(null)
    }

        /** Checks (candidates of what to fetch a sample from). The result and the chosen target (null if it could not be checked) */
    const inspect = async (target = { url: url.trim(), service: effective }, want?: string): Promise<{ inspection: ImportUrlInspection, resource: string } | null> => {
        setBusy("inspect")
        setError(null)
        setInspection(null)
        try {
            const res = await PostFirst<ImportUrlInspection>("imports/inspect", target)
            if (!res) { throw new Error("no inspection") }
            const picked = want && res.resources.some(r => r.id === want) ? want : res.resource ?? (res.resources.length === 1 ? res.resources[0].id : "")
            setInspection(res)
            setResource(picked)
            return { inspection: res, resource: picked }
        } catch (e) {
            setError(apiError(e))
            return null
        } finally {
            setBusy(null)
        }
    }

        /** Name of the preview file (it becomes the default table name). If there is a chosen target (layer, resource, etc.), that name plus the extension of the format fetched */
    const nameOf = (fetched: string, target: ImportUrlInspection["resources"][number] | null) => {
        const ext = /\.[A-Za-z0-9]{1,10}$/.exec(fetched)?.[0] ?? ""
                // The name is used only for display and the default table name (InitialTableName makes it snake_case)
        const base = target?.name.replace(/\.[A-Za-z0-9]{1,10}$/, "").trim()
        return base ? `${base}${ext}` : fetched
    }

    /**
          * Fetches a sample (by default the result checked in the field and the chosen target; for the draft's automatic run, the result just checked is passed).
          * apiOnly: do not fetch directly from the browser; go only through the API (SafeFetch blocks internal destinations). For the draft's automatic run
          * (so that the browser does not send a GET to a URL the AI wrote without the user pressing; for file and CKAN resources the check does not look at the destination)
     */
    const preview = async (target = inspection, picked = resource, apiOnly = false) => {
        if (!target) { return }
        const chosen = target.resources.find(r => r.id === picked) ?? null
        const source: UrlSourceInput = { url: target.url, service: target.service, ...(picked ? { resource: picked } : {}) }
        const maxBytes = targets?.url_preview_max_bytes ?? 100 * 1024 * 1024
        setBusy("sample")
        setError(null)
        try {
                        // For a single file, first directly from the browser (if CORS passes, not through the API)
            const direct = !apiOnly && URL_FILE_SERVICES.includes(source.service) ? target.download_url ?? chosen?.url ?? null : null
            if (direct) {
                const got = await fetchDirect(direct, maxBytes).catch(() => undefined)
                if (got === null) {
                    setError({ reason: "preview_too_large", message: null })
                    return
                }
                if (got) {
                    const name = source.service === "google_sheets" && !/\.csv$/i.test(got.name) ? `${got.name.replace(/\.[^.]*$/, "")}.csv` : got.name
                    onPicked({ file: new File([got.data], nameOf(name, chosen)), source, truncated: got.truncated })
                    return
                }
            }
            const res = await Post<ArrayBuffer, true>("imports/sample", source, { responseRaw: true, responseType: "arraybuffer" }) as unknown as AxiosResponse<ArrayBuffer>
            const header = (name: string) => res.headers[name.toLowerCase()] as string | undefined
            let name = "download"
            try { name = decodeURIComponent(header("X-Import-Filename") ?? name) } catch { /* keep it as it is */ }
            onPicked({ file: new File([res.data], nameOf(name, chosen)), source, truncated: header("X-Import-Truncated") === "1" })
        } catch (e) {
            setError(apiError(e))
        } finally {
            setBusy(null)
        }
    }

        // The draft's URL is advanced automatically only once, from confirmation to fetching the sample (if a target must be chosen and is not decided, it stops at confirmation and the user chooses)
    const autoStarted = useRef(false)
    useEffect(() => {
        if (!initial || autoStarted.current || targets === undefined || disabled) { return }
        autoStarted.current = true
        void (async () => {
            const got = await inspect({ url: initial.url, service: initial.service }, initial.resource)
            if (got && (!URL_RESOURCE_SERVICES.includes(got.inspection.service) || got.resource)) { await preview(got.inspection, got.resource, true) }
        })()
        // eslint-disable-next-line react-hooks/exhaustive-deps -- only once, when the import settings (targets) arrive
    }, [initial, targets, disabled])

    const canInspect = !!url.trim() && !disabled && busy === null
    const canPreview = !!inspection && busy === null && (!needsResource || !!resource)

    return (
        <Box>
            <Stack spacing={2}>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>{LU.hint}</Typography>
                {disabled && <Alert severity="info" sx={{ whiteSpace: "pre-line" }}>{LU.disabled}</Alert>}
                <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                    <TextField
                        size="small"
                        fullWidth
                        label={LU.url}
                        placeholder="https://"
                        value={url}
                        onChange={e => changeUrl(e.target.value)}
                        onKeyDown={e => { if (e.key === "Enter" && canInspect) { void inspect() } }}
                        disabled={disabled}
                    />
                    <Button variant="outlined" startIcon={<Icon.CheckSource />} disabled={!canInspect} onClick={() => void inspect()} sx={{ flexShrink: 0, whiteSpace: "nowrap" }}>{LU.inspect}</Button>
                </Stack>
                {/* The file type is guessed from the URL, so a frame separates it so that it is clear it need not be chosen (otherwise it looks like both the URL and the file type must be entered) */}
                <Stack component="fieldset" spacing={1} sx={{ border: 1, borderColor: "divider", borderRadius: 2, p: 1.5, pt: 0.5, m: 0, minWidth: 0 }}>
                    <Typography component="legend" variant="subtitle2" sx={{ px: 0.5 }}>{LU.service_box_title}</Typography>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{LU.service_box}</Typography>
                    <TextField select size="small" value={effective} fullWidth slotProps={{ htmlInput: { "aria-label": LU.service_box_title } }}
                        onChange={e => { setService(e.target.value as UrlService); setInspection(null); setResource(""); setError(null) }}
                        helperText={service === null && guessed ? LU.service_guessed : undefined} disabled={disabled}>
                        {URL_SERVICES.map(s => <MenuItem key={s} value={s} dense>{LU.services[s]}</MenuItem>)}
                    </TextField>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{LU.service_hints[effective]}</Typography>
                </Stack>
                {busy && <LinearProgress />}
                {inspection && (
                    <Stack spacing={1}>
                        {inspection.title && <Typography variant="subtitle2">{inspection.title}</Typography>}
                        {/* For a kind with nothing to choose (a file, etc.), confirming showed nothing and looked as if it had not been pressed. Shows what to do next */}
                        {!needsResource && !inspection.title && <Alert severity="success" sx={{ py: 0 }}>{LU.inspected}</Alert>}
                        {needsResource && inspection.resources.length === 0 && <Alert severity="warning" sx={{ py: 0 }}>{LU.no_resources}</Alert>}
                        {needsResource && inspection.resources.length > 0 && (
                            <TextField select size="small" label={LU.resources[inspection.service as keyof typeof LU.resources] ?? LU.resource} value={resource}
                                onChange={e => setResource(e.target.value)}>
                                {inspection.resources.map(r => (
                                    <MenuItem key={r.id} value={r.id} dense>
                                        {r.name}
                                        {r.name !== r.id && <Typography component="span" variant="caption" sx={{ color: "text.secondary", ml: 1 }}>{r.id}</Typography>}
                                        {r.format && <Typography component="span" variant="caption" sx={{ color: "text.secondary", ml: 1 }}>{r.format}</Typography>}
                                    </MenuItem>
                                ))}
                            </TextField>
                        )}
                        {chosen?.url && <Typography variant="caption" sx={{ color: "text.secondary", wordBreak: "break-all" }}>{chosen.url}</Typography>}
                        {inspection.download_url && inspection.download_url !== inspection.url && (
                            <Typography variant="caption" sx={{ color: "text.secondary", wordBreak: "break-all" }}>{LU.download_url.replace("{url}", inspection.download_url)}</Typography>
                        )}
                    </Stack>
                )}
                {error && (
                    <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>
                        {error.reason === "preview_too_large"
                            ? LU.too_large.replace("{size}", `${Math.round((targets?.url_preview_max_bytes ?? 0) / 1024 ** 2)} MB`)
                            : error.reason ? ImportErrorText(L, error.reason) : LU.failed}
                        {error.message && <Typography variant="caption" component="div">{error.message}</Typography>}
                    </Alert>
                )}
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{LU.note}</Typography>
                <Stack direction="row" spacing={1}>
                    <Button variant="contained" startIcon={<Icon.UrlSource />} disabled={!canPreview} onClick={() => void preview()}>{LU.preview}</Button>
                    <Button onClick={onCancel}>{LU.cancel}</Button>
                </Stack>
            </Stack>
        </Box>
    )
}
