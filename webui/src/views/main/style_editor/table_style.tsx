import { useStyleEditorLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, Chip, IconButton, Tab, Tabs, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from "@mui/material"
import { FindStyleProperty } from "kazamap-shared/style"
import { useRef, useState } from "react"
import { DEFAULT_FILL_OPACITY, POINT_STROKE_COLOR } from "../layer/default_layers"
import { geomKind } from "../map/utils"
import type { OpenMapTableItem } from "../map/open_map"
import { SpecTooltip, ValueInput } from "./inputs"
import { readStyleEditorWidth } from "./properties"

// Style drawer for a table row of the map section (a table that is not a layer yet).
// Opened from the color marker of the row or "Edit style" in its menu. Only a single color is available (line color, fill color, fill opacity; the same contents as the old simple color bubble are
// held in the map item, so a change immediately makes the map unsaved). Steps and categories show "Available once it is a layer [Make a layer]" only when pressed.
// A modest "Make a layer..." at the bottom (the same as in the row's menu; once made, the drawer switches to that layer's drawer). No export (it is not a layer).
// Looks the same as the layer drawer (style_editor.tsx). Undo and redo work only while this drawer is open.

type Colors = Pick<OpenMapTableItem, "color" | "line" | "fillOpacity">

const styles = {
    root: {
        position: "relative",
        minWidth: 0,
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
    },
    header: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        padding: "0.5rem 0.5rem 0.25rem 0.75rem",
    },
    title: {
        flex: 1,
        minWidth: 0,
    },
    tabs: {
        display: "flex",
        alignItems: "center",
        paddingInline: "0.5rem",
    },
    body: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        padding: "0.5rem 0.75rem 1rem",
    },
    hint: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        marginTop: "0.5rem",
    },
    card: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.75rem",
        borderRadius: "12px",
        marginTop: "0.5rem",
    },
    field: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        minHeight: "32px",
    },
    fieldInput: {
        flex: 1,
        minWidth: "10rem",
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
    footer: {
        padding: "0.5rem 0.75rem",
        display: "flex",
        justifyContent: "flex-end",
    },
} satisfies StyleSet

const LINE_COLOR = FindStyleProperty("line", "color")
const FILL_COLOR = FindStyleProperty("fill", "color")
const FILL_OPACITY = FindStyleProperty("fill", "opacity")

/** Style drawer of a table row. Recreate it with key when the row changes (the undo history belongs to that row only). */
export const TableStyleEditor = ({ item, geomType, name, qualifiedName, making, onChange, onMakeLayer, onClose, fill = false }: {
    item: OpenMapTableItem
    /** Geometry type being drawn (from the table state; the type when it was added if none). */
    geomType: string
    /** Display name. */
    name: string
    /** schema.table name (null if unknown). */
    qualifiedName: string | null
    /** Being made into a layer. */
    making: boolean
    onChange: (colors: Colors) => void
    onMakeLayer: () => void
    onClose: () => void
    /** Spread to full width (when switching with the map on a narrow screen). */
    fill?: boolean
}) => {
    const L = useStyleEditorLocale()
    const LT = L.table_scope
    const LR = L.representation
    const [width] = useState(readStyleEditorWidth)
    const kind = geomKind(geomType)
    const point = kind === "point"
    const value: Required<Colors> = {
        color: item.color,
        line: item.line ?? (point ? POINT_STROKE_COLOR : item.color),
        fillOpacity: item.fillOpacity ?? (point ? 1 : DEFAULT_FILL_OPACITY),
    }
    // One line shown only when steps or categories are pressed
    const [needLayer, setNeedLayer] = useState(false)

    // Undo and redo (as in the style drawer, changes while a slider or picker is being moved are merged into one step)
    const [past, setPast] = useState<Required<Colors>[]>([])
    const [future, setFuture] = useState<Required<Colors>[]>([])
    const lastKey = useRef<string | null>(null)
    const change = (key: keyof Colors, v: unknown, coalesce?: boolean) => {
        if (key === "fillOpacity" ? typeof v !== "number" : typeof v !== "string") { return }
        if (!(coalesce && lastKey.current === key)) {
            setPast(p => [...p, value])
            setFuture([])
        }
        lastKey.current = coalesce ? key : null
        onChange({ ...value, [key]: v })
    }
    const undo = () => {
        const prev = past.at(-1)
        if (!prev) { return }
        lastKey.current = null
        setPast(p => p.slice(0, -1))
        setFuture(f => [value, ...f])
        onChange(prev)
    }
    const redo = () => {
        const next = future[0]
        if (!next) { return }
        lastKey.current = null
        setFuture(f => f.slice(1))
        setPast(p => [...p, value])
        onChange(next)
    }
    const onKeyDown = (e: React.KeyboardEvent) => {
        if (!(e.ctrlKey || e.metaKey)) { return }
        if ((e.target as HTMLElement).closest("input, textarea")) { return }
        const key = e.key.toLowerCase()
        if (key === "z" && !e.shiftKey) {
            e.preventDefault()
            undo()
        } else if ((key === "z" && e.shiftKey) || key === "y") {
            e.preventDefault()
            redo()
        }
    }

    const field = (label: string, spec: typeof LINE_COLOR, input: React.ReactNode) => (
        <Box style={styles.field}>
            {spec ? <SpecTooltip property={{ key: label, spec: spec.spec, def: spec.def }}><Typography variant="body2">{label}</Typography></SpecTooltip> : <Typography variant="body2">{label}</Typography>}
            <Box style={styles.fieldInput}>{input}</Box>
        </Box>
    )

    return (
        <Box style={{ ...styles.root, width: fill ? "100%" : `${width}px` }} sx={{ bgcolor: "background.paper", borderInlineStart: 1, borderColor: "divider" }} onKeyDown={onKeyDown}>
            <Box style={styles.header}>
                <Box style={styles.title}>
                    <Chip size="small" icon={<Icon.Table />} label={LT.tag} sx={{ height: 22, mb: 0.25 }} />
                    <Typography variant="subtitle2" noWrap title={name}>{name}</Typography>
                    {qualifiedName && <Typography variant="caption" component="div" noWrap sx={{ color: "text.secondary" }} title={qualifiedName}>{qualifiedName}</Typography>}
                </Box>
                <Tooltip title={L.close}>
                    <IconButton size="small" aria-label={L.close} onClick={onClose}>
                        <Icon.Close fontSize="small" />
                    </IconButton>
                </Tooltip>
            </Box>
            <Box style={styles.tabs} sx={{ borderBottom: 1, borderColor: "divider" }}>
                <Tabs value="ui" sx={{ flex: 1, minHeight: 36, "& .MuiTab-root": { minHeight: 36, minWidth: 64, textTransform: "none" } }}>
                    <Tab value="ui" label={L.tabs.ui} />
                </Tabs>
                <Tooltip title={L.undo}>
                    <span>
                        <IconButton size="small" aria-label={L.undo} disabled={past.length === 0} onClick={undo}><Icon.Undo fontSize="small" /></IconButton>
                    </span>
                </Tooltip>
                <Tooltip title={L.redo}>
                    <span>
                        <IconButton size="small" aria-label={L.redo} disabled={future.length === 0} onClick={redo}><Icon.Redo fontSize="small" /></IconButton>
                    </span>
                </Tooltip>
            </Box>

            <Box style={styles.body}>
                <Typography variant="caption" component="div" sx={{ color: "text.secondary", lineHeight: 2 }}>{LR.title}</Typography>
                {/* Steps and categories are gray, and pressing shows only a one-line explanation (they are not put in the selected state) */}
                <ToggleButtonGroup exclusive fullWidth size="small" value="single" aria-label={LR.title}
                    onChange={(_e, v: string | null) => { if (v === "breaks" || v === "categories") { setNeedLayer(true) } }}>
                    <ToggleButton value="single" sx={{ py: 0.5 }}>{LR.single}</ToggleButton>
                    <ToggleButton value="breaks" sx={{ py: 0.5, color: "text.disabled" }}>{LR.breaks}</ToggleButton>
                    <ToggleButton value="categories" sx={{ py: 0.5, color: "text.disabled" }}>{LR.categories}</ToggleButton>
                </ToggleButtonGroup>
                {needLayer && (
                    <Box style={styles.hint}>
                        <Icon.Info fontSize="small" sx={{ color: "text.secondary" }} />
                        <Typography variant="body2" sx={{ color: "text.secondary", flex: 1 }}>{LT.need_layer}</Typography>
                        <Button size="small" disabled={making} onClick={onMakeLayer} sx={{ textTransform: "none", flexShrink: 0 }}>{LT.make_layer}</Button>
                    </Box>
                )}
                <Box style={styles.card} sx={{ bgcolor: "surface.low" }}>
                    {field(LT.line, LINE_COLOR, <ValueInput kind="color" def={LINE_COLOR?.def} value={value.line} onChange={(v, c) => change("line", v, c)} />)}
                    {kind === "line"
                        ? field(LT.fill, undefined, <Typography variant="caption" sx={{ color: "text.disabled" }}>{LT.fill_none}</Typography>)
                        : (
                            <>
                                {field(LT.fill, FILL_COLOR, <ValueInput kind="color" def={FILL_COLOR?.def} value={value.color} onChange={(v, c) => change("color", v, c)} />)}
                                {field(LT.fill_opacity, FILL_OPACITY, <ValueInput kind="number" def={FILL_OPACITY?.def} value={value.fillOpacity} onChange={(v, c) => change("fillOpacity", v, c)} />)}
                            </>
                        )}
                </Box>
            </Box>

            <Box style={styles.footer} sx={{ borderTop: 1, borderColor: "divider" }}>
                <Button size="small" variant="outlined" startIcon={<Icon.SaveAsLayer fontSize="small" />} disabled={making} onClick={onMakeLayer} sx={{ textTransform: "none" }}>
                    {LT.make_layer_more}
                </Button>
            </Box>
        </Box>
    )
}
