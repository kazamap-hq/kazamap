import { useTableLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import { IconButton, ListItemText, ListSubheader, Menu, MenuItem, Tooltip } from "@mui/material"
import type * as maplibregl from "maplibre-gl"
import { useCallback, useEffect, useRef, useState } from "react"
import { SeedRectPick } from "../layer/seed/rect_pick"
import { useActiveQueryEditor } from "../query/editor_target"

// "Insert into query" in the right-click menu of the result map. The map only produces values (coordinates, a rectangle); the user writes the query
// (no building of WHERE clauses by choosing intersects or contains).
// The target is the cursor position of whichever of the editor and the memo field of the visible query screen had the cursor last (query/editor_target.ts).
// The heading changes between "Insert into query" and "Insert into memo". Without a target, right-click is not handled (the browser and map defaults stay).
// Values are listed in one level: clicking a row inserts it, and the icon at the right end copies it to the clipboard (a rectangle is copied when drawing finishes).
// Values use SRID 4326 only (no ST_Transform to the table's SRID is added).
// - ST_Point: ST_Point(lng, lat, 4326)
// - lng,lat: lng, lat
// - Rectangle (select): choosing it starts rectangle drawing (SeedRectPick, the rectangle of @kazamap/draw), and the result is ST_MakeEnvelope(xmin, ymin, xmax, ymax, 4326)
// Placed on the SQL panel map (preview.tsx), the query tab map (table/map.tsx) and the map in the layer SQL edit dialog (layer/sql_dialog.tsx).

type Action = "insert" | "copy"

/** If the right button moves more than this between press and release, it is a rotate drag and no menu is shown */
const DRAG_PX = 4

/** Digits of a coordinate (7 decimals = about 1 cm). Trailing zeros are dropped */
const num = (v: number) => String(Number(v.toFixed(7)))

/** Right-click menu of a map that inserts or copies coordinates and rectangles. Not shown (default behavior stays) when there is no insert target */
export const MapQueryInsertMenu = ({ map }: { map: maplibregl.Map | null }) => {
    const { query: { insert_menu: L } } = useTableLocale()
    const target = useActiveQueryEditor()
    const [menu, setMenu] = useState<{ x: number, y: number, lngLat: maplibregl.LngLat } | null>(null)
    // What to do when drawing a rectangle finishes (insert or copy)
    const [rect, setRect] = useState<Action | null>(null)
    const down = useRef<{ x: number, y: number } | null>(null)

    const hasTarget = !!target
    useEffect(() => {
        if (!map || !hasTarget) { return }
        const canvas = map.getCanvasContainer()
        const onDown = (e: MouseEvent) => { if (e.button === 2) { down.current = { x: e.clientX, y: e.clientY } } }
        const onMenu = (e: maplibregl.MapMouseEvent) => {
            const ev = e.originalEvent
            const d = down.current
            down.current = null
            if (d && Math.hypot(ev.clientX - d.x, ev.clientY - d.y) > DRAG_PX) { return }
            ev.preventDefault()
            setMenu({ x: ev.clientX, y: ev.clientY, lngLat: e.lngLat.wrap() })
        }
        canvas.addEventListener("mousedown", onDown, true)
        map.on("contextmenu", onMenu)
        return () => {
            canvas.removeEventListener("mousedown", onDown, true)
            map.off("contextmenu", onMenu)
        }
    }, [map, hasTarget])

    // Not shown when the target is gone (panel closed, tab switched)
    const shown = target ? menu : null

    const apply = useCallback((action: Action, text: string) => {
        if (action === "copy") { void navigator.clipboard?.writeText(text).catch(() => undefined) } else { target?.insert(text) }
    }, [target])

    // When drawing finishes (null if cancelled). SeedRectPick redraws when onDone changes, so the same function is passed
    const onRect = useCallback((bbox: [number, number, number, number] | null) => {
        const action = rect
        setRect(null)
        if (bbox && action) { apply(action, `ST_MakeEnvelope(${bbox.map(num).join(", ")}, 4326)`) }
    }, [rect, apply])

    const run = (action: Action, text: string) => {
        setMenu(null)
        apply(action, text)
    }
    const items = shown ? [
        { label: L.point, text: `ST_Point(${num(shown.lngLat.lng)}, ${num(shown.lngLat.lat)}, 4326)` },
        { label: L.lnglat, text: `${num(shown.lngLat.lng)}, ${num(shown.lngLat.lat)}` },
        { label: L.rect, text: null },
    ] : []

    return (
        <>
            <Menu
                open={!!shown}
                onClose={() => setMenu(null)}
                anchorReference="anchorPosition"
                anchorPosition={shown ? { top: shown.y, left: shown.x } : undefined}
                slotProps={{ list: { dense: true } }}
                // Leave the cursor in the editor or memo field that was inserted into (do not pull focus back to the menu while closing, nor to where it was before the right-click after closing)
                disableEnforceFocus
                disableRestoreFocus
            >
                <ListSubheader sx={{ lineHeight: "32px" }}>{target?.to === "memo" ? L.title_memo : L.title}</ListSubheader>
                {items.map(item => (
                    <MenuItem
                        key={item.label}
                        onClick={() => item.text === null ? (setMenu(null), setRect("insert")) : run("insert", item.text)}
                        sx={{ pr: 0.5 }}
                    >
                        <ListItemText>{item.label}</ListItemText>
                        <Tooltip title={L.copy} placement="right">
                            <IconButton
                                size="small"
                                aria-label={`${item.label} ${L.copy}`}
                                sx={{ ml: 2 }}
                                onClick={e => {
                                    e.stopPropagation()
                                    if (item.text === null) { setMenu(null); setRect("copy") } else { run("copy", item.text) }
                                }}
                            >
                                <Icon.Copy sx={{ fontSize: 16 }} />
                            </IconButton>
                        </Tooltip>
                    </MenuItem>
                ))}
            </Menu>
            {rect && target && (
                <SeedRectPick
                    map={map}
                    hint={L.rect_hint}
                    cancel={L.rect_cancel}
                    onDone={onRect}
                />
            )}
        </>
    )
}
