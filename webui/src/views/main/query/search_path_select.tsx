import { useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Autocomplete,
    Box,
    Button,
    Divider,
    IconButton,
    Popover,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import type { QuerySchema, QuerySchemas } from "kazamap-shared/types/queries"
import { QUERY_SEARCH_PATH_MAX } from "kazamap-shared/types/queries"
import { useState } from "react"
import { Paren } from "@_locales/punct"

// Picks the query search_path. Placed in the toolbar of the query tab and SQL panel.
// SQL runs with the chosen order, and a layer saved from it runs with the same order in tile-server. null is the connection default
// (default_search_path from GET /queries/schemas).
// SECURITY (search_path): schemas where others can CREATE can still be chosen, but get a mark and a warning
// (QuerySchema.others_can_create / public_create), since functions there could be swapped. This is a warning, not a block.

const styles = {
    button: {
        maxWidth: "240px",
        textTransform: "none",
        fontSize: "0.75rem",
        paddingBlock: "2px",
    },
    buttonLabel: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    popover: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        width: "320px",
        padding: "0.75rem 1rem",
    },
    row: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
        minHeight: "32px",
    },
    name: {
        flex: 1,
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
    },
    footer: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.5rem",
    },
} satisfies StyleSet

/** Others can CREATE in the schema (putting it in search_path lets them swap functions) */
export const IsRiskySchema = (s: QuerySchema | undefined) => !!s && (s.others_can_create || s.public_create)

/** Names of schemas in the current order (null = default) where others can CREATE */
export const RiskySchemaNames = (value: string[] | null, schemas: QuerySchemas | null | undefined): string[] => {
    if (!schemas) { return [] }
    const byName = new Map(schemas.schemas.map(s => [s.name, s]))
    return (value ?? schemas.default_search_path).filter(n => IsRiskySchema(byName.get(n)))
}

export const SearchPathSelect = ({ value, onChange, schemas, disabled }: {
    /** Chosen order. null is the connection default */
    value: string[] | null
    onChange: (v: string[] | null) => void
    schemas: QuerySchemas | null | undefined
    disabled?: boolean
}) => {
    const { query: { search_path: L } } = useTableLocale()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)
    const byName = new Map((schemas?.schemas ?? []).map(s => [s.name, s]))
    const defaults = schemas?.default_search_path ?? []
    const path = value ?? defaults
    const risky = RiskySchemaNames(value, schemas)
    const shown = path.length ? path.join(", ") : L.empty
    const label = value === null ? `${L.label}: ${L.default}${defaults.length ? `${Paren(defaults.join(", "))}` : ""}` : `${L.label}: ${shown}`

    const move = (i: number, d: -1 | 1) => {
        const next = [...path]
        ;[next[i], next[i + d]] = [next[i + d], next[i]]
        onChange(next)
    }
    const addable = (schemas?.schemas ?? []).filter(s => !path.includes(s.name))

    const mark = (name: string) => {
        const s = byName.get(name)
        if (!schemas) { return null }
        if (!s) { return <Tooltip title={L.unknown}><Icon.Warning fontSize="small" color="disabled" /></Tooltip> }
        if (!IsRiskySchema(s)) { return null }
        return (
            <Tooltip title={s.public_create ? L.public_create : L.others_can_create} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}>
                <Icon.Warning fontSize="small" color={s.public_create ? "error" : "warning"} />
            </Tooltip>
        )
    }

    return (
        <>
            <Tooltip title={L.hint}>
                <span>
                    <Button
                        size="small"
                        color={risky.length ? "warning" : "inherit"}
                        startIcon={risky.length ? <Icon.Warning /> : <Icon.SchemaTree />}
                        onClick={e => setAnchor(e.currentTarget)}
                        disabled={disabled}
                        style={styles.button}
                    >
                        <span style={styles.buttonLabel}>{label}</span>
                    </Button>
                </span>
            </Tooltip>
            <Popover
                open={!!anchor}
                anchorEl={anchor}
                onClose={() => setAnchor(null)}
                anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
                transformOrigin={{ vertical: "top", horizontal: "left" }}
            >
                <Box style={styles.popover}>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.hint}</Typography>
                    <Box>
                        {path.map((name, i) => (
                            <Box key={name} style={styles.row}>
                                <Typography variant="body2" style={styles.name} sx={{ fontFamily: "monospace" }}>{name}</Typography>
                                {mark(name)}
                                <Tooltip title={L.up}>
                                    <span><IconButton size="small" disabled={i === 0} onClick={() => move(i, -1)} aria-label={L.up}><Icon.MoveUp fontSize="small" /></IconButton></span>
                                </Tooltip>
                                <Tooltip title={L.down}>
                                    <span><IconButton size="small" disabled={i === path.length - 1} onClick={() => move(i, 1)} aria-label={L.down}><Icon.MoveDown fontSize="small" /></IconButton></span>
                                </Tooltip>
                                <Tooltip title={L.remove}>
                                    <IconButton size="small" onClick={() => onChange(path.filter(n => n !== name))} aria-label={L.remove}><Icon.Remove fontSize="small" /></IconButton>
                                </Tooltip>
                            </Box>
                        ))}
                        {!path.length && <Typography variant="body2" sx={{ color: "text.secondary" }}>{L.empty}</Typography>}
                    </Box>
                    <Autocomplete
                        size="small"
                        options={addable}
                        value={null}
                        getOptionLabel={s => s.name}
                        disabled={path.length >= QUERY_SEARCH_PATH_MAX}
                        onChange={(_e, s) => { if (s) { onChange([...path, s.name]) } }}
                        blurOnSelect
                        renderOption={({ key, ...props }, s) => (
                            <Box component="li" key={key} {...props} sx={{ gap: "0.5rem" }}>
                                <Typography variant="body2" sx={{ fontFamily: "monospace", flex: 1 }}>{s.name}</Typography>
                                {mark(s.name)}
                            </Box>
                        )}
                        renderInput={params => <TextField {...params} label={L.add} />}
                    />
                    <Divider />
                    <Box style={styles.footer}>
                        <Typography variant="caption" sx={{ color: "text.secondary" }}>
                            {L.default_is.replace("{path}", defaults.length ? defaults.join(", ") : L.empty)}
                        </Typography>
                        <Button size="small" onClick={() => onChange(null)} disabled={value === null}>{L.reset}</Button>
                    </Box>
                </Box>
            </Popover>
        </>
    )
}
