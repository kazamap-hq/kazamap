import { createPortal } from "react-dom"
import type { IconSlot } from "./guide_icon_slots"

/** Renders the guide's icons into their span[data-icon] (found by GuideIconSlotsIn) */
export const GuideIcons = ({ slots }: { slots: IconSlot[] }) =>
    slots.map(({ el, GuideIcon }, i) => createPortal(<GuideIcon fontSize="inherit" />, el, String(i)))
