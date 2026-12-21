import UseApiManager from "@_manager/api"
import { useAiDraftLocale, useMainLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Alert, Box, Button, IconButton, LinearProgress, Typography } from "@mui/material"
import * as Icon from "@_resources/icons"
import { useQuery } from "@tanstack/react-query"
import { createLink } from "@tanstack/react-router"
import { ViewUrl } from "kazamap-shared/helpers/view_url"
import { AI_DRAFT_BODY_VERSIONS, type AiDraft, type AiDraftShareBody, type AiDraftShareResult, type AiDraftSummary } from "kazamap-shared/types/ai"
import type { Layer } from "kazamap-shared/types/layers"
import type { MapDoc } from "kazamap-shared/types/maps"
import { useEffect, useRef, useState } from "react"
import { CreateTableDraftPlan, IsTableImportDraft, ShareDraftBody, StyleDraftBody, useMarkAiDraftExecuted } from "./draft_api"
import { CreateTableDialog } from "../import/create_table"
import { NotFoundView } from "../not_found"
import { ShareDialog } from "../share/dialog"
import { FormatDateTime } from "../users/api"
import { useAuthRoles, useSwitchRole } from "../auth_roles"

// AI-made drafts. Opening /draft/:uid reads the draft and replaces the screen according to kind.
// An import that only creates an empty table (draft_create_table) opens the create dialog here.
// Imports that read a file, URL or open data (draft_import, draft_schedule_import; Plan with kind: table) replace the screen with the import screen and fill in its settings.
// Raster and split Plans cannot be opened yet.
// style (draft_style) opens the layer's style editing drawer with the proposal in the layer section (the user saves).
// A map-specific style (has map_uid) opens that map in the map section and puts the proposal in that layer's drawer (the user saves the map).
// share (draft_share) opens the share dialog here and applies the proposal to the current sharing (the user saves and operates the public link).
// A draft is only an initial value for the screen and holds no privilege. The user runs it on the screen with the current role and the usual API (the role is never switched automatically).
// Only the user who stored it can read it (others get 404 "not found"; decided by GET /ai/drafts/:uid in the api)

/** Whether the draft can be opened (its kind has a screen to open in, and the shape version is not newer than the screen's) */
const openable = (d: AiDraft): "ok" | "kind" | "too_new" => {
    if (d.kind !== "sql" && !CreateTableDraftPlan(d) && !IsTableImportDraft(d) && !StyleDraftBody(d) && !ShareDraftBody(d)) { return "kind" }
    return d.body_version > AI_DRAFT_BODY_VERSIONS[d.kind] ? "too_new" : "ok"
}

const ButtonLink = createLink(Button)

const styles = {
    root: {
        height: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "1rem",
        padding: "2rem",
        textAlign: "center",
    },
} satisfies StyleSet

/**
 * /draft/:uid. When it can be read, calls onOpenSql for sql (confirms that the SQL being written may be replaced, then replaces the screen with the SQL screen) or onOpenStyle for style
 * (confirms that unsaved style changes may be discarded, then replaces the screen with the layer screen), once only.
 * If the replacement is cancelled, or the kind cannot be opened, it stays here with an explanation and buttons
 */
export const AiDraftView = ({ uid, onOpenSql, onOpenStyle, onOpenImport }: {
    uid: string
    onOpenSql: (draft: AiDraft) => Promise<boolean>
    onOpenStyle: (draft: AiDraft) => Promise<boolean>
    /** Import draft (Plan with kind: table) to the import screen */
    onOpenImport: (draft: AiDraft) => void
}) => {
    const L = useAiDraftLocale()
    const LN = useMainLocale().not_found
    const { Get } = UseApiManager()
    // 404 (missing, not the owner, expired) is null, not an exception. Other failures are error
    const query = useQuery({
        queryKey: ["ai", "draft", uid],
        queryFn: () => Get<{ rows?: AiDraft[] }, true>(`ai/drafts/${encodeURIComponent(uid)}`, undefined, { responseRaw: true, validateStatus: s => [200, 404].includes(s) })
            .then(res => (res.status === 404 ? null : res.data?.rows?.[0]) ?? null),
        staleTime: 0,
        gcTime: 0,
    })
    const draft = query.data ?? null
    const createPlan = draft ? CreateTableDraftPlan(draft) : null
    const shareBody = draft ? ShareDraftBody(draft) : null
    const started = useRef(false)
    // Create dialog (for a create draft). Opened once on load; after it is closed, the button on this screen reopens it
    const [creating, setCreating] = useState(true)
    const markExecuted = useMarkAiDraftExecuted()
    useEffect(() => {
        if (!draft || started.current || openable(draft) !== "ok" || CreateTableDraftPlan(draft) || ShareDraftBody(draft)) { return }
        started.current = true
        if (IsTableImportDraft(draft)) { onOpenImport(draft); return }
        void (draft.kind === "style" ? onOpenStyle(draft) : onOpenSql(draft))
    }, [draft, onOpenSql, onOpenStyle, onOpenImport])

    if (query.isPending) {
        return <Box style={styles.root}><LinearProgress sx={{ width: "12rem" }} /><Typography variant="body2">{L.loading}</Typography></Box>
    }
    if (query.isError) {
        return <Box style={styles.root}><Alert severity="error">{L.failed}</Alert></Box>
    }
    if (!draft) { return <NotFoundView /> }
    const state = openable(draft)
    const kind = L.kinds[draft.kind] ?? draft.kind
    return (
        <Box style={styles.root}>
            <Typography variant="h6">{L.heading.replace("{kind}", kind)}</Typography>
            {state === "kind" && <Typography variant="body2">{L.cannot_open.replace("{kind}", kind)}</Typography>}
            {state === "kind" && draft.kind === "import" && <Typography variant="body2" color="text.secondary">{L.cannot_open_import}</Typography>}
            {state === "too_new" && <Typography variant="body2">{L.too_new.replace("{version}", String(draft.body_version))}</Typography>}
            <Typography variant="body2" color="text.secondary">
                {L.created.replace("{at}", FormatDateTime(draft.created_at)).replace("{expires}", FormatDateTime(draft.expires_at))}
            </Typography>
            {state === "ok" && (createPlan || shareBody)
                ? <Button variant="outlined" onClick={() => setCreating(true)}>{shareBody ? L.open_share : L.open_create}</Button>
                : state === "ok" && draft.kind === "style"
                    ? <Button variant="outlined" onClick={() => void onOpenStyle(draft)}>{L.open_style}</Button>
                    : state === "ok" && IsTableImportDraft(draft)
                    ? <Button variant="outlined" onClick={() => onOpenImport(draft)}>{L.open_import}</Button>
                    : state === "ok"
                    ? <Button variant="outlined" onClick={() => void onOpenSql(draft)}>{L.open_sql}</Button>
                    : <ButtonLink to="/tables" variant="outlined">{LN.to_tables}</ButtonLink>}
            {state === "ok" && createPlan && (
                <CreateTableDialog
                    open={creating}
                    initial={createPlan}
                    band={<AiDraftBand draft={draft} onClose={() => setCreating(false)} />}
                    onCreated={r => void markExecuted(draft.uid, { import_id: r.importId, table_uid: r.tableUid })}
                    onClose={() => setCreating(false)}
                />
            )}
            {state === "ok" && shareBody && creating && <ShareDraftDialog draft={draft} body={shareBody} onClose={() => setCreating(false)} />}
        </Box>
    )
}

/**
 * Share dialog for a share draft. Reads the map or layer name and whether it has SQL, then opens and applies the proposal.
 * Saving the share or operating the public link marks the draft (the banner turns to "saved")
 */
const ShareDraftDialog = ({ draft, body, onClose }: { draft: AiDraft, body: AiDraftShareBody, onClose: () => void }) => {
    const L = useAiDraftLocale()
    const { GetFirst } = UseApiManager()
    const markExecuted = useMarkAiDraftExecuted()
    const path = `${body.target === "map" ? "maps" : "layers"}/${encodeURIComponent(body.uid)}`
    const target = useQuery({ queryKey: ["ai", "draft", draft.uid, "target"], queryFn: () => GetFirst<MapDoc | Layer>(path), gcTime: 0 })
    // Draft after being marked (turns the banner to "saved"). Saving the share and operating the public link each add a mark separately
    const [current, setCurrent] = useState<AiDraft>(draft)
    const result = useRef<AiDraftShareResult>({ target: body.target, uid: body.uid })
    const mark = (patch: Partial<AiDraftShareResult>) => {
        result.current = { ...result.current, ...patch }
        void markExecuted(draft.uid, result.current).then(next => {
            if (next) { setCurrent(d => ({ ...d, ...next, result: { ...result.current } })) }
        })
    }
    if (target.isPending) { return null }
    if (!target.data) { return <Alert severity="error">{L.share_missing}</Alert> }
    const item = target.data
    if (item.access !== "owner") { return <Alert severity="warning">{L.share_not_owner}</Alert> }
    return (
        <ShareDialog
            kind={body.target}
            uid={item.uid}
            name={item.name}
            hasSql={body.target === "layer" && (item as Layer).source?.kind === "query"}
            proposal={body}
            band={<AiDraftBand draft={current} onClose={onClose} publicLink={body.public_link} />}
            onSaved={edited => mark({ shared: true, ...(edited ? { edited: true as const } : {}) })}
            onPublicLink={op => mark({ public_link: op })}
            onClose={onClose}
        />
    )
}

/**
 * Banner above the screen holding a draft: that it is a draft, the current role, the difference from the role it was made with (switch button), stale shape, already executed.
 * Switching roles reopens /draft/:uid (reloading the screen it was replaced with would lose the draft).
 * A style draft only saves the style (no data read, no role used), so the role difference is not shown and the wording is "Save". stale means the layer was saved again after the draft
 */
export const AiDraftBand = ({ draft, onClose, stale = false, publicLink, mapStyle = false }: {
    draft: AiDraft | AiDraftSummary
    onClose: () => void
    stale?: boolean
    /** Proposal for the public link of a share draft (the user presses it in the "Public link" section of the dialog) */
    publicLink?: AiDraftShareBody["public_link"]
    /** Style-only draft for a map (saves the map) */
    mapStyle?: boolean
}) => {
    const L = useAiDraftLocale()
    const roles = useAuthRoles().data
    const switchRole = useSwitchRole()
    const current = roles?.active ?? null
    const made = draft.pg_role
    // Style and share drafts do not read data or use a role, so the role difference is not shown and the wording is "Save"
    const style = draft.kind === "style" || draft.kind === "share"
    const mismatch = !style && !!roles && made !== current
    const usable = made === null || !!roles?.roles.includes(made)
    return (
        <Box sx={{ display: "flex", flexDirection: "column" }}>
            <Alert
                severity="info"
                sx={{ borderRadius: 0 }}
                action={<IconButton size="small" aria-label={L.close} title={L.close} onClick={onClose}><Icon.Close fontSize="small" /></IconButton>}
            >
                {draft.kind === "share" ? L.band_share : style ? (mapStyle ? L.band_map_style : L.band_style) : L.band.replace("{role}", current ?? L.no_role)}
                {draft.executed_at && <> {(("result" in draft && draft.result?.edited === true)
                    ? style ? L.saved_edited : L.executed_edited
                    : style ? L.saved : L.executed).replace("{at}", FormatDateTime(draft.executed_at))}</>}
            </Alert>
            {publicLink && <Alert severity="info" sx={{ borderRadius: 0 }}>{L.share_public_link[publicLink]}</Alert>}
            {stale && <Alert severity="warning" sx={{ borderRadius: 0 }}>{mapStyle ? L.map_style_stale : L.style_stale}</Alert>}
            {mismatch && (usable ? (
                <Alert
                    severity="warning"
                    sx={{ borderRadius: 0 }}
                    action={roles && (
                        <Button color="inherit" size="small" sx={{ textTransform: "none" }} onClick={() => void switchRole(roles, made, ViewUrl("draft", draft.uid))}>
                            {L.role_switch.replace("{role}", made ?? L.no_role)}
                        </Button>
                    )}
                >
                    {L.role_mismatch.replace("{draft}", made ?? L.no_role).replace("{current}", current ?? L.no_role)}
                </Alert>
            ) : (
                <Alert severity="warning" sx={{ borderRadius: 0 }}>{L.role_gone.replaceAll("{draft}", made ?? L.no_role)}</Alert>
            ))}
            {draft.body_version < AI_DRAFT_BODY_VERSIONS[draft.kind] && (
                <Alert severity="warning" sx={{ borderRadius: 0 }}>{L.old_version.replace("{version}", String(draft.body_version))}</Alert>
            )}
        </Box>
    )
}
