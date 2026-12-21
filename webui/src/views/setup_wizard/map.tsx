import { HelpTip, WithHelp } from "@_components/help_tip"
import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Accordion, AccordionDetails, AccordionSummary, Box, Button, Checkbox, Chip, FormControlLabel, IconButton, MenuItem, Stack, TextField, Tooltip, Typography,
} from "@mui/material"
import _ from "ansuko"
import { BuiltinBasemaps, BuiltinFonts } from "kazamap-shared/plugin/registry"
import { type BasemapDefinition, type BasemapTone, BasemapUsable, DefaultFontFor, MAP_PURPOSES, type MapConfig, type MapPurpose } from "kazamap-shared/types/map"
import { useState } from "react"
import { BasemapDialog } from "./basemap_dialog"
import { type BasemapEntry, BasemapHosts, EntryId, IsCustomBasemap, ResolvedBasemaps, UsesOf, WithBasemaps } from "./map_config"
import { ListSeparator } from "@_locales/punct"

// Map settings in setup: the basemaps and fonts to use, and the defaults. Written to map in app.yaml.
// Basemaps are the built-in checks plus definitions added on this screen (add, edit, delete; basemap_dialog.tsx). Both can choose the screens they are used on (uses).
// A built-in is written as id plus an uses override. The defaults show only the overall defaults (light and dark); defaults per screen are folded into Details.
// Own fonts are written by hand in app.yaml (kept here, not removed). A definition with locales becomes the default choice for those locales (it is offered in all locales).
// The choices are the core built-ins plus those of the packs of the selected countries or regions (regions). An id that is not built in (left over from a build without that pack) is kept untouched.

const styles = {
    summary: {
        display: "flex",
        alignItems: "center",
        gap: "0.75rem",
        minWidth: 0,
    },
    option: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        flexWrap: "wrap",
    },
    row: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.25rem 1rem",
        flexWrap: "wrap",
    },
    uses: {
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
    },
} satisfies StyleSet

const labelOf = (label: Record<string, string>, locale: string) => label[locale] ?? label.en_US ?? Object.values(label)[0]

/** Ids of the selected basemaps (in built-in order). The last one cannot be removed */
const toggle = (ids: readonly string[], all: readonly { id: string }[], id: string, on: boolean): string[] => {
    const next = on ? [...ids, id] : ids.filter(i => i !== id)
    return next.length ? all.map(d => d.id).filter(i => next.includes(i)) : [...ids]
}

/** Built-ins (in built-in order) plus the others (added definitions and leftovers from a build without a pack; in original order) */
const ordered = (entries: readonly BasemapEntry[], builtinIds: readonly string[]): BasemapEntry[] => [
    ...builtinIds.flatMap(id => entries.filter(e => EntryId(e) === id)),
    ...entries.filter(e => !builtinIds.includes(EntryId(e))),
]

/**
 * Value of a built-in row: just the id when uses is the built-in's own (a label override is kept).
 * For all uses (uses omitted), if the built-in has uses, all of them are written explicitly (omitting would be read as "as built in"; e.g. gsi_photo)
 */
const builtinEntry = (builtin: BasemapDefinition, current: BasemapEntry | undefined, uses: MapPurpose[] | undefined): BasemapEntry => {
    const label = typeof current === "object" ? current.label : undefined
    const same = _.isEqual(uses, builtin.uses)
    return same && !label ? builtin.id : { id: builtin.id, ...same ? {} : { uses: uses ?? [...MAP_PURPOSES] }, ...label ? { label } : {} }
}

/** If the default is not among the selected ones, picks again from the selected ones */
const keepDefault = (current: string | undefined, ids: readonly string[], fallback: string | undefined) =>
    current && ids.includes(current) ? current : fallback

/** Map settings card of setup: choose basemaps and fonts, and the defaults. onChange receives the new map config */
export const SetupMapOptions = ({ value, regions, onChange }: { value: MapConfig, regions: readonly string[], onChange: (v: MapConfig) => void }) => {
    const BUILTIN_BASEMAPS = BuiltinBasemaps(regions)
    const BUILTIN_FONTS = BuiltinFonts(regions)
    const { map: L } = useSetupLocale()
    const locale = useLocaleKey()
    const builtinIds = BUILTIN_BASEMAPS.map(b => b.id)
    // Omitted means all built-ins are used (same as the API)
    const entries = value.basemaps ?? builtinIds
    const entryOf = (id: string) => entries.find(e => EntryId(e) === id)
    const customs = entries.filter((e): e is BasemapDefinition => IsCustomBasemap(e, builtinIds))
    const basemaps = ResolvedBasemaps(entries, BUILTIN_BASEMAPS)
    const fontIds = (value.fonts ?? []).filter((f): f is string => typeof f === "string")
    const fonts = BUILTIN_FONTS.filter(f => fontIds.includes(f.id))

    const setBasemaps = (next: BasemapEntry[]) => onChange(WithBasemaps(value, ordered(next, builtinIds), BUILTIN_BASEMAPS))
    // The last one (built-ins and added definitions together) cannot be removed
    const last = basemaps.length <= 1
    const toggleBuiltin = (id: string, on: boolean) => {
        if (!on && last) { return }
        setBasemaps(on ? [...entries, id] : entries.filter(e => EntryId(e) !== id))
    }
    const setBuiltinUses = (builtin: BasemapDefinition, uses: MapPurpose[] | undefined) =>
        setBasemaps(entries.map(e => EntryId(e) === builtin.id ? builtinEntry(builtin, e, uses) : e))

    // Dialog to add or edit (editing is the id of the definition being edited; null means add)
    const [dialog, setDialog] = useState<{ editing: string | null } | null>(null)
    const editing = dialog?.editing ? customs.find(c => c.id === dialog.editing) : undefined
    const saveCustom = (def: BasemapDefinition) => {
        setBasemaps(editing ? entries.map(e => e === editing ? def : e) : [...entries, def])
        setDialog(null)
    }
    const removeCustom = (def: BasemapDefinition) => { if (!last) { setBasemaps(entries.filter(e => e !== def)) } }

    // A font default is dropped when it is not among the selected fonts (omitted means decided by locale). Definitions written in app.yaml (objects) are kept
    const setFonts = (ids: string[]) => onChange({
        ...value,
        fonts: [...ids, ...(value.fonts ?? []).filter(f => typeof f !== "string")],
        default_font: keepDefault(value.default_font, ids, undefined),
    })
    const defaultFontId = value.default_font ?? fonts.find(f => f.fonts[0] === DefaultFontFor({ fonts, default_font: value.default_font ?? null }, locale))?.id

    // The light tone (the default when omitted) shows no tag
    const toneChip = (tone: BasemapTone | undefined) => tone && tone !== "light" ? <Chip size="small" variant="outlined" label={L.tone[tone]} /> : null
    const localesChip = (locales: string[] | undefined) =>
        locales ? <Chip size="small" variant="outlined" label={L.only_locales.replace("{locales}", locales.join(", "))} /> : null
    const defaultSelect = (label: string, current: string | undefined, options: { id: string, label: Record<string, string> }[], set: (id: string) => void, inherit?: boolean) => (
        <TextField select size="small" fullWidth label={label} value={current ?? ""} onChange={e => set(e.target.value)}
            {...inherit ? { slotProps: { select: { displayEmpty: true }, inputLabel: { shrink: true } } } : {}}>
            {inherit && <MenuItem value=""><em>{L.inherit}</em></MenuItem>}
            {options.map(o => <MenuItem key={o.id} value={o.id}>{labelOf(o.label, locale)}</MenuItem>)}
        </TextField>
    )
    // Default per screen ("" means not specified = use the overall default)
    const setPurposeDefault = (purpose: MapPurpose, theme: "light" | "dark", id: string) => {
        const next = _.omitBy({ ...value.purpose_defaults?.[purpose], [theme]: id || undefined }, v => !v)
        const all = _.omitBy({ ...value.purpose_defaults, [purpose]: _.isEmpty(next) ? undefined : next }, v => !v)
        onChange({ ..._.omit(value, ["purpose_defaults"]), ...!_.isEmpty(all) ? { purpose_defaults: all } : {} })
    }
    // Checks of the screens it is used on (off when the built-in row is removed)
    const usesChecks = (uses: MapPurpose[] | undefined, set: (uses: MapPurpose[] | undefined) => void, off = false) => {
        const on = uses ?? MAP_PURPOSES
        return (
            <Box style={styles.uses}>
                {MAP_PURPOSES.map(p => (
                    <FormControlLabel key={p} disabled={off} sx={{ ml: 0, mr: 1.5 }} label={<Typography variant="caption">{L.uses[p]}</Typography>} control={
                        <Checkbox size="small" sx={{ p: 0.5 }} checked={on.includes(p)} onChange={e => set(UsesOf(e.target.checked ? [...on, p] : on.filter(u => u !== p)))} />
                    } />
                ))}
                {!off && !on.length && <Typography variant="caption" color="warning.main">{L.no_uses}</Typography>}
            </Box>
        )
    }
    const hostChips = (def: BasemapDefinition) => {
        const hosts = BasemapHosts(def)
        return hosts.length
            ? hosts.map(h => <Chip key={h} size="small" variant="outlined" label={h} />)
            : <Chip size="small" variant="outlined" label={L.same_origin} />
    }

    return (
        <Accordion variant="outlined" disableGutters sx={{ borderRadius: 2, "&::before": { display: "none" } }}>
            <AccordionSummary expandIcon={<Icon.Expand />}>
                <Box style={styles.summary}>
                    <Icon.Map fontSize="small" color="primary" />
                    <Box sx={{ minWidth: 0 }}>
                        <Typography variant="body2" sx={{ fontWeight: 700 }}>{L.title}</Typography>
                        <Typography variant="caption" color="text.secondary">
                            {L.summary
                                .replace("{basemaps}", basemaps.map(b => labelOf(b.label, locale)).join(ListSeparator()))
                                .replace("{fonts}", fonts.map(f => labelOf(f.label, locale)).join(ListSeparator()))}
                        </Typography>
                    </Box>
                </Box>
            </AccordionSummary>
            <AccordionDetails>
                <Stack spacing={2}>
                    <Box>
                        {/* Description of the whole map card (an accordion header is a button, so a "?" cannot go there; it is attached to the first heading in the body) */}
                        <WithHelp id="settings.map" label={L.basemaps} text={L.description}><Typography variant="subtitle2">{L.basemaps}</Typography></WithHelp>
                        <Typography variant="caption" color="text.secondary">{L.uses_label}</Typography>
                        {BUILTIN_BASEMAPS.map(b => {
                            const entry = entryOf(b.id)
                            const resolved = basemaps.find(r => r.id === b.id)
                            return (
                                <Box key={b.id} style={styles.row}>
                                    <Box style={styles.option}>
                                        <FormControlLabel
                                            control={<Checkbox size="small" checked={!!entry} disabled={!!entry && last} onChange={e => toggleBuiltin(b.id, e.target.checked)} />}
                                            label={<Typography variant="body2">{labelOf(resolved?.label ?? b.label, locale)}</Typography>}
                                        />
                                        {toneChip(resolved?.tone ?? b.tone)}
                                        {localesChip(b.locales)}
                                    </Box>
                                    {usesChecks(resolved?.uses ?? b.uses, uses => setBuiltinUses(b, uses), !entry)}
                                </Box>
                            )
                        })}

                        {!!customs.length && <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 1 }}>{L.custom}</Typography>}
                        {customs.map(c => (
                            <Box key={c.id} style={styles.row}>
                                <Box style={styles.option}>
                                    <Typography variant="body2" sx={{ pl: 1 }}>{labelOf(c.label, locale)}</Typography>
                                    {hostChips(c)}
                                    {toneChip(c.tone)}
                                    {localesChip(c.locales)}
                                    <Tooltip title={L.edit}><IconButton size="small" onClick={() => setDialog({ editing: c.id })}><Icon.Edit fontSize="small" /></IconButton></Tooltip>
                                    <Tooltip title={L.remove}><span><IconButton size="small" disabled={last} onClick={() => removeCustom(c)}><Icon.Delete fontSize="small" /></IconButton></span></Tooltip>
                                </Box>
                                {usesChecks(c.uses, uses => setBasemaps(entries.map(e => e === c ? uses ? { ...c, uses } : _.omit(c, ["uses"]) : e)))}
                            </Box>
                        ))}
                        <Button size="small" startIcon={<Icon.Add />} sx={{ mt: 0.5 }} onClick={() => setDialog({ editing: null })}>{L.add}</Button>

                        {/* Screens that do not specify their own default (in the accordion below) use this overall default. Its description is the "?" here */}
                        <Stack direction="row" spacing={1} sx={{ mt: 1, alignItems: "center" }}>
                            {defaultSelect(L.default_basemap, value.default_basemap, basemaps, id => onChange({ ...value, default_basemap: id }))}
                            {defaultSelect(L.default_dark_basemap, value.default_dark_basemap, basemaps, id => onChange({ ...value, default_dark_basemap: id }))}
                            <HelpTip id="settings.map" label={L.purpose_defaults} text={L.purpose_defaults_hint} />
                        </Stack>
                        <Accordion variant="outlined" disableGutters sx={{ mt: 1, borderRadius: 2, "&::before": { display: "none" } }}>
                            <AccordionSummary expandIcon={<Icon.Expand />}><Typography variant="body2">{L.purpose_defaults}</Typography></AccordionSummary>
                            <AccordionDetails>
                                <Stack spacing={1.5}>
                                    {MAP_PURPOSES.map(p => {
                                        const options = basemaps.filter(b => BasemapUsable(b, p))
                                        return (
                                            <Box key={p}>
                                                <Typography variant="caption" sx={{ fontWeight: 700 }}>{L.uses[p]}</Typography>
                                                <Stack direction="row" spacing={1} sx={{ mt: 0.5 }}>
                                                    {defaultSelect(L.default_basemap, value.purpose_defaults?.[p]?.light, options, id => setPurposeDefault(p, "light", id), true)}
                                                    {defaultSelect(L.default_dark_basemap, value.purpose_defaults?.[p]?.dark, options, id => setPurposeDefault(p, "dark", id), true)}
                                                </Stack>
                                            </Box>
                                        )
                                    })}
                                </Stack>
                            </AccordionDetails>
                        </Accordion>
                        <BasemapDialog
                            open={!!dialog}
                            initial={editing}
                            takenIds={[...builtinIds, ...entries.map(EntryId)].filter(id => id !== editing?.id)}
                            regions={regions}
                            onClose={() => setDialog(null)}
                            onSave={saveCustom}
                        />
                    </Box>

                    <Box>
                        <WithHelp id="settings.map" label={L.fonts} text={L.font_hint}><Typography variant="subtitle2">{L.fonts}</Typography></WithHelp>
                        {BUILTIN_FONTS.map(f => (
                            <Box key={f.id} style={styles.option}>
                                <FormControlLabel
                                    control={<Checkbox size="small" checked={fontIds.includes(f.id)} onChange={e => setFonts(toggle(fontIds, BUILTIN_FONTS, f.id, e.target.checked))} />}
                                    label={<Typography variant="body2">{labelOf(f.label, locale)}</Typography>}
                                />
                                {localesChip(f.locales)}
                            </Box>
                        ))}
                        <Box sx={{ mt: 1 }}>
                            {defaultSelect(L.default_font, defaultFontId, fonts, id => onChange({ ...value, default_font: id }))}
                        </Box>
                    </Box>
                </Stack>
            </AccordionDetails>
        </Accordion>
    )
}
