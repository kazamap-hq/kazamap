import type { KazaLayer } from "kazamap-shared/style"
import type { Layer } from "kazamap-shared/types/layers"
import { createContext, type ReactNode } from "react"

// Hand-over of a style draft made by the AI (draft_style) into the style editor drawer of the layer section (or of the map section for a map-specific style). MainView passes it.
// - uid: the layer to put it in. layers: the sublayers of the proposal (kazamap format).
// - applied: the drawer has put the proposal in (only once; reopening does not put it in again). Set by onApplied.
// - band: the notice shown above the drawer (it is a draft, saved, or the layer changed after the draft).
// - onSaved: saved in the drawer that took the proposal (edited means saved after editing the proposal). Marks the draft as saved.
export interface StyleProposal {
    /** uid of the draft (GET /ai/drafts/:uid) */
    draftUid: string
    uid: string
    /** For a draft of a map-specific style, the uid of that map (only put in when that map is open in the drawer of the map section). */
    mapUid: string | null
    layers: KazaLayer[]
    applied: boolean
    onApplied: () => void
    band: (layer: Layer) => ReactNode
    onSaved: (layer: Layer, edited: boolean) => void
}

export const StyleProposalContext = createContext<StyleProposal | null>(null)
