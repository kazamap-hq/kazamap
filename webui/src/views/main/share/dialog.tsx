import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useShareLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import {
    Alert, Autocomplete, Box, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, FormControl, FormLabel, IconButton,
    MenuItem, Radio, RadioGroup, Select, Stack, TextField, Tooltip, Typography, alpha,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { AiDraftShareBody } from "kazamap-shared/types/ai"
import type { MapDoc } from "kazamap-shared/types/maps"
import {
    type ShareAccess, type ShareCheck, type ShareState, type ShareUpdateRequest, SHARE_CANDIDATE_MIN_LENGTH,
} from "kazamap-shared/types/shares"
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { PublicLinkSection } from "./public_link_section"
import { useAllLayers } from "../map/utils"
import { type Candidate, candidateName, rememberRecent, useCandidateSearch } from "./candidates"
import { useAuthRoles } from "../auth_roles"

// Share dialog for maps and layers.
// - One radio choice: not shared / everyone: view / everyone: edit / chosen users (view or edit per user). Layers also have "Hide SQL".
//   "Everyone" and "chosen users" are never kept together: choosing one drops the other on save (switching back restores it on screen).
// - Candidates match part of a name or email (from 2 characters). Before typing, recently shared users (up to 10 in localStorage).
// - After an update, says "n users cannot see some layers" without blocking (GET .../share/check; in simple mode only layers whose
//   source table the user's role cannot see). Simple mode also shows a one-line "visible with your privileges" note.
// - Saving is one PUT with "Update sharing" (a draft is kept). The removal message appears only when something is removed.
// SECURITY (sharing): this dialog only edits the share draft; who can see what is decided by the api (share check, LAYER_GRANTS).
// When changing: do not treat the warnings here as enforcement.

interface UserDraft { user_uid: string, name: string, email: string | null, access: ShareAccess, hide_sql: boolean, disabled: boolean }
interface Draft { all: ShareAccess | null, all_hide_sql: boolean, users: UserDraft[] }
type Mode = "none" | "all_view" | "all_edit" | "users"

const modeOf = (d: Draft): Mode => (d.all === "edit" ? "all_edit" : d.all === "view" ? "all_view" : d.users.length ? "users" : "none")
/** Shapes the share for saving by the chosen audience (everyone: no individual users; chosen / not shared: no everyone) */
const effectiveOf = (d: Draft, mode: Mode): Draft => ({
    all: mode === "all_view" ? "view" : mode === "all_edit" ? "edit" : null,
    all_hide_sql: mode === "all_view" || mode === "all_edit" ? d.all_hide_sql : false,
    users: mode === "users" ? d.users : [],
})

const draftOf = (s: ShareState): Draft => ({
    all: s.all,
    all_hide_sql: s.all_hide_sql,
    users: s.users.map(u => ({ user_uid: u.user_uid, name: u.name ?? u.email ?? u.user_uid, email: u.email, access: u.access, hide_sql: u.hide_sql ?? false, disabled: u.disabled })),
})

/** Applies an AI share draft to the current share (anything the draft omits is unchanged) */
type ShareProposal = Pick<AiDraftShareBody, "all" | "all_hide_sql" | "add_users" | "remove_users">
const applyProposal = (d: Draft, p: ShareProposal): Draft => {
    let users = d.users.filter(u => !p.remove_users?.includes(u.user_uid))
    for (const a of p.add_users ?? []) {
        const was = users.find(u => u.user_uid === a.user_uid)
        const row: UserDraft = { user_uid: a.user_uid, name: a.name, email: a.email, access: a.access, hide_sql: a.hide_sql ?? was?.hide_sql ?? false, disabled: was?.disabled ?? false }
        users = was ? users.map(u => u.user_uid === a.user_uid ? row : u) : [...users, row]
    }
    return { all: p.all === undefined ? d.all : p.all === "none" ? null : p.all, all_hide_sql: p.all_hide_sql ?? d.all_hide_sql, users }
}

export const ShareDialog = ({ kind, uid, name, hasSql = false, onClose, proposal, band, onSaved, onPublicLink }: {
    kind: "map" | "layer"
    uid: string
    name: string
    /** Query layer (has SQL). Shows "Hide SQL" */
    hasSql?: boolean
    onClose: () => void
    /** AI share draft (applied once on open; unsaved until saved) */
    proposal?: ShareProposal
    /** Banner at the top of the dialog (that this is an AI draft) */
    band?: ReactNode
    /** Called after saving (edited: the draft was changed before saving) */
    onSaved?: (edited: boolean) => void
    /** Called after the public link was created, regenerated or turned off */
    onPublicLink?: (op: "enable" | "regenerate" | "disable") => void
}) => {
    const L = useShareLocale()
    const { GetFirst, Put } = UseApiManager()
    const queryClient = useQueryClient()
    const roles = useAuthRoles().data
    const base = `${kind === "map" ? "maps" : "layers"}/${encodeURIComponent(uid)}`

    const stateQuery = useQuery({ queryKey: ["share", kind, uid], queryFn: () => GetFirst<ShareState>(`${base}/share`), gcTime: 0 })
    // Number of layers on the map ("n layers are also shared for viewing")
    const mapQuery = useQuery({ queryKey: ["share_map_doc", uid], enabled: kind === "map", queryFn: () => GetFirst<MapDoc>(base), gcTime: 0 })

    // Values being edited on screen (the saved share when not edited)
    const [edited, setEdited] = useState<Draft | null>(null)
    const [busy, setBusy] = useState(false)
    // Save result (green on success, red on failure) and, after success, a yellow warning about users who cannot see some layers.
    // Shown separately from the success so it is clear the save worked.
    const [notice, setNotice] = useState<{ severity: "success" | "error", text: string, warnings?: string[] } | null>(null)
    const original = stateQuery.data
    // Per-user "cannot see" marks. Read on open and after saving (reopening picks up role changes too)
    const checkKey = ["share_check", kind, uid]
    const checkFn = () => GetFirst<ShareCheck>(`${base}/share/check`).catch(() => undefined)
    const checkQuery = useQuery({ queryKey: checkKey, enabled: !!original?.users.length, queryFn: checkFn, gcTime: 0 })
    const [pickedMode, setPickedMode] = useState<Mode | null>(null)
    const rawDraft = edited ?? (original ? draftOf(original) : null)
    const mode: Mode = pickedMode ?? (rawDraft ? modeOf(rawDraft) : "none")
    // The draft shaped by the chosen audience. dirty, saving and the removal check all use it
    const draft = rawDraft ? effectiveOf(rawDraft, mode) : null
    // The user list has a max height and scrolls inside. Added users go to the end, so it scrolls to the end when it grows
    const userListRef = useRef<HTMLDivElement>(null)
    const userCount = useRef(0)
    useEffect(() => {
        const n = rawDraft?.users.length ?? 0
        if (n > userCount.current && userCount.current > 0) { userListRef.current?.scrollTo({ top: userListRef.current.scrollHeight }) }
        userCount.current = n
    }, [rawDraft?.users.length])
    const setDraft = (change: (d: Draft) => Draft) => {
        // Clear the previous result once editing starts (it no longer matches the screen)
        setNotice(null)
        setEdited(prev => {
            const current = prev ?? (original ? draftOf(original) : null)
            return current ? change(current) : prev
        })
    }

    const dirty = useMemo(() => !!original && !!draft && JSON.stringify(effectiveOf(draftOf(original), modeOf(draftOf(original)))) !== JSON.stringify(draft), [original, draft])
    const removing = !!original && !!draft && (
        (!!original.all && !draft.all) || original.users.some(u => !draft.users.some(d => d.user_uid === u.user_uid))
    )
    // Sharing a map only passes on the map owner's own layers (the api's LAYER_GRANTS). Layer owners are looked up with
    // GET /layers?all=1 (admins get everyone's; others get their own and shared ones, which includes the owner's layers).
    const layersQuery = useAllLayers(kind === "map")
    const layerCount = useMemo(() => {
        const owner = mapQuery.data?.created_user_uid
        if (!owner || !layersQuery.data) { return 0 }
        const owned = new Set(layersQuery.data.filter(l => l.created_user_uid === owner).map(l => l.uid))
        return (mapQuery.data?.layers ?? []).filter(l => !l.missing && owned.has(l.layer_uid)).length
    }, [mapQuery.data, layersQuery.data])

    // Apply the AI draft (once, after the share is loaded; a draft that adds users switches to "chosen users").
    // The applied shape is used to tell whether it was edited before saving.
    const proposed = useRef<string | null>(null)
    useEffect(() => {
        if (!proposal || !original || proposed.current !== null) { return }
        const applied = applyProposal(draftOf(original), proposal)
        const m: Mode = proposal.add_users?.length ? "users" : modeOf(applied)
        proposed.current = JSON.stringify(effectiveOf(applied, m))
        setEdited(applied)
        setPickedMode(m)
    }, [proposal, original])

    // Candidate users
    const [input, setInput] = useState("")
    const [unknownUids, setUnknownUids] = useState<string[]>([])
    // Row whose permission menu is open (highlighted to show whose row is being changed)
    const [activeUid, setActiveUid] = useState<string | null>(null)
    const { searchable, options: candidates } = useCandidateSearch(input)
    const taken = new Set(rawDraft?.users.map(u => u.user_uid))
    const options = candidates.filter(c => !taken.has(c.uid))

    // "Cannot see" marks, for users in the saved share only (users just added on screen are not checked until saved)
    const markOf = (userUid: string) => {
        // Users the API rejected on save (disabled or missing; uid in detail) get a red mark
        if (unknownUids.includes(userUid)) {
            return <Tooltip title={L.users.unknown_mark} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}><Icon.Error color="error" fontSize="small" aria-label={L.users.unknown_mark} /></Tooltip>
        }
        const check = checkQuery.data
        // Users with no chosen role: in strict mode they cannot see it now (they can after choosing one). In simple mode they can now,
        // but may not with the role they choose.
        const roleRequiredMark = roles && !roles.strict ? L.users.role_required_mark_simple : L.users.role_required_mark
        // In strict mode a user with no allowed role cannot choose one themselves (an administrator assigns it)
        const text = check?.no_role_uids?.includes(userUid) ? L.users.no_role_mark
            : check?.role_required_uids?.includes(userUid) ? roleRequiredMark : check?.blocked_uids?.includes(userUid) ? L.users.blocked_mark : null
        return text && original?.users.some(o => o.user_uid === userUid)
            ? <Tooltip title={text}><Icon.Warning color="warning" fontSize="small" aria-label={text} /></Tooltip>
            : null
    }
    const patchUser = (userUid: string, patch: Partial<UserDraft>) =>
        setDraft(d => ({ ...d, users: d.users.map(u => u.user_uid === userUid ? { ...u, ...patch } : u) }))
    const addUser = (c: Candidate) =>
        setDraft(d => !d.users.some(u => u.user_uid === c.uid) ? { ...d, users: [...d.users, { user_uid: c.uid, name: candidateName(c), email: c.email, access: "view", hide_sql: false, disabled: false }] } : d)

    // Text typed in the add field also filters the user list below (no separate field to search users already added)
    const matchesInput = (u: { name: string, email?: string | null }) => {
        const q = input.trim().toLowerCase()
        return !q || u.name.toLowerCase().includes(q) || !!u.email?.toLowerCase().includes(q)
    }

    const errorText = (reason: string | undefined) => (reason && reason in L.errors ? L.errors[reason as keyof typeof L.errors] : L.errors.failed)

    // Confirmation text: who loses access (everyone, and removed users). When many, the first 3 plus "and n more"
    const removalText = () => {
        if (!draft || !original) { return "" }
        const names = [
            ...(original.all && !draft.all ? [L.all.label] : []),
            ...draftOf(original).users.filter(u => !draft.users.some(d => d.user_uid === u.user_uid)).map(u => u.name),
        ]
        const shown = names.length > 4 ? [...names.slice(0, 3), L.removal_more.replace("{n}", String(names.length - 3))] : names
        return L.removal_confirm.replace("{names}", shown.join(L.removal_names_sep))
    }

    const save = async () => {
        if (!draft || !original) { return }
        // If anyone is removed from the share, confirm once before saving (x only edits the draft, so ask here where removal takes effect)
        if (removing && !await getDialog().confirm(removalText(), { title: L.removal_confirm_title, okLabel: L.removal_ok, okProps: { color: "error" } })) { return }
        setBusy(true)
        setNotice(null)
        try {
            const body: ShareUpdateRequest = {
                all: draft.all,
                ...(hasSql ? { all_hide_sql: draft.all ? draft.all_hide_sql : false } : {}),
                users: draft.users.map(u => ({ user_uid: u.user_uid, access: u.access, ...(hasSql ? { hide_sql: u.hide_sql } : {}) })),
            }
            const res = await Put<{ reason?: string }, true>(`${base}/share`, body, { responseRaw: true as const, validateStatus: () => true })
            if (res.status !== 200) {
                const data = res.data as { reason?: string, detail?: unknown } | undefined
                setUnknownUids(data?.reason === "unknown_user" && Array.isArray(data.detail) ? data.detail.filter((d): d is string => typeof d === "string") : [])
                setNotice({ severity: "error", text: errorText(data?.reason) })
                return
            }
            setUnknownUids([])
            onSaved?.(proposed.current !== null && proposed.current !== JSON.stringify(draft))
            rememberRecent(draft.users.filter(u => !original.users.some(o => o.user_uid === u.user_uid)).map(u => ({ uid: u.user_uid, display_name: u.name, email: u.email })))
            void queryClient.invalidateQueries({ queryKey: ["maps"] })
            void queryClient.invalidateQueries({ queryKey: ["layers"] })
            const fresh = await GetFirst<ShareState>(`${base}/share`)
            if (fresh) { queryClient.setQueryData(["share", kind, uid], fresh) }
            setEdited(null)
            setPickedMode(null)
            // Warn about users who cannot see some layers, without blocking (strict mode: layers that cannot be granted; simple mode:
            // layers whose source table the user's role cannot see). No warning when it cannot be checked.
            let check: ShareCheck | undefined
            if (draft.users.length) {
                check = await queryClient.fetchQuery({ queryKey: checkKey, queryFn: checkFn, staleTime: 0 })
            }
            const warnings = [
                check?.role_required_users ? (roles && !roles.strict ? L.role_required_users_simple : L.role_required_users).replace("{n}", check.role_required_users.toLocaleString()) : "",
                check?.no_role_users ? L.no_role_users.replace("{n}", check.no_role_users.toLocaleString()) : "",
                check?.blocked_users ? L.blocked_users.replace("{n}", check.blocked_users.toLocaleString()) : "",
            ].filter(Boolean)
            setNotice({ severity: "success", text: L.saved, warnings })
        } catch (e) {
            console.error("[SHARE_DIALOG]", "save failed", e)
            setNotice({ severity: "error", text: L.errors.failed })
        } finally {
            setBusy(false)
        }
    }

    const accessSelect = (value: ShareAccess | null, onChange: (v: ShareAccess | null) => void, allowNone: boolean, label: string, rowUid?: string) => (
        <Select size="small" value={value ?? "none"} disabled={busy} inputProps={{ "aria-label": label }}
            sx={{ minWidth: 88, typography: "body2", "& .MuiSelect-select": { py: 0.5, pl: 1.25 } }}
            onOpen={() => rowUid && setActiveUid(rowUid)} onClose={() => setActiveUid(null)}
            onChange={e => onChange(e.target.value === "none" ? null : e.target.value as ShareAccess)}>
            {allowNone && <MenuItem value="none">{L.access.none}</MenuItem>}
            <MenuItem value="view">{L.access.view}</MenuItem>
            <MenuItem value="edit">{L.access.edit}</MenuItem>
        </Select>
    )

    return (
        <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
            <DialogTitle>{L.title[kind].replace("{name}", name)}</DialogTitle>
            {band}
            <DialogContent>
                {stateQuery.isLoading && <Box sx={{ py: 3, textAlign: "center" }}><CircularProgress size={24} /></Box>}
                {stateQuery.isError && <Alert severity="error">{L.errors.load_failed}</Alert>}
                {draft && (
                    <Stack spacing={2} sx={{ pt: 0.5 }}>
                        <Typography variant="caption" color="text.secondary">{L.view_note}</Typography>
                        {kind === "map" && layerCount > 0 && <Alert severity="info">{L.map_layers.replace("{n}", layerCount.toLocaleString())}</Alert>}
                        {roles && !roles.strict && <Typography variant="caption" color="text.secondary">{L.simple_mode}</Typography>}

                        <FormControl disabled={busy}>
                            <FormLabel sx={{ typography: "subtitle2" }}>{L.mode.title}</FormLabel>
                            <RadioGroup row value={mode} onChange={e => { setNotice(null); setPickedMode(e.target.value as Mode) }}>
                                {(["none", "all_view", "all_edit", "users"] as const).map(m => (
                                    <FormControlLabel key={m} value={m} control={<Radio size="small" />} label={<Typography variant="body2">{L.mode[m]}</Typography>} />
                                ))}
                            </RadioGroup>
                            {(mode === "all_view" || mode === "all_edit") && <Typography variant="caption" color="text.secondary">{L.mode.all_help}</Typography>}
                            {mode === "users" && <Typography variant="caption" color="text.secondary">{L.mode.users_help}</Typography>}
                            {hasSql && (mode === "all_view" || mode === "all_edit") && (
                                <FormControlLabel
                                    control={<Checkbox size="small" checked={draft.all_hide_sql} disabled={busy} onChange={(_e, v) => setDraft(d => ({ ...d, all_hide_sql: v }))} />}
                                    label={<Typography variant="body2">{L.hide_sql}</Typography>}
                                />
                            )}
                        </FormControl>

                        {mode === "users" && <Box>
                            <Autocomplete<Candidate, false, false, false>
                                size="small"
                                options={options}
                                value={null}
                                inputValue={input}
                                // The typed text also filters the list below. Clearing it on blur would change the list height and move the button being clicked
                                clearOnBlur={false}
                                onInputChange={(_e, v, reason) => { if (reason !== "reset") { setInput(v) } }}
                                onChange={(_e, c) => { if (c) { addUser(c); setInput("") } }}
                                getOptionLabel={c => candidateName(c)}
                                getOptionKey={c => c.uid}
                                filterOptions={o => o}
                                isOptionEqualToValue={(a, b) => a.uid === b.uid}
                                noOptionsText={searchable ? L.users.none : L.users.min_length.replace("{n}", String(SHARE_CANDIDATE_MIN_LENGTH))}
                                renderOption={(props, c) => {
                                    const { key, ...rest } = props as typeof props & { key: string }
                                    return (
                                        <li key={key} {...rest}>
                                            <Box>
                                                <Typography variant="body2">{candidateName(c)}</Typography>
                                                {c.email && c.display_name && <Typography variant="caption" color="text.secondary">{c.email}</Typography>}
                                            </Box>
                                        </li>
                                    )
                                }}
                                groupBy={() => (searchable ? "" : L.users.recent)}
                                renderInput={params => <TextField {...params} placeholder={L.users.add} disabled={busy} />}
                            />
                            {!rawDraft?.users.length && <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>{L.users.empty}</Typography>}
                            {/* Bordered list with row dividers. Hovered rows and the row with the open permission menu are highlighted so it stays clear whose row it is */}
                            {!!rawDraft?.users.length && <Box ref={userListRef} sx={{ mt: 1, maxHeight: 240, overflowY: "auto", border: 1, borderColor: "divider", borderRadius: 1 }}>
                                {rawDraft.users.filter(u => matchesInput(u)).map(u => (
                                    <Box key={u.user_uid} sx={{
                                        px: 1.5, py: 0.5, "&:not(:last-of-type)": { borderBottom: 1, borderColor: "divider" },
                                        "&:hover, &:focus-within": { bgcolor: "action.hover" },
                                        ...(activeUid === u.user_uid ? { bgcolor: "action.selected" } : {}),
                                        ...(unknownUids.includes(u.user_uid) ? { bgcolor: theme => alpha(theme.palette.error.main, 0.08) } : {}),
                                    }}>
                                        <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                                            <Box sx={{ flex: 1, minWidth: 0 }}>
                                                <Typography variant="body2" noWrap title={u.name}>{u.name}</Typography>
                                                {u.email && u.email !== u.name && <Typography variant="caption" color="text.secondary" noWrap component="div" title={u.email}>{u.email}</Typography>}
                                            </Box>
                                            {u.disabled && <Chip size="small" label={L.users.disabled} />}
                                            {markOf(u.user_uid)}
                                            {accessSelect(u.access, v => v && patchUser(u.user_uid, { access: v }), false, u.name, u.user_uid)}
                                            <IconButton size="small" aria-label={L.users.remove} disabled={busy}
                                                onClick={() => setDraft(d => ({ ...d, users: d.users.filter(x => x.user_uid !== u.user_uid) }))}>
                                                <Icon.Remove fontSize="small" />
                                            </IconButton>
                                        </Stack>
                                        {hasSql && (
                                            <FormControlLabel sx={{ ml: 0 }}
                                                control={<Checkbox size="small" checked={u.hide_sql} disabled={busy} onChange={(_e, v) => patchUser(u.user_uid, { hide_sql: v })} />}
                                                label={<Typography variant="caption">{L.hide_sql}</Typography>}
                                            />
                                        )}
                                    </Box>
                                ))}
                            </Box>}
                        </Box>}

                        <PublicLinkSection kind={kind} uid={uid} onChanged={onPublicLink} />

                        {removing && <Alert severity="info">{L.removal}</Alert>}
                        {notice && <Alert severity={notice.severity} sx={{ whiteSpace: "pre-line" }}>{notice.text}</Alert>}
                        {notice?.warnings?.map(w => <Alert key={w} severity="warning">{w}</Alert>)}
                    </Stack>
                )}
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose} disabled={busy}>{L.close}</Button>
                <Button variant="contained" disableElevation loading={busy} disabled={!dirty} onClick={() => void save()}>{L.save}</Button>
            </DialogActions>
        </Dialog>
    )
}
