import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useMainLocale, useShareLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogContentText, FormControlLabel, IconButton, InputAdornment, Stack, TextField, Tooltip, Typography } from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { Layer, LayerUpdateRequest } from "kazamap-shared/types/layers"
import type { PublicLinkState, PublicLinkUpdateRequest } from "kazamap-shared/types/shares"
import { useEffect, useRef, useState } from "react"
import { CopyText } from "../api_keys"
import { LayerTileColumnsDialog, TileColumnsSummary } from "../layer/tile_columns"
import { useLayers } from "../map/utils"
import { useAuthRoles } from "../auth_roles"

// Public link section of the share dialog (/p/<token>, opens without sign-in).
// Create, copy, regenerate and turn off. When disabled in system settings, links cannot be created (and a note says existing ones do not open).
// Copy shows one URL when the screen URL (the api's public_url) matches the current origin, two only when they differ.
// SECURITY (public link): in strict mode, turning a link off offers to make the tiles of its layers private again (make_private;
// unchecked by default, so they stay public). The tile columns of the layers it shows (readable by anyone) are listed, and for
// your own layers "Limit columns" can be opened (PublicLinkState.tile_columns).

/** Screen path of a public link (the page URL, not the api's /public/:token) */
export const PublicLinkPath = (token: string) => `/p/${token}`

export const PublicLinkSection = ({ kind, uid, onChanged }: { kind: "map" | "layer", uid: string, onChanged?: (op: PublicLinkUpdateRequest["op"]) => void }) => {
    const L = useShareLocale()
    const { layer_save: LS } = useMainLocale()
    const { GetFirst, Put } = UseApiManager()
    const queryClient = useQueryClient()
    const path = `${kind === "map" ? "maps" : "layers"}/${encodeURIComponent(uid)}/share/public`
    const key = ["share_public", kind, uid]
    const stateQuery = useQuery({ queryKey: key, queryFn: () => GetFirst<PublicLinkState>(path), gcTime: 0 })
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState<{ severity: "success" | "error", text: string } | null>(null)
    const state = stateQuery.data
    const strict = useAuthRoles().data?.strict === true

    const errorText = (reason: string | undefined) => (reason && reason in L.errors ? L.errors[reason as keyof typeof L.errors] : L.errors.failed)

    const update = async (op: PublicLinkUpdateRequest["op"], makePrivate = false) => {
        setBusy(true)
        setNotice(null)
        try {
            const body: PublicLinkUpdateRequest = makePrivate ? { op, make_private: true } : { op }
            const res = await Put<PublicLinkState & { reason?: string }, true>(path, body, { responseRaw: true as const, validateStatus: () => true })
            if (res.status !== 200) {
                setNotice({ severity: "error", text: errorText((res.data as { reason?: string } | undefined)?.reason) })
                return
            }
            onChanged?.(op)
            const fresh = await GetFirst<PublicLinkState>(path)
            if (fresh) { queryClient.setQueryData(key, fresh) }
        } catch (e) {
            console.error("[PUBLIC_LINK]", "update failed", e)
            setNotice({ severity: "error", text: L.errors.failed })
        } finally {
            setBusy(false)
        }
    }
    const confirmed = async (text: string, op: PublicLinkUpdateRequest["op"]) => {
        if (await getDialog().confirm(text)) { await update(op) }
    }
    // Turn-off confirmation (with a "make private again" checkbox in strict mode; the shared confirm dialog cannot hold a checkbox)
    const [stopping, setStopping] = useState(false)
    const [makePrivate, setMakePrivate] = useState(false)
    const openStop = () => {
        setMakePrivate(false)
        setStopping(true)
    }
    const stop = () => {
        setStopping(false)
        void update("disable", strict && makePrivate)
    }
    // After a copy, that button's icon turns into a check for a moment (pressing again copies again). Only failures get a message
    const [copiedUrl, setCopiedUrl] = useState<string | null>(null)
    const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
    useEffect(() => () => clearTimeout(copiedTimer.current), [])
    const copy = async (url: string) => {
        clearTimeout(copiedTimer.current)
        if (await CopyText(url)) {
            setNotice(null)
            setCopiedUrl(url)
            copiedTimer.current = setTimeout(() => setCopiedUrl(null), 2000)
        } else {
            setCopiedUrl(null)
            setNotice({ severity: "error", text: L.public_link.copy_failed })
        }
    }

    // "Limit columns" only for your own layers. Admins limit other users' layers from All in the layer list
    const layers = useLayers()
    const ownLayerOf = (uid: string) => layers.data?.find(l => l.uid === uid && l.access === "owner") ?? null
    const [editing, setEditing] = useState<Layer | null>(null)
    const saveTileColumns = async (layer: Layer, value: string[] | null) => {
        setBusy(true)
        setNotice(null)
        try {
            const res = await Put<{ reason?: string }, true>(`layers/${encodeURIComponent(layer.uid)}`,
                { base_created_at: layer.updated_at, tile_columns: value } satisfies LayerUpdateRequest, { responseRaw: true as const, validateStatus: () => true })
            void queryClient.invalidateQueries({ queryKey: ["layers"] })
            if (res.status !== 200) {
                const reason = res.data?.reason
                setNotice({ severity: "error", text: reason && reason in LS.errors ? LS.errors[reason as keyof typeof LS.errors] : L.errors.failed })
                return false
            }
            const fresh = await GetFirst<PublicLinkState>(path)
            if (fresh) { queryClient.setQueryData(key, fresh) }
            return true
        } catch (e) {
            console.error("[PUBLIC_LINK]", "tile_columns failed", e)
            setNotice({ severity: "error", text: L.errors.failed })
            return false
        } finally {
            setBusy(false)
        }
    }

    // Screen URLs: the public_url known to the api and the current origin. One when they are the same
    const origins = state ? [...new Set([window.location.origin, ...(state.app_origin ? [state.app_origin] : [])])] : []
    const urls = state?.token ? origins.map(o => `${o}${PublicLinkPath(state.token!)}`) : []
    // When links cannot be created (disabled, or no role in strict mode), only an existing link is shown (it can still be copied and turned off)
    const canCreate = !!state && state.allowed && !state.role_required

    const urlField = (url: string, label?: string) => (
        <TextField key={url} size="small" fullWidth label={label} value={url}
            slotProps={{
                htmlInput: { readOnly: true, "aria-label": L.public_link.title, onFocus: (e: React.FocusEvent<HTMLInputElement>) => e.target.select() },
                input: {
                    endAdornment: (
                        <InputAdornment position="end">
                            <Tooltip title={copiedUrl === url ? L.public_link.copied : L.public_link.copy}>
                                <IconButton size="small" aria-label={L.public_link.copy} onClick={() => void copy(url)}>
                                    {copiedUrl === url ? <Icon.Done fontSize="small" color="success" /> : <Icon.Copy fontSize="small" />}
                                </IconButton>
                            </Tooltip>
                        </InputAdornment>
                    ),
                },
            }}
        />
    )

    return (
        <Box>
            <Typography variant="subtitle2">{L.public_link.title}</Typography>
            <Typography variant="caption" color="text.secondary">{L.public_link.help}</Typography>
            {stateQuery.isLoading && <Box sx={{ py: 1 }}><CircularProgress size={18} /></Box>}
            {stateQuery.isError && <Alert severity="error" sx={{ mt: 1 }}>{L.errors.load_failed}</Alert>}
            {state && (
                <Stack spacing={1} sx={{ mt: 1 }}>
                    {!state.allowed && <Alert severity="warning">{L.public_link.disabled}</Alert>}
                    {state.allowed && state.role_required && <Alert severity="warning">{L.public_link.role_required}</Alert>}
                    {strict && canCreate && <Typography variant="caption" color="text.secondary">{L.public_link.strict_note}</Typography>}
                    {urls.map((url, i) => urlField(url, i === 0 ? undefined : L.public_link.another_origin))}
                    {!!state.tile_columns?.length && (
                        <Stack spacing={0.5}>
                            <Typography variant="caption" color="text.secondary">{L.public_link.readable_columns}</Typography>
                            {state.tile_columns.map(t => {
                                const own = ownLayerOf(t.layer_uid)
                                return (
                                    <TileColumnsSummary key={t.layer_uid} name={kind === "map" ? t.name : undefined} all={t.all} columns={t.columns} inline
                                        onEdit={own ? () => setEditing(own) : undefined} />
                                )
                            })}
                        </Stack>
                    )}
                    <Stack direction="row" spacing={1}>
                        {!state.token && <Button size="small" variant="outlined" disabled={busy || !canCreate} onClick={() => void update("enable")}>{L.public_link.create}</Button>}
                        {state.token && (
                            <>
                                <Button size="small" disabled={busy || !canCreate} onClick={() => void confirmed(L.public_link.regenerate_confirm, "regenerate")}>{L.public_link.regenerate}</Button>
                                <Button size="small" color="warning" disabled={busy} onClick={openStop}>{L.public_link.stop}</Button>
                            </>
                        )}
                    </Stack>
                    {notice && <Alert severity={notice.severity}>{notice.text}</Alert>}
                </Stack>
            )}
            {editing && (
                <LayerTileColumnsDialog key={editing.uid} layer={editing} busy={busy} onClose={() => setEditing(null)} onSave={value => saveTileColumns(editing, value)} />
            )}
            <Dialog open={stopping} onClose={() => setStopping(false)} maxWidth="xs" fullWidth>
                <DialogContent>
                    <DialogContentText>{L.public_link.stop_confirm}</DialogContentText>
                    {strict && (
                        <FormControlLabel
                            sx={{ mt: 1 }}
                            control={<Checkbox size="small" checked={makePrivate} onChange={(_e, v) => setMakePrivate(v)} />}
                            label={<Typography variant="body2">{kind === "map" ? L.public_link.make_private_map : L.public_link.make_private_layer}</Typography>}
                        />
                    )}
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => setStopping(false)}>{L.public_link.cancel}</Button>
                    <Button color="warning" variant="contained" onClick={stop}>{L.public_link.stop}</Button>
                </DialogActions>
            </Dialog>
        </Box>
    )
}
