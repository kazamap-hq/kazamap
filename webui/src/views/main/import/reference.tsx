import UseApiManager from "@_manager/api"
import { SearchField } from "@_src/components/search_field"
import { useImportLocale } from "@_src/locales/helper"
import * as Icon from "@_resources/icons"
import {
    Accordion, AccordionDetails, AccordionSummary, Alert, Autocomplete, Box, Button, Checkbox, Chip, createFilterOptions, Dialog, DialogActions, DialogContent, DialogTitle,
    FormControlLabel, Link, List, ListItemButton, ListItemText, ListSubheader, MenuItem, Stack, TextField, Tooltip, Typography,
} from "@mui/material"
import { useQueries, useQuery } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import {
    BuildScenarioPlan, BuildScenarioRasterPlan, CanAcquireRasterScenario, LICENSE_ATTENTION_CLASSES, LICENSE_CONFIRM_CLASSES, ScenarioLicenses, type ScenarioScopes, ScenarioOfKind,
    ScenarioRasterName, ScenarioScopeBytes, ScenarioTitle, StrictestLicenseClass,
} from "kazamap-shared/ingest/scenarios"
import { FitBoundsOf, type LonLatBoxes, ParseLonLatBoxes, UnionBoxes } from "kazamap-shared/helpers/lonlat_box"
import { ScenarioGroups } from "kazamap-shared/plugin/registry"
import type {
    AcquireScenarioDef, LicenseClass, LocalizedText, ScenarioDef, ScenarioGuideDef, ScenarioRegistrationDef, ScenarioScopeDef,
} from "kazamap-shared/plugin/types"
import type { ImportAccepted, ImportPlanInput, ImportPlanIssue, ImportTargets } from "kazamap-shared/types/import"
import type { ScenarioScopeValue } from "kazamap-shared/types/scenarios"
import type { TableListItem } from "kazamap-shared/types/tables"
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { useDropzone } from "react-dropzone"
import type * as maplibregl from "maplibre-gl"
import { BoxesRing, FitMapTo, type UserLayer, useMapColors } from "../map/utils"
import { MapView } from "../map"
import { ImportErrorText, ImportIssueText, PackText, ValidateImportPlan, ValueLicenseLine } from "./plan"
import { type AcquirableDef, AcquirableOf, ListedPackScenarios } from "./pack_list"
import { IsScopeDataList, SCOPE_DATA_STALE_TIME, ScopeValuesQueryKey, useScopeData } from "./scope_data"

// Automatic fetch of open data scenarios (data already published is fetched by kazamap).
// A generic core frame: source -> data (two levels), a part for choosing a range (scopes), and a frame for license categories. The contents (sources, data,
// range values, procedure text) are drawn from the region pack's definition (screen parts are not held by packs).
// Imports reference data (code_join, SRID scoring, geocoding): choose the data, range and destination, and send POST /imports with only the plan (no file).
// The fetch URL is fixed on the server side (the web UI does not send URLs). On closed networks (import.scenario_fetch: false in app.yaml),
// it guides the user to drop a file downloaded from the source (index.tsx recognizes reference data files and makes the same Plan).
// Things that cannot be fetched automatically (they need a login or a questionnaire) show the scenario's guide (procedure) and registration (user registration),
// and a drop field there hands the file to the file intake of index.tsx (no new import route is made).

const formatBytes = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${Math.ceil(n / 1024)} KB`

/** "!" marker added to license categories whose conditions must be read (inheritance, non-commercial, etc.) */
const LicenseMark = ({ licenseClass, title }: { licenseClass: LicenseClass, title: string }) =>
    LICENSE_ATTENTION_CLASSES.includes(licenseClass)
        ? <Tooltip title={title}><Icon.Warning color="warning" sx={{ fontSize: 16, verticalAlign: "text-bottom", mx: 0.25 }} /></Tooltip>
        : null

/** License / attribution page (only http(s) ones become links; the manifest check also looks at the shape) */
const isWebUrl = (url: string | undefined): url is string => !!url && /^https?:\/\//.test(url)

/** Turns http(s) URLs in a guide text into links (closing parentheses and punctuation are not part of the URL) */
const LINK_RE = /(https?:\/\/[^\s"'<>（）「」、。]+)/
export const Linked = ({ text }: { text: string }) => (
    <>
        {text.split(LINK_RE).map((part, i) => i % 2 === 1
            ? <Link key={i} href={part} target="_blank" rel="noopener noreferrer" sx={{ wordBreak: "break-all" }}>{part}</Link>
            : <Fragment key={i}>{part}</Fragment>)}
    </>
)

/** List of guide texts (numbered or bulleted) */
const GuideList = ({ items, ordered }: { items: LocalizedText[], ordered?: boolean }) => {
    const L = useImportLocale()
    return (
        <Box component={ordered ? "ol" : "ul"} sx={{ m: 0, pl: 3, "& li": { mb: 0.5 } }}>
            {items.map((t, i) => <Typography key={i} component="li" variant="body2"><Linked text={PackText(L, t)} /></Typography>)}
        </Box>
    )
}

/** User registration guide (collapsible, so it does not bother registered users) */
const RegistrationSection = ({ registration }: { registration: ScenarioRegistrationDef }) => {
    const L = useImportLocale()
    const LG = L.reference.guide
    return (
        <Accordion variant="outlined" disableGutters>
            <AccordionSummary expandIcon={<Icon.Expand />}>
                <Typography variant="body2">{PackText(L, registration.summary)}</Typography>
            </AccordionSummary>
            <AccordionDetails>
                <Stack spacing={1}>
                    <Link href={registration.url} target="_blank" rel="noopener noreferrer" variant="body2" sx={{ display: "inline-flex", alignItems: "center", gap: 0.25 }}>
                        {LG.registration_open}<Icon.OpenExternal sx={{ fontSize: 14 }} />
                    </Link>
                    <GuideList items={registration.steps} ordered />
                    {registration.notes && registration.notes.length > 0 && (
                        <Alert severity="info" sx={{ py: 0 }}><GuideList items={registration.notes} /></Alert>
                    )}
                </Stack>
            </AccordionDetails>
        </Accordion>
    )
}

/** Guide for dropping the file by hand: entry, steps, files to hand over and notes, plus a drop field there (hands the file to the file intake of index.tsx) */
const GuideSection = ({ guide, registration, onFile }: { guide: ScenarioGuideDef, registration?: ScenarioRegistrationDef, onFile: (file: File) => void }) => {
    const L = useImportLocale()
    const LG = L.reference.guide
    return (
        <Stack spacing={1.5}>
            <Typography variant="subtitle2">{LG.title}</Typography>
            <Box>
                <Button variant="outlined" size="small" href={guide.url} target="_blank" rel="noopener noreferrer" endIcon={<Icon.OpenExternal />}>{LG.open}</Button>
            </Box>
            {registration && <RegistrationSection registration={registration} />}
            <GuideList items={guide.steps} ordered />
            {guide.file && (
                <Box>
                    <Typography variant="caption" component="div" sx={{ fontWeight: "bold" }}>{LG.file}</Typography>
                    <Typography variant="body2"><Linked text={PackText(L, guide.file)} /></Typography>
                </Box>
            )}
            {guide.notes && guide.notes.length > 0 && (
                <Alert severity="info" sx={{ py: 0 }}>
                    <Typography variant="caption" component="div" sx={{ fontWeight: "bold" }}>{LG.notes}</Typography>
                    <GuideList items={guide.notes} />
                </Alert>
            )}
            <FileDropBox label={LG.drop} onFile={onFile} />
        </Stack>
    )
}

/** Small drop field (for the manual guide, and for when the source of "Import from scenario / URL" is a file; the file goes to the import screen's file intake) */
export const FileDropBox = ({ label, onFile }: { label: string, onFile: (file: File) => void }) => {
    const dropzone = useDropzone({ multiple: false, onDrop: files => { if (files[0]) { onFile(files[0]) } } })
    return (
        <Box
            {...dropzone.getRootProps({ role: "button", "aria-label": label })}
            sx={{
                p: 2, display: "flex", flexDirection: "column", alignItems: "center", gap: 0.5, textAlign: "center", cursor: "pointer", borderRadius: 1,
                border: 2, borderStyle: "dashed", borderColor: dropzone.isDragActive ? "primary.main" : "divider", bgcolor: dropzone.isDragActive ? "action.hover" : "transparent",
            }}
        >
            <input {...dropzone.getInputProps()} />
            <Icon.DropFile sx={{ color: "text.secondary" }} />
            <Typography variant="body2">{label}</Typography>
        </Box>
    )
}

/**
 * Field to choose one range (from a fixed list, or from the list of imported reference data or the region master (list; GET /scenarios/:id/scopes/:scope)).
 * When the parent range (list.parentScope) has a value chosen in the region master list, only candidates inside it are shown (the chosen value is not cleared).
 */
const ScopeField = ({ scope, scenario, value, parentValues, onChange }: {
    scope: ScenarioScopeDef
    scenario: AcquirableDef
    value: string[]
    /** Value chosen in the parent range (no narrowing if none) */
    parentValues: string[]
    onChange: (v: string[]) => void
}) => {
    const L = useImportLocale()
    const LR = L.reference
    const { GetRows } = UseApiManager()
    const isMaster = !!scope.list && "master" in scope.list
    // Values of imported reference data (the lot number of ABR is the municipality of the town-block reference data). Cannot be chosen without the reference data.
    const valueList = useQuery({
        queryKey: ScopeValuesQueryKey(scenario.id, scope.id),
        queryFn: () => GetRows<ScenarioScopeValue>(`scenarios/${encodeURIComponent(scenario.id)}/scopes/${encodeURIComponent(scope.id)}`),
        // The list of data files (list.data) goes into values when fetched (useScopeData; the same query)
        enabled: !!scope.list && !scope.values,
        retry: false,
        // The region master does not change until the next version upgrade, so it is not re-fetched while the field is shown and is dropped when the field closes (fetched once per opening).
        // A fixed list with bbox also uses the same query as the small map of the range field (ScopeMap) (with the same queryKey and a different gcTime, the larger one wins).
        ...(IsScopeDataList(scope) ? { staleTime: SCOPE_DATA_STALE_TIME } : isMaster || scopeHasBBox(scope) ? { staleTime: Infinity, gcTime: 0 } : { staleTime: 60_000 }),
    })
    const labelByValue = useMemo(() => new Map((valueList.data ?? []).map(v => [v.value, v.labels ? PackText(L, v.labels) : v.label])), [valueList.data, L])
    // Display names of the fixed list (there are 239 countries or regions; every filter lookup needs all display names, so a Map)
    const fixedLabels = useMemo(() => new Map((scope.values ?? []).map(v => [v.value, PackText(L, v.label)])), [scope.values, L])
    // License per value (per country or region of geoBoundaries)
    const valueLicenses = useMemo(() => new Map((scope.values ?? []).flatMap(v => v.license ? [[v.value, v.license] as const] : [])), [scope.values])
    const parentScopeId = scope.list && "master" in scope.list ? scope.list.parentScope : undefined
    const parentScope = parentScopeId ? scenario.acquire.scopes?.find(s => s.id === parentScopeId) : undefined
    const narrowed = !!parentScope && parentValues.length > 0
    // When the parent range value changes, drop selections that are no longer inside it (not dropped when the parent is cleared)
    useEffect(() => {
        if (!narrowed || !valueList.data) { return }
        const inParent = new Set(valueList.data.filter(v => v.parents?.some(p => parentValues.includes(p))).map(v => v.value))
        const kept = value.filter(v => inParent.has(v))
        if (kept.length !== value.length) { onChange(kept) }
    }, [narrowed, parentValues, valueList.data, value, onChange])
    // If the reference data list cannot be fetched, guide the user to where to import it. The region master is not imported, so only say it cannot be read.
    if (scope.list && "reference" in scope.list && valueList.isError) {
        const source = ScenarioOfKind(scope.list.reference)
        return <Alert severity="warning" sx={{ py: 0 }}>{LR.cities_missing.replace("{title}", source ? ScenarioTitle(source, L.pack_text_locale) : scope.list.reference)}</Alert>
    }
    if (scope.list && "master" in scope.list && valueList.isError) {
        return <Alert severity="warning" sx={{ py: 0 }}>{LR.master_missing.replace("{label}", PackText(L, scope.label))}</Alert>
    }
    if (IsScopeDataList(scope) && valueList.isError) {
        return <Alert severity="warning" sx={{ py: 0 }}>{LR.values_missing.replace("{label}", PackText(L, scope.label))}</Alert>
    }
    const options = scope.values
        ? scope.values.map(v => v.value)
        : (valueList.data ?? []).filter(v => !narrowed || v.parents?.some(p => parentValues.includes(p))).map(v => v.value)
    const labelOf = (v: string) => fixedLabels.get(v) ?? (labelByValue.get(v) || v)
    const classOf = (v: string) => valueLicenses.get(v)?.licenseClass
    const max = Math.min(scope.max ?? Infinity, options.length || Infinity)
    const selectedBytes = value.length > 0 ? ScenarioScopeBytes(scenario, { [scope.id]: value }) : null
    const helper = [
        scope.hint ? PackText(L, scope.hint) : null,
        narrowed ? LR.scope_narrowed.replace("{parent}", PackText(L, parentScope.label)) : null,
        !scope.required && value.length === 0 ? LR.scope_all.replace("{size}", formatBytes(scenario.acquire.approxBytes)) : null,
        selectedBytes !== null ? LR.scope_selected_size.replace("{size}", formatBytes(selectedBytes)) : null,
        scope.max ? LR.scope_max.replace("{max}", String(scope.max)) : null,
    ].filter(Boolean).join(" ")
    /** Name of the value's license category (explanation of the "!" marker) */
    const markTitle = (c: LicenseClass) => LR.license_classes[c]
    return (
        <Autocomplete
            multiple
            size="small"
            data-tour={`import.public.scope.${scope.id}`}
            options={options}
            value={value}
            onChange={(_e, v) => onChange(Number.isFinite(max) ? v.slice(0, max) : v)}
            getOptionLabel={labelOf}
            // Can search by value (country or region code JP, prefecture code, etc.) as well as by display name. Candidates cost as much as are drawn, so for ranges chosen on a map (building footprint tiles:
            // 30,000 entries) only the first ones are shown.
            filterOptions={createFilterOptions({ stringify: v => `${labelOf(v)} ${v}`, ...(scopeValuesHaveBBox(scope) ? { limit: OPTIONS_LIMIT } : {}) })}
            // "!" marker on values whose license needs reading (candidates and chosen ones)
            renderOption={(props, option) => {
                const { key, ...rest } = props
                const c = classOf(option)
                return <li key={key} {...rest}>{labelOf(option)}{c && <LicenseMark licenseClass={c} title={markTitle(c)} />}</li>
            }}
            renderValue={(items, getItemProps) => items.map((v, index) => {
                const c = classOf(v)
                const attention = !!c && LICENSE_ATTENTION_CLASSES.includes(c)
                return <Chip size="small" label={labelOf(v)} color={attention ? "warning" : "default"} variant={attention ? "outlined" : "filled"}
                    icon={attention ? <Icon.Warning /> : undefined} title={attention ? markTitle(c) : undefined} {...getItemProps({ index })} key={v} />
            })}
            loading={valueList.isFetching}
            disableCloseOnSelect
            autoHighlight
            renderInput={params => (
                <TextField {...params} label={PackText(L, scope.label)} helperText={helper || undefined} error={!!scope.required && value.length === 0} />
            )}
        />
    )
}

/** Whether the range values have a bbox (a region master list, or a fixed list that declares bbox) */
const scopeHasBBox = (s: ScenarioScopeDef) => !!s.bbox || (!!s.list && "master" in s.list)

/** Whether the values of a fixed list have their own range (the bbox of values). If so, they can be chosen on a map (building footprint tiles). */
const scopeValuesHaveBBox = (s: ScenarioScopeDef) => !!s.values?.some(v => v.bbox)

/** Number of candidates shown in a range field chosen on a map */
const OPTIONS_LIMIT = 100

/** Fixed list value -> range (the value's bbox) */
const useValueBoxes = (scope: ScenarioScopeDef) => useMemo(
    () => new Map((scope.values ?? []).flatMap(v => (b => b ? [[v.value, b] as const] : [])(v.bbox ? ParseLonLatBoxes(v.bbox) : null))),
    [scope.values],
)

/** Range box features (one per value; when crossing the antimeridian, east gets +360 so the box is not cut at the antimeridian) */
const boxFeatures = (items: { boxes: LonLatBoxes, value?: string }[]) => items.flatMap(({ boxes, value }) => (ring => ring ? [{
    type: "Feature" as const, properties: value === undefined ? {} : { value },
    geometry: { type: "Polygon" as const, coordinates: [ring] },
}] : [])(BoxesRing(boxes)))

/** Whether a point is in the range (in any of the boxes) */
const boxesContain = (boxes: LonLatBoxes, lon: number, lat: number) => boxes.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n)

const TILES_LAYER_ID = "scope_tiles"
const SELECTED_TILES_LAYER_ID = "scope_tiles_selected"

/**
 * Dialog to choose a range value on a map (ranges whose values have a bbox; building footprint tiles).
 * Draws the boxes of all values as lines and chooses or removes the value where it is pressed. For overlapping boxes (lat/lon boxes of S2 cells) the one whose center is nearest wins;
 * the same box (Microsoft quadkeys split by region at borders) is handled together. Chosen ones are painted in a separate layer (the layer of all boxes is not rebuilt).
 */
const ScopeTileDialog = ({ scope, value, onChange, open, onClose }: {
    scope: ScenarioScopeDef
    value: string[]
    onChange: (v: string[]) => void
    open: boolean
    onClose: () => void
}) => {
    const L = useImportLocale()
    const LR = L.reference
    const colors = useMapColors()
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    const [overMax, setOverMax] = useState(false)
    const boxes = useValueBoxes(scope)
    const max = scope.max ?? Infinity
    const tilesLayer = useMemo<UserLayer>(() => ({
        id: TILES_LAYER_ID,
        source: { type: "geojson", data: { type: "FeatureCollection", features: boxFeatures([...boxes].map(([v, b]) => ({ boxes: b, value: v }))) } },
        layers: [{ id: "line", type: "line", paint: { "line-color": colors.table, "line-width": 0.5, "line-opacity": 0.5 } }],
    }), [boxes, colors.table])
    const valueKey = value.join(",")
    const userLayers = useMemo<UserLayer[]>(() => [tilesLayer, {
        id: SELECTED_TILES_LAYER_ID,
        source: { type: "geojson", data: { type: "FeatureCollection", features: boxFeatures(value.flatMap(v => (b => b ? [{ boxes: b }] : [])(boxes.get(v)))) } },
        layers: [
            { id: "fill", type: "fill", paint: { "fill-color": colors.table, "fill-opacity": 0.35 } },
            { id: "line", type: "line", paint: { "line-color": colors.table, "line-width": 1.5 } },
        ],
    // value is rebuilt every time, so compare it as a string
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }], [tilesLayer, valueKey, boxes, colors.table])
    // On opening, move to what is chosen (the map's default view if nothing is chosen)
    useEffect(() => {
        if (!map) { return }
        FitMapTo(map, UnionBoxes(value.map(v => boxes.get(v))), { padding: 32, maxZoom: 9, duration: 0 })
    // Only when opened (do not re-fit on every press)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [map])
    useEffect(() => {
        if (!map) { return }
        const onClick = (e: maplibregl.MapMouseEvent) => {
            const { lng, lat } = e.lngLat.wrap()
            const hits = [...boxes].filter(([, b]) => boxesContain(b, lng, lat))
            if (hits.length === 0) { return }
            // The box with the nearest center, and the values with the same box.
            // The center is of one box with east +360 (for a box that crosses, the pressed longitude is shifted to the same side before comparing)
            const distance = (b: LonLatBoxes) => {
                const [w, s, e, n] = FitBoundsOf(b)!
                const x = lng < w ? lng + 360 : lng
                return (x - (w + e) / 2) ** 2 + (lat - (s + n) / 2) ** 2
            }
            const nearest = hits.reduce((a, b) => distance(b[1]) < distance(a[1]) ? b : a)
            const key = nearest[1].join(";")
            const values = hits.filter(([, b]) => b.join(";") === key).map(([v]) => v)
            const selected = values.every(v => value.includes(v))
            if (selected) {
                onChange(value.filter(v => !values.includes(v)))
                setOverMax(false)
                return
            }
            const next = [...value, ...values.filter(v => !value.includes(v))]
            setOverMax(next.length > max)
            if (next.length <= max) { onChange(next) }
        }
        map.on("click", onClick)
        return () => { map.off("click", onClick) }
    }, [map, boxes, value, onChange, max])
    const bytes = value.length > 0 ? (scope.values ?? []).filter(v => value.includes(v.value)).reduce((sum, v) => sum + (v.approxBytes ?? 0), 0) : 0
    const label = PackText(L, scope.label)
    return (
        <Dialog open={open} onClose={onClose} fullWidth maxWidth="lg">
            <DialogTitle>{LR.tile_dialog_title.replace("{label}", label)}</DialogTitle>
            <DialogContent>
                <Stack spacing={1}>
                    <Typography variant="body2">{LR.tile_dialog_hint}</Typography>
                    <Box sx={{ height: "60vh", borderRadius: 1, overflow: "hidden", border: 1, borderColor: "divider" }}>
                        <MapView purpose="import" userLayers={userLayers} onMapChange={setMap} />
                    </Box>
                    <Typography variant="body2" sx={{ color: overMax ? "warning.main" : "text.secondary" }}>
                        {value.length > 0 ? LR.tile_dialog_status.replace("{count}", String(value.length)).replace("{size}", formatBytes(bytes)) : LR.tile_dialog_none}
                        {Number.isFinite(max) ? ` ${(overMax ? LR.tile_dialog_over_max : LR.scope_max).replace("{max}", String(max))}` : ""}
                    </Typography>
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{LR.tile_dialog_close}</Button>
            </DialogActions>
        </Dialog>
    )
}

/** Entry for choosing on a map (button and dialog under the range field) */
const ScopeTilePicker = ({ scope, value, onChange }: { scope: ScenarioScopeDef, value: string[], onChange: (v: string[]) => void }) => {
    const L = useImportLocale()
    const [open, setOpen] = useState(false)
    return (
        <>
            <Box>
                <Button size="small" variant="outlined" startIcon={<Icon.Map />} onClick={() => setOpen(true)}>{L.reference.pick_on_map}</Button>
            </Box>
            {/* The map is built only while open (30,000 boxes) */}
            {open && <ScopeTileDialog scope={scope} value={value} onChange={onChange} open onClose={() => setOpen(false)} />}
        </>
    )
}

/**
 * Small map of a range field: draws the range (bbox) of the chosen values as boxes and moves to it. With nothing chosen, the map's default view
 * (also restored after deselecting; the whole list reaches remote islands and is too wide; Tokyo reaches Minami-Torishima). The list is the same query as the range field (GET /scenarios/:id/scopes/:scope; a fixed list is fetched only when bbox is declared).
 */
const ScopeMap = ({ scenario, scopes }: { scenario: AcquirableDef, scopes: ScenarioScopes }) => {
    const { GetRows } = UseApiManager()
    const colors = useMapColors()
    const [map, setMap] = useState<maplibregl.Map | null>(null)
    // Default view of the map (the position before moving; restored when the selection becomes empty)
    const initialView = useRef<{ center: maplibregl.LngLatLike, zoom: number } | null>(null)
    const withBBox = (scenario.acquire.scopes ?? []).filter(scopeHasBBox)
    const lists = useQueries({
        queries: withBBox.map(scope => ({
            queryKey: ["scenarios", scenario.id, "scopes", scope.id],
            queryFn: () => GetRows<ScenarioScopeValue>(`scenarios/${encodeURIComponent(scenario.id)}/scopes/${encodeURIComponent(scope.id)}`),
            retry: false,
            // Same as the range field (the region master is dropped when the field closes)
            staleTime: Infinity,
            gcTime: 0,
        })),
    })
    // A value's range is one box or an array of boxes (ParseLonLatBoxes; 2 when crossing the antimeridian)
    const bboxes = lists.map(l => new Map((l.data ?? []).flatMap(v => (b => b ? [[v.value, b] as const] : [])(ParseLonLatBoxes(v.bbox)))))
    // For a fixed list whose values have their own range (building footprint tiles), that range
    const fixed = (scenario.acquire.scopes ?? []).filter(scopeValuesHaveBBox).flatMap(scope => (scopes[scope.id] ?? []).flatMap(v => {
        const b = scope.values?.find(x => x.value === v)?.bbox
        const boxes = b ? ParseLonLatBoxes(b) : null
        return boxes ? [boxes] : []
    }))
    const selected = [...withBBox.flatMap((scope, i) => (scopes[scope.id] ?? []).flatMap(v => { const b = bboxes[i].get(v); return b ? [b] : [] })), ...fixed]
    const frame = UnionBoxes(selected)
    const frameKey = frame?.join(";") ?? ""
    useEffect(() => {
        if (!map) { return }
        initialView.current ??= { center: map.getCenter(), zoom: map.getZoom() }
        if (!frame) {
            map.jumpTo(initialView.current)
            return
        }
        FitMapTo(map, frame, { padding: 16, maxZoom: 12, duration: 0 })
    // frame is rebuilt every time, so compare it as a string
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [map, frameKey])
    const selectedKey = selected.map(b => b.join(";")).join("|")
    const userLayers = useMemo<UserLayer[]>(() => [{
        id: "scope_bbox",
        source: {
            type: "geojson",
            data: {
                type: "FeatureCollection",
                // One box per value
                features: boxFeatures(selected.map(b => ({ boxes: b }))),
            },
        },
        layers: [
            { id: "fill", type: "fill", paint: { "fill-color": colors.table, "fill-opacity": 0.12 } },
            { id: "line", type: "line", paint: { "line-color": colors.table, "line-width": 1.5 } },
        ],
    // selected is rebuilt every time, so compare it as a string
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }], [selectedKey, colors.table])
    return (
        <Box sx={{ height: 200, borderRadius: 1, overflow: "hidden", border: 1, borderColor: "divider" }}>
            <MapView purpose="import" userLayers={userLayers} onMapChange={setMap} />
        </Box>
    )
}

/**
 * Automatic fetch: choose the range and destination and send POST /imports without a file (plan only).
 * A raster scenario (WorldPop) uses a name shown in the list (default is the title plus the chosen range value) instead of a destination table.
 */
const AcquireForm = ({ scenario, targets, tables, form, setForm, licenseOk, onSubmitted, onCancel }: {
    scenario: AcquirableDef
    targets: ImportTargets | null | undefined
    tables: TableListItem[] | undefined
    form: ReferenceForm
    setForm: (fn: (f: ReferenceForm) => ReferenceForm) => void
    /** Whether the license confirmation (non-commercial etc. needs a checkbox) is done */
    licenseOk: boolean
    /** plan is the Plan that was sent (used to register a schedule from an AI draft) */
    onSubmitted: (importId: string, plan: ImportPlanInput) => void
    onCancel: () => void
}) => {
    const L = useImportLocale()
    const LR = L.reference
    const { PostFirst } = UseApiManager()
    const raster = CanAcquireRasterScenario(scenario) ? scenario : null
    const reference = scenario.provides ? targets?.references[scenario.provides.reference] : undefined
    const schemas = targets?.schemas ?? []
    const { scopes, target, name, replace } = form
    const setScopes = (fn: (s: ScenarioScopes) => ScenarioScopes) => setForm(f => ({ ...f, scopes: fn(f.scopes) }))
    const setTarget = (target: ReferenceForm["target"]) => setForm(f => ({ ...f, target }))
    const schema = target?.schema ?? (reference && schemas.includes(reference.schema) ? reference.schema : schemas[0] ?? "")
    const table = target?.table ?? reference?.table ?? (raster ? "" : (scenario as AcquireScenarioDef).plan.defaultTable)
    const exists = !raster && !!tables?.some(t => t.table_schema === schema && t.table_name === table)
    // Raster name: follows the range until edited
    const rasterName = raster ? name ?? ScenarioRasterName(raster, scopes, L.pack_text_locale) : ""
    const [submitting, setSubmitting] = useState(false)
    const [error, setError] = useState<{ reason: string | null, message: string | null, issues: ImportPlanIssue[] } | null>(null)

    const plan = useMemo(() => {
        const source = { type: "scenario" as const, scopes: Object.fromEntries(Object.entries(scopes).filter(([, v]) => v.length > 0)) }
        return raster ? BuildScenarioRasterPlan(raster, { source, name: rasterName.trim() }) : BuildScenarioPlan(scenario as AcquireScenarioDef, {
            source, schema, table, replace: exists && replace,
            // Geometry when reference data exists (KEY_CODE of statistics tables -> small area boundaries): reference data that exists and can be read
            references: Object.entries(targets?.references ?? {}).filter(([, r]) => r.exists && r.readable).map(([k]) => k),
        })
    }, [scenario, raster, rasterName, scopes, schema, table, exists, replace, targets])
    const validation = useMemo(() => ValidateImportPlan(plan), [plan])
    const fetchDisabled = targets?.scenario_fetch === false
    const canSubmit = !!targets && !fetchDisabled && validation.ok && (!!raster || !!schema) && (!exists || replace) && licenseOk && !submitting
    const notDefault = !!reference && (reference.schema !== schema || reference.table !== table)
    // Estimate of the fetch size (sum of the chosen values; for things whose size is not decided by value, such as a WorldPop 1 km year, or when nothing is chosen, the whole scenario).
    // Over the limit (import.max_upload_bytes) the fetch ends with fetch_failed midway, so it is announced first (not blocked).
    const expectedBytes = ScenarioScopeBytes(scenario, scopes) ?? (Object.values(scopes).every(v => v.length === 0)
        || !(scenario.acquire.scopes ?? []).some(s => s.values?.some(v => v.approxBytes !== undefined)) ? scenario.acquire.approxBytes : null)
    const tooLarge = validation.ok && !!targets && expectedBytes !== null && expectedBytes > targets.max_upload_bytes

    const submit = async () => {
        setSubmitting(true)
        setError(null)
        try {
            // No file is sent (the server fetches from the scenario's fixed URL)
            const body = new FormData()
            body.append("plan", JSON.stringify(plan))
            const res = await PostFirst<ImportAccepted>("imports", body)
            if (!res?.import_id) { throw new Error("no import_id") }
            onSubmitted(res.import_id, plan)
        } catch (e) {
            const data = (e as AxiosError<{ reason?: string, message?: string, detail?: ImportPlanIssue[] }>)?.response?.data
            setError({ reason: data?.reason ?? null, message: data?.message ?? (data ? null : String((e as Error)?.message ?? e)), issues: Array.isArray(data?.detail) ? data.detail : [] })
        } finally {
            setSubmitting(false)
        }
    }

    return (
        <>
            {(scenario.acquire.scopes ?? []).map(scope => (
                <Fragment key={`${scenario.id}:${scope.id}`}>
                    <ScopeField scope={scope} scenario={scenario} value={scopes[scope.id] ?? []}
                        parentValues={scope.list && "master" in scope.list && scope.list.parentScope ? scopes[scope.list.parentScope] ?? [] : []}
                        onChange={v => setScopes(s => ({ ...s, [scope.id]: v }))} />
                    {scopeValuesHaveBBox(scope) && (
                        <ScopeTilePicker scope={scope} value={scopes[scope.id] ?? []} onChange={v => setScopes(s => ({ ...s, [scope.id]: v }))} />
                    )}
                </Fragment>
            ))}
            {(scenario.acquire.scopes ?? []).some(s => scopeHasBBox(s) || scopeValuesHaveBBox(s)) && <ScopeMap scenario={scenario} scopes={scopes} />}
            {(scenario.acquire.scopes ?? []).length === 0 && (
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{formatBytes(scenario.acquire.approxBytes)}</Typography>
            )}
            {reference && (
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {LR.current.replace("{table}", `${reference.schema}.${reference.table}`)}
                    {reference.exists ? (reference.version ? LR.current_version.replace("{version}", reference.version) : "") : LR.current_none}
                </Typography>
            )}
            {raster && <TextField size="small" fullWidth label={L.raster.fields.name} value={rasterName} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />}
            {!raster && <Stack direction="row" spacing={1}>
                <TextField select size="small" label={L.fields.schema} value={schema} sx={{ minWidth: 160 }}
                    onChange={e => setTarget({ schema: e.target.value, table })}>
                    {schemas.map(n => <MenuItem key={n} value={n} dense>{n}</MenuItem>)}
                </TextField>
                <TextField size="small" fullWidth label={L.fields.table} value={table} onChange={e => setTarget({ schema, table: e.target.value })}
                    error={exists && !replace} helperText={exists && !replace ? LR.exists : undefined} />
            </Stack>}
            {exists && (
                <FormControlLabel
                    control={<Checkbox size="small" checked={replace} onChange={e => setForm(f => ({ ...f, replace: e.target.checked }))} />}
                    label={<Typography variant="body2">{LR.replace}</Typography>}
                />
            )}
            {tooLarge && <Alert severity="warning" sx={{ py: 0 }}>{LR.too_large.replace("{size}", formatBytes(expectedBytes!)).replace("{max}", formatBytes(targets!.max_upload_bytes))}</Alert>}
            {notDefault && reference && <Alert severity="warning" sx={{ py: 0 }}>{LR.not_default.replace("{table}", `${reference.schema}.${reference.table}`)}</Alert>}
            {!raster && targets && schemas.length === 0 && <Typography variant="body2" sx={{ color: "error.main" }}>{L.no_target}</Typography>}
            {!validation.ok && validation.issues.slice(0, 4).map((i, k) => (
                <Typography key={k} variant="caption" sx={{ color: "warning.main" }}>{ImportIssueText(L, i, [])}</Typography>
            ))}
            {error && (
                <Alert severity="error" sx={{ py: 0, whiteSpace: "pre-line" }}>
                    {error.reason ? ImportErrorText(L, error.reason) : L.errors.submit_failed}
                    {error.message && <Typography variant="caption" component="div">{error.message}</Typography>}
                    {error.issues.slice(0, 4).map((i, k) => <Typography key={k} variant="caption" component="div">{ImportIssueText(L, i, [])}</Typography>)}
                </Alert>
            )}
            <Stack direction="row" spacing={1}>
                <Button variant="contained" startIcon={<Icon.ImportPublicData />} disabled={!canSubmit} onClick={submit}>{LR.submit}</Button>
                <Button onClick={onCancel}>{LR.cancel}</Button>
            </Stack>
        </>
    )
}

/** Selection of the open data fetch. The caller (use_import_state.ts) holds it so that it stays when an import fails and the user returns with "fix settings" */
export type ReferenceForm = {
    /** null is the first of the list */
    scenarioId: string | null
    scopes: ScenarioScopes
    /** Check for the license confirmation */
    licenseConfirmed: boolean
    /** Storage location. null is the default of the reference data scenario */
    target: { schema: string, table: string } | null
    /** Raster name. null follows the range */
    name: string | null
    replace: boolean
}

/** The pack scenario chosen (null is the first of the list; null if the list is empty) */
export const SelectedPackScenario = (form: ReferenceForm): ScenarioDef | null =>
    ListedPackScenarios().find(p => p.id === form.scenarioId) ?? ListedPackScenarios()[0] ?? null
/** Source of a pack scenario: automatic fetch (the server fetches from a fixed URL) or file (a manual drop guide, or something with a way to recognize the file = detect) */
export const PackScenarioSources = (scenario: ScenarioDef): ("auto" | "file")[] => [
    ...AcquirableOf(scenario) ? ["auto" as const] : [],
    ...scenario.guide || scenario.detect ? ["file" as const] : [],
]

/** Number of open data entries from which a filter field is shown (fewer are just listed) */
const PACK_LIST_FILTER_MIN = 8

/**
 * List of open data (the open data entry of scenario_entry.tsx; the two dropdowns source -> data were replaced by choosing from a list).
 * Names are listed under a heading per source, and the pressed data is chosen (range and storage location are chosen again). With many entries, they can be filtered by name, description or source.
 */
export const PackScenarioList = ({ form, setForm }: { form: ReferenceForm, setForm: (fn: (f: ReferenceForm) => ReferenceForm) => void }) => {
    const L = useImportLocale()
    const LR = L.reference
    const [filter, setFilter] = useState("")
    const all = ListedPackScenarios()
    const selected = SelectedPackScenario(form)
    const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const groupLabel = (id: string) => { const g = ScenarioGroups().find(v => v.id === id); return g ? PackText(L, g.label) : id }
    const matches = (p: ScenarioDef) => {
        const text = [PackText(L, p.title), p.hint ? PackText(L, p.hint) : "", PackText(L, p.publisher), groupLabel(p.group)].join(" ").toLowerCase()
        return words.every(w => text.includes(w))
    }
    // Source order follows the pack's definition (ScenarioGroups). Only sources that have scenarios.
    const groups = ScenarioGroups().map(g => ({ g, items: all.filter(p => p.group === g.id && matches(p)) })).filter(v => v.items.length)
    const choose = (id: string) => {
        if (id === selected?.id) { return }
        // Storage location and name are chosen again (same as rebuilding with the former key={acquirable.id})
        setForm(() => ({ scenarioId: id, scopes: {}, licenseConfirmed: false, target: null, name: null, replace: false }))
    }
    return (
        <Stack spacing={1} sx={{ minWidth: 0 }}>
            {all.length >= PACK_LIST_FILTER_MIN && (
                <Box sx={{ display: "flex" }}><SearchField value={filter} onChange={setFilter} placeholder={LR.list_filter} /></Box>
            )}
            {/* data-tour and data-value are targeted by the guide's screenshots (docs-site/scripts/shots/list.mts) */}
            <List dense disablePadding sx={{ overflow: "auto", border: 1, borderColor: "divider", borderRadius: 1, maxHeight: { xs: "40vh", md: "60vh" } }} data-tour="import.public.list">
                {groups.map(({ g, items }) => (
                    <Fragment key={g.id}>
                        {/* Source headings are distinguished from rows by surface color, smaller bold text and an icon. Rows are indented. */}
                        <ListSubheader sx={{
                            display: "flex", alignItems: "center", gap: 1, lineHeight: "2.25rem", bgcolor: "surface.high", color: "text.secondary",
                            fontSize: "0.75rem", fontWeight: 700, borderTop: 1, borderBottom: 1, borderColor: "divider", "&:first-of-type": { borderTop: 0 },
                        }}>
                            <Icon.ImportPublicData sx={{ fontSize: 16 }} />
                            {PackText(L, g.label)}
                        </ListSubheader>
                        {items.map(p => (
                            <ListItemButton key={p.id} selected={p.id === selected?.id} onClick={() => choose(p.id)} sx={{ pl: 4 }} data-tour="import.public.item" data-value={p.id}>
                                {/* The description (hint) is shown in the right field (listing it would repeat the same note) */}
                                <ListItemText primary={PackText(L, p.title)} />
                            </ListItemButton>
                        ))}
                    </Fragment>
                ))}
                {!groups.length && <Typography variant="body2" sx={{ color: "text.secondary", p: 2 }}>{LR.list_empty}</Typography>}
            </List>
        </Stack>
    )
}

/**
 * Field of the chosen data in the open data entry (scenario_entry.tsx): attribution, license and notes. When the source is automatic fetch, the step 3 destination part
 * (range, license confirmation, storage location) is shown below it. For a file, a manual drop guide or a drop field. Data is chosen in the list (PackScenarioList).
 */
export const PackScenarioSection = ({ source, targets, tables, form, setForm, onSubmitted, onCancel, onFile, sourcePicker, rulesNote }: {
    source: "auto" | "file"
    targets: ImportTargets | null | undefined
    tables: TableListItem[] | undefined
    form: ReferenceForm
    setForm: (fn: (f: ReferenceForm) => ReferenceForm) => void
    /** plan is the Plan that was sent (used to register a schedule from an AI draft) */
    onSubmitted: (importId: string, plan: ImportPlanInput) => void
    onCancel: () => void
    /** File dropped following the guide, or in the drop field (goes to the import screen's file intake) */
    onFile: (file: File) => void
    /** Choice of source (shown after attribution and notes, before the step 3 destination and the drop field) */
    sourcePicker?: ReactNode
    /** Note of a scenario that has grouping rules */
    rulesNote?: string
}) => {
    const L = useImportLocale()
    const LR = L.reference
    const { scopes, licenseConfirmed } = form
    // The range of data file lists (building footprint tiles, etc.) uses values fetched from the API
    const scenario: ScenarioDef = useScopeData(ListedPackScenarios().find(p => p.id === form.scenarioId) ?? ListedPackScenarios()[0])
    const acquirable = source === "auto" ? AcquirableOf(scenario) : null
    const fetchDisabled = targets?.scenario_fetch === false
    // Effective licenses: those of the whole data plus those of the chosen values. Warnings and confirmations include the strictest one (cheap to compute, so not memoized)
    const licenses = ScenarioLicenses(scenario, scopes)
    const classes = [...new Set(licenses.map(l => l.license.licenseClass))]
    const strictest = StrictestLicenseClass(classes)
    // When the license category is non-commercial etc., import is not allowed without the confirmation checkbox. Only before "Fetch and import" of automatic fetch
    // (for things handed over as files, it is confirmed in the reference data bar of step 3).
    const needsConfirm = !!acquirable && classes.some(c => LICENSE_CONFIRM_CLASSES.includes(c))
    const warnings = classes.flatMap(c => Object.hasOwn(LR.license_warnings, c) ? [LR.license_warnings[c as keyof typeof LR.license_warnings]] : [])
    /** Display name of a range value */
    const valueLabel = (scopeId: string, value: string) => {
        const label = scenario.acquire?.scopes?.find(s => s.id === scopeId)?.values?.find(v => v.value === value)?.label
        return label ? PackText(L, label) : value
    }

    return (
        <Stack spacing={2}>
            <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{PackText(L, scenario.title)}</Typography>
            {scenario.hint && <Typography variant="caption" sx={{ color: "text.secondary" }}>{PackText(L, scenario.hint)}</Typography>}
            <Box>
                <Typography variant="caption" component="div">{LR.version.replace("{version}", scenario.version)} · {PackText(L, scenario.publisher)}</Typography>
                <Typography variant="caption" component="div">
                    {LR.license_class.replace("{class}", LR.license_classes[strictest])}
                    <LicenseMark licenseClass={strictest} title={LR.license_classes[strictest]} />
                </Typography>
                <Typography variant="caption" component="div">{LR.license.replace("{license}", scenario.license)}</Typography>
                <Typography variant="caption" component="div">{(acquirable && !scenario.raster ? LR.attribution : LR.guide.attribution).replace("{attribution}", scenario.attribution)}</Typography>
                {scenario.boundaryPolicy && (
                    <Typography variant="caption" component="div">{LR.boundary_policy.replace("{policy}", PackText(L, scenario.boundaryPolicy))}</Typography>
                )}
                <Link href={scenario.homepage} target="_blank" rel="noopener noreferrer" variant="caption" sx={{ display: "inline-flex", alignItems: "center", gap: 0.25 }}>
                    {LR.homepage}<Icon.OpenExternal sx={{ fontSize: 12 }} />
                </Link>
            </Box>
            {licenses.length > 1 && (
                <Box>
                    <Typography variant="caption" component="div" sx={{ fontWeight: "bold" }}>{LR.value_licenses}</Typography>
                    {licenses.slice(1).map(({ license: l, values }) => (
                        <Typography key={`${l.licenseClass}:${l.license}:${l.attribution}`} variant="caption" component="div" sx={{ pl: 1 }}>
                            <LicenseMark licenseClass={l.licenseClass} title={LR.license_classes[l.licenseClass]} />
                            {ValueLicenseLine(LR, values.map(v => valueLabel(v.scope, v.value)), l.licenseClass, l.license, l.attribution)}
                            {isWebUrl(l.url) && (
                                <Link href={l.url} target="_blank" rel="noopener noreferrer" sx={{ ml: 0.5, display: "inline-flex", alignItems: "center" }}>
                                    <Icon.OpenExternal sx={{ fontSize: 12 }} />
                                </Link>
                            )}
                        </Typography>
                    ))}
                </Box>
            )}
            {warnings.length > 0 && (
                <Alert severity={needsConfirm ? "warning" : "info"} sx={{ py: 0, whiteSpace: "pre-line" }}>
                    {warnings.map(w => <div key={w}>{w}</div>)}
                    <Typography variant="caption" component="div">{LR.license_note}</Typography>
                </Alert>
            )}
            {/* Note that needs inheritance (obligation to convey the nature of the data, Survey Act, etc.) */}
            {scenario.notices && scenario.notices.length > 0 && (
                <Alert severity="warning" sx={{ py: 0 }}>
                    <Typography variant="caption" component="div" sx={{ fontWeight: "bold" }}>{LR.guide.notices}</Typography>
                    <GuideList items={scenario.notices} />
                </Alert>
            )}
            {rulesNote && <Typography variant="caption" sx={{ color: "text.secondary" }}>{rulesNote}</Typography>}
            {sourcePicker}
            {acquirable && (
                <>
                    {/* Step 3 destination (the range and license confirmation come before the import button) */}
                    <Typography variant="subtitle2" sx={{ pt: 1, borderTop: 1, borderColor: "divider" }}>{L.scenario_entry.dest_title}</Typography>
                    {fetchDisabled && <Alert severity="info" sx={{ whiteSpace: "pre-line" }}>{LR.fetch_disabled}</Alert>}
                    {needsConfirm && (
                        <FormControlLabel
                            control={<Checkbox size="small" checked={licenseConfirmed} onChange={e => setForm(f => ({ ...f, licenseConfirmed: e.target.checked }))} />}
                            label={<Typography variant="body2">{LR.license_confirm}</Typography>}
                        />
                    )}
                    <AcquireForm key={acquirable.id} scenario={acquirable} targets={targets} tables={tables} form={form} setForm={setForm}
                        licenseOk={!needsConfirm || licenseConfirmed} onSubmitted={onSubmitted} onCancel={onCancel} />
                </>
            )}
            {source === "file" && (scenario.guide
                ? <GuideSection guide={scenario.guide} registration={scenario.registration} onFile={onFile} />
                : <FileDropBox label={L.scenario_entry.drop_file} onFile={onFile} />)}
        </Stack>
    )
}
