import { useMainLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { Box, Button, Divider, IconButton, InputAdornment, ListItemText, MenuItem, MenuList, Popover, TextField, Tooltip, Typography } from "@mui/material"
import { type KeyboardEvent, useMemo, useRef, useState } from "react"
import { AddToMapDialog } from "./add_to_map_dialog"

// Popover to pick the map to add to: search field, list of saved maps that can be edited (in the given order = most recently updated first) and a "New map" button.
// Shared by the [Make a map v] button in the list footer and "Add to map >" in a row's menu.
// Whatever is added goes into the unsaved changes of that map, so no map is treated specially.
// The button next to the search opens a dialog to pick while looking at the map (add_to_map_dialog.tsx). The popover is hidden while it is open;
// choosing in the dialog calls onPick (the caller closes the popover), cancelling calls onClose (closes the popover).

/** Target to add to: saved = an editable saved map, new = "New map" (an untitled map is created first, then added to) */
export type MapAddTarget = { kind: "saved", uid: string, name: string } | { kind: "new" }

/** Where the popover opens: submenu = right of a menu item, above = above the button (list footer) */
type Placement = "submenu" | "above"

const PLACEMENTS = {
    submenu: { anchorOrigin: { vertical: "top", horizontal: "right" }, transformOrigin: { vertical: "top", horizontal: "left" } },
    above: { anchorOrigin: { vertical: "top", horizontal: "left" }, transformOrigin: { vertical: "bottom", horizontal: "left" } },
} as const

/** Popover with the picker. anchor null means closed. onPick/onClose are called with the choice / when dismissed. */
export const AddToMapMenu = ({ anchor, targets, onPick, onClose, placement = "submenu" }: {
    anchor: HTMLElement | null
    targets: readonly MapAddTarget[]
    onPick: (target: MapAddTarget) => void
    onClose: () => void
    placement?: Placement
}) => {
    const [dialog, setDialog] = useState(false)
    // When the caller closes the popover (picked, or the whole parent menu closed), close the dialog too
    if (dialog && !anchor) { setDialog(false) }
    return (
        <>
            <Popover
                open={!!anchor && !dialog}
                anchorEl={anchor}
                onClose={onClose}
                {...PLACEMENTS[placement]}
                slotProps={{ paper: { sx: { width: 300, display: "flex", flexDirection: "column", maxHeight: 420 } } }}
            >
                {/* The search is emptied each time it opens (closing unmounts the contents) */}
                <Picker targets={targets} onPick={onPick} onOpenDialog={() => setDialog(true)} />
            </Popover>
            {dialog && <AddToMapDialog targets={targets} onPick={onPick} onClose={onClose} />}
        </>
    )
}

const Picker = ({ targets, onPick, onOpenDialog }: { targets: readonly MapAddTarget[], onPick: (target: MapAddTarget) => void, onOpenDialog: () => void }) => {
    const { data: { row: L } } = useMainLocale()
    const [search, setSearch] = useState("")
    const listRef = useRef<HTMLUListElement>(null)
    const maps = useMemo(() => targets.flatMap(t => t.kind === "new" ? [] : [t]), [targets])
    const shown = useMemo(() => {
        const q = search.trim().toLowerCase()
        return q ? maps.filter(m => m.name.toLowerCase().includes(q)) : maps
    }, [maps, search])
    const hasNew = targets.some(t => t.kind === "new")
    // From the search field, ArrowDown goes to the list and Enter adds to the first map
    const onSearchKey = (e: KeyboardEvent) => {
        if (e.key === "ArrowDown") {
            e.preventDefault()
            listRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus()
        } else if (e.key === "Enter" && shown[0]) {
            e.preventDefault()
            onPick(shown[0])
        }
    }
    return (
        <>
            <Box sx={{ p: 1, flexShrink: 0, display: "flex", alignItems: "center", gap: 0.5 }}>
                <TextField
                    size="small"
                    fullWidth
                    autoFocus
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    onKeyDown={onSearchKey}
                    placeholder={L.add_search}
                    slotProps={{ input: { startAdornment: <InputAdornment position="start"><Icon.Search fontSize="small" /></InputAdornment> } }}
                />
                <Tooltip title={L.add_dialog_open}>
                    <IconButton size="small" aria-label={L.add_dialog_open} aria-haspopup="dialog" onClick={onOpenDialog}>
                        <Icon.ExpandToDialog fontSize="small" />
                    </IconButton>
                </Tooltip>
            </Box>
            <MenuList ref={listRef} dense sx={{ overflowY: "auto", py: 0, minHeight: 0 }}>
                {shown.map(t => (
                    <MenuItem key={t.uid} onClick={() => onPick(t)}>
                        <ListItemText primary={t.name} slotProps={{ primary: { noWrap: true } }} />
                    </MenuItem>
                ))}
            </MenuList>
            {shown.length === 0 && (
                <Typography variant="body2" sx={{ color: "text.secondary", px: 2, py: 1 }}>
                    {maps.length ? L.add_no_match : L.add_no_maps}
                </Typography>
            )}
            {hasNew && (
                <>
                    <Divider />
                    <Box sx={{ p: 1, flexShrink: 0 }}>
                        <Button size="small" fullWidth startIcon={<Icon.Add />} onClick={() => onPick({ kind: "new" })} sx={{ justifyContent: "flex-start" }}>{L.add_to_new}</Button>
                    </Box>
                </>
            )}
        </>
    )
}

/**
 * Footer of the list: [Make a map v]. Shown only when something is selected (one open item counts as one).
 * Opens the add-to-map popover above the button and adds all selected items to the chosen map.
 */
export const MakeMapFooter = ({ count, targets, onPick, tour }: {
    count: number
    targets: readonly MapAddTarget[]
    onPick: (target: MapAddTarget) => void
    /** Name the tutorial points at (data-tour) */
    tour?: string
}) => {
    const { data: { row: L } } = useMainLocale()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    if (count === 0) { return null }
    return (
        <Box sx={{ px: 2, py: 1, borderTop: 1, borderColor: "divider", flexShrink: 0 }}>
            <Button
                variant="contained"
                fullWidth
                startIcon={<Icon.AddToMap />}
                endIcon={<Icon.DropdownMenu />}
                aria-haspopup="dialog"
                onClick={e => setAnchor(e.currentTarget)}
                data-tour={tour}
            >
                {count > 1 ? L.make_map_n.replace("{n}", String(count)) : L.make_map}
            </Button>
            <AddToMapMenu
                anchor={anchor}
                targets={targets}
                placement="above"
                onClose={() => setAnchor(null)}
                onPick={t => {
                    setAnchor(null)
                    onPick(t)
                }}
            />
        </Box>
    )
}
