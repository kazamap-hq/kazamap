import * as Icon from "@_resources/icons"
import { ListItemText, Menu, MenuItem } from "@mui/material"
import { type KeyboardEvent, type ReactElement, useState } from "react"

// Submenu inside a menu (the more menu of layers and maps). Opens to the right on click (or the right arrow key), like "Add to map".
// With one item, that item is shown as it is at the first level; with none, nothing is shown.
// Pressing an item makes the caller close the parent menu, so this one closes on the same click (so it does not linger during the parent's closing animation)

export const SubMenu = ({ label, items }: { label: string, items: readonly ReactElement[] }) => {
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    if (items.length === 0) { return null }
    if (items.length === 1) { return items[0] }
    // Left arrow and Esc go back one level only (focus to return to is restored by hand so as not to take the autoFocus of an item's dialog)
    const back = () => {
        anchor?.focus()
        setAnchor(null)
    }
    return (
        <>
            <MenuItem
                dense
                selected={!!anchor}
                aria-haspopup="menu"
                aria-expanded={!!anchor}
                onClick={e => setAnchor(e.currentTarget)}
                onKeyDown={e => {
                    if (e.key === "ArrowRight") {
                        e.preventDefault()
                        setAnchor(e.currentTarget)
                    }
                }}
            >
                <ListItemText>{label}</ListItemText>
                <Icon.Forward fontSize="small" sx={{ color: "text.secondary", ml: 1 }} />
            </MenuItem>
            <Menu
                anchorEl={anchor}
                open={!!anchor}
                onClose={back}
                onClick={() => setAnchor(null)}
                onKeyDown={(e: KeyboardEvent) => {
                    if (e.key === "ArrowLeft") {
                        e.preventDefault()
                        e.stopPropagation()
                        back()
                    }
                }}
                disableRestoreFocus
                anchorOrigin={{ vertical: "top", horizontal: "right" }}
                transformOrigin={{ vertical: "top", horizontal: "left" }}
            >
                {items}
            </Menu>
        </>
    )
}
