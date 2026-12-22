import { useAiDraftLocale } from "@_src/locales/helper"
import { Alert, Box, Button } from "@mui/material"
import { createLink } from "@tanstack/react-router"
import type { Layer } from "kazamap-shared/types/layers"
import { useState } from "react"
import { useAiDrafts, useDiscardAiDraft } from "./draft_api"
import { FormatDateTime } from "../users/api"

// Notice that a style draft made by AI (draft_style) waits for the user. Without it, a user who looks at the layer instead of following the
// draft's URL sees nothing changed. "Open" goes to /draft/:uid, the same as the URL the AI returned.

const ButtonLink = createLink(Button)

/**
 * The style drafts waiting for the given layers (one per layer; the api returns only the newest). Nothing is shown when there are none.
 * - mapUid: undefined for the layers' own styles, a map's uid for the styles used only in that map (null: a map not saved yet, which has no drafts)
 * - named: put the layer's name in the text (a list of layers). except: the draft already put into the style editor
 */
export const StyleDraftNotice = ({ layers, mapUid, named = false, except }: {
    layers: Pick<Layer, "uid" | "name">[] | undefined
    mapUid?: string | null
    named?: boolean
    except?: string
}) => {
    const L = useAiDraftLocale()
    const drafts = useAiDrafts()
    const discard = useDiscardAiDraft()
    const [busy, setBusy] = useState<string | null>(null)
    const [failed, setFailed] = useState(false)
    const waiting = mapUid === null ? [] : drafts.flatMap(d => {
        if (d.uid === except || !d.target || d.target.map_uid !== (mapUid ?? null)) { return [] }
        const layer = layers?.find(l => l.uid === d.target?.layer_uid)
        return layer ? [{ draft: d, layer }] : []
    })
    const onDiscard = async (uid: string) => {
        setBusy(uid)
        setFailed(!await discard(uid))
        setBusy(null)
    }
    if (!waiting.length) { return null }
    return (
        <Box sx={{ flexShrink: 0, maxHeight: "40%", overflowY: "auto" }}>
            {waiting.map(({ draft, layer }) => (
                <Alert key={draft.uid} severity="info" sx={{ borderRadius: 0 }}>
                    {(named ? L.waiting_style_named.replace("{name}", () => layer.name) : L.waiting_style).replace("{at}", () => FormatDateTime(draft.created_at))}
                    <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, mt: 0.5 }}>
                        <ButtonLink to="/draft/$uid" params={{ uid: draft.uid }} size="small" variant="outlined">{L.waiting_open}</ButtonLink>
                        <Button size="small" color="inherit" disabled={busy !== null} onClick={() => void onDiscard(draft.uid)}>{L.waiting_discard}</Button>
                    </Box>
                </Alert>
            ))}
            {failed && <Alert severity="error" sx={{ borderRadius: 0 }}>{L.waiting_discard_failed}</Alert>}
        </Box>
    )
}
