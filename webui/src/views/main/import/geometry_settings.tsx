import UseApiManager from "@_manager/api"
import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Autocomplete, Box, Button, Chip, FormControlLabel, IconButton, LinearProgress, MenuItem, Stack, Switch, TextField, ToggleButton, ToggleButtonGroup, Tooltip, Typography,
} from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { CodeJoinKinds, type CodeJoinKind } from "kazamap-shared/ingest/code_join"
import { GeocodeCoarseLevelLabels, GeocodeLevelLabel, GeocodeLevelsBelow, GeocodeResultLevels, GeocoderFor, GeocoderLabel, type GeocodeResultLevel } from "kazamap-shared/ingest/geocode"
import type { GeometryGuess } from "kazamap-shared/ingest/geometry_guess"
import { ScenarioOfKind, ScenarioTitle } from "kazamap-shared/ingest/scenarios"
import { DatumHintOf, DatumShortLabelOf, DescribeSrid, type ScoredSridCandidate, SridCandidateKey, SridDatumFamilies, SridLabelOf, SridOptions } from "kazamap-shared/ingest/srid"
import { CodeKeyOf, ExtensionPackInstalled, Geocoders, GridOf, Grids, Localized, MasterOf, ReferenceOf } from "kazamap-shared/plugin/registry"
import {
    ApplyGuess, CanTo4326, CodeJoinLabel, DatumLabel, DefaultGrid, EffectiveSwap, FIXED_SRID_MODES, type GeometryMode, GridLabel, type ImportFormState, IsGuessApplied, ParseSrid,
    PackText, RegionName, SOURCE_GEOMETRY_MODES, STRING_GEOMETRY_MODES, SridGroup, SridLabel, SubdivisionName,
} from "./plan"
import type { ImportCodeJoinMaster, ImportTargets } from "kazamap-shared/types/import"
import type { PreviewCandidates } from "./preview"
import { Section } from "./settings"

// Geometry settings: method, columns, guess, SRID (an Autocomplete chosen by name), and SRID candidates.
// Used by the import screen (index.tsx) and by the screen that adds a geometry later (add_geometry.tsx). The state is held by the caller

type Geometry = ImportFormState["geometry"]

/**
  * The zone number when the query filters by zone number ("zone 9", "9-kei" in Japanese). forms are the shapes in the language file ({n} is the number, a space means 0 or more spaces).
  * The query is normalized with NFKC and lowercased
 */
const zoneOfQuery = (q: string, forms: readonly string[]): number | null => {
    for (const form of forms) {
        const [before, after = ""] = form.normalize("NFKC").toLowerCase().split("{n}")
        const part = (t: string) => t.trim().split(/\s+/).filter(Boolean).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*")
        const m = new RegExp(`^${part(before)}\\s*(\\d{1,2})\\s*${part(after)}$`).exec(q)
        if (m) { return Number(m[1]) }
    }
    return null
}

/** Display name of the scenario of a reference data kind (the kind's display name or id if this build's packs do not have it) */
const scenarioTitleOf = (L: ReturnType<typeof useImportLocale>, kind: string) => {
    const scenario = ScenarioOfKind(kind)
    return scenario ? ScenarioTitle(scenario, L.pack_text_locale) : Localized(ReferenceOf(kind)?.label, L.pack_text_locale) || kind
}

/** Reference data kind (ID or alias) -> current ID */
const referenceIdOf = (kind: string) => ReferenceOf(kind)?.id ?? kind

/** Range in which the scenario of a reference data kind fetches (county, municipality, etc.; only the whole if none) */
const scopesOf = (kind: string) => ScenarioOfKind(referenceIdOf(kind))?.acquire?.scopes

/** Range in which files are fetched separately (each of files; US ADDRFEAT is per county, and a state only narrows candidates). The last range if each is absent */
const fileScopeOf = (kind: string) => {
    const acquire = ScenarioOfKind(referenceIdOf(kind))?.acquire
    const each = acquire?.files.find(f => f.each)?.each
    return acquire?.scopes?.find(s => s.id === each) ?? acquire?.scopes?.at(-1)
}

/** Number of candidates in the list (those differing only in datum are shown under the chosen candidate) */
const CANDIDATE_ROWS = 6

const styles = {
    candidate: {
        display: "grid",
        gridTemplateColumns: "auto minmax(0, 1fr) auto",
        alignItems: "center",
        columnGap: "0.5rem",
        padding: "0.125rem 0.5rem",
        borderRadius: "4px",
        cursor: "pointer",
        textAlign: "start",
        width: "100%",
        border: "none",
        background: "none",
        font: "inherit",
        color: "inherit",
    },
    reasons: {
        display: "flex",
        flexWrap: "wrap",
        gap: "0.25rem",
        marginTop: "2px",
    },
} satisfies StyleSet

/** State of the candidate calculation. flipped: the x / y columns are swapped compared with when the candidates were calculated (read the swap of a candidate the other way) */
export interface CandidatesState {
    computing: boolean
    result: PreviewCandidates | null
    error: string | null
    flipped: boolean
}

/** SRID field: search and choose by name (the value is the SRID). A number that is not in the table can be entered as is */
export const SridField = ({ value, onChange, placeholder, error, helperText, label }: {
    value: string
    onChange: (srid: string) => void
    placeholder?: string
    error?: boolean
    helperText?: string
    label?: string
}) => {
    const L = useImportLocale()
    const srid = ParseSrid(value)
    const all = SridOptions()
    const options = srid && !all.includes(srid) ? [srid, ...all] : all
        // Searchable by number or name (the label contains the number). Full-width digits and Roman numerals are normalized with NFKC
    const filter = (opts: number[], inputValue: string) => {
        const q = inputValue.normalize("NFKC").toLowerCase().trim()
        if (!q || q === (srid ? SridLabel(L, srid).toLowerCase() : "")) { return opts }
                // "zone 9" (in Japanese "9-kei" or "dai 9-kei") filters by zone number (so that "1-kei" does not match everything containing 1). The shapes come from the language file
        const zone = zoneOfQuery(q, L.fields.srid_zone_queries)
        if (zone !== null) { return opts.filter(o => DescribeSrid(o)?.zone === zone && DescribeSrid(o)?.kind === "plane") }
        return opts.filter(o => SridLabel(L, o).normalize("NFKC").toLowerCase().includes(q))
    }
    return (
        <Autocomplete<number, false, false, true>
            size="small"
            freeSolo
            autoHighlight
                        // With freeSolo by default, the name of the selected value is not selected on focus, so typed characters land in the middle of the name and match no candidate
            selectOnFocus
            options={options}
            value={srid}
            groupBy={o => SridGroup(L, o)}
            getOptionLabel={o => typeof o === "number" ? SridLabel(L, o) : o}
            filterOptions={(opts, { inputValue }) => filter(opts, inputValue)}
            onChange={(_e, v) => {
                if (v === null) { onChange(""); return }
                if (typeof v === "number") { onChange(String(v)); return }
                                // When committed with the typed text as is: a number is that number. For a name (such as "9-kei"), picking only the digits would give another SRID (9),
                                // so use the first filtered candidate (it may be committed without choosing a candidate, e.g. after the Enter that confirms IME input). If nothing matches, do not change
                const number = /^(?:epsg\s*:?)?\s*(\d+)$/i.exec(v.normalize("NFKC").trim())?.[1]
                const first = number ? null : filter(options, v)[0]
                if (number || first) { onChange(number ?? String(first)) }
            }}
            renderInput={params => (
                <TextField
                    {...params}
                    label={label ?? L.fields.srid}
                    placeholder={placeholder || L.fields.srid_search}
                    error={error}
                    helperText={helperText}
                    slotProps={{ ...params.slotProps, inputLabel: { ...params.slotProps?.inputLabel, shrink: true } }}
                />
            )}
        />
    )
}

/** Explanation of the guess ("X / Y from the column names ...") */
const GuessText = ({ guess }: { guess: GeometryGuess }) => {
    const L = useImportLocale()
    const text = guess.type === "xy"
        ? (guess.by === "name" ? L.guess.xy_name : L.guess.xy_range).replace("{x}", guess.x).replace("{y}", guess.y)
        : guess.type === "grid" ? L.guess.grid.replace("{column}", guess.source).replace("{grid}", GridLabel(L, guess.grid))
            : guess.type === "code_join" ? L.guess.code_join.replace("{column}", guess.source).replace("{code}", CodeJoinLabel(L, guess.code))
                : guess.type === "geocode" ? L.guess.geocode.replace("{column}", guess.sources.join(L.list_separator))
                : L.guess.string.replace("{column}", guess.source).replace("{type}", guess.type.toUpperCase())
    return (
        <>
            {text}
            {"srid" in guess && guess.srid ? ` ${L.guess.srid_in_value.replace("{srid}", String(guess.srid))}` : ""}
        </>
    )
}

/** Response of POST /imports/match (ReferenceMatch in manager/ingest/reference.ts) */
interface ReferenceMatch {
    values: number
    invalid: number
    matched: number
    unmatched_keys: ReferenceMatchKey[]
    abolished_keys?: ReferenceMatchKey[]
    master?: ImportCodeJoinMaster
}

/**
  * State of a key and its master: unknown = does not exist, abolished = abolished, no_shape = has no shape,
  * reference_missing = not in the reference data but in the master
 */
interface ReferenceMatchKey {
    key: string
    count: number
    status?: "unknown" | "abolished" | "no_shape" | "reference_missing"
    valid_to?: string
    name?: Record<string, string>
}

/** Number of sample values checked at once */
const MATCH_SAMPLE = 500

/** Joins the sample values of each column (in row order) per row (the address for geocode; empty values are skipped, same as concat_ws on the server) */
const JoinRowValues = (columns: string[][]): string[] =>
    Array.from({ length: Math.max(0, ...columns.map(c => c.length)) }, (_v, i) => columns.map(c => c[i] ?? "").join(""))

/**
  * State of the reference data of code_join and how many rows can be joined with the sample values.
  * If the reference data is missing or cannot be read, says so (the import fails with reference_not_found / permission_denied)
 */
const CodeJoinStatus = ({ code, values, references }: { code: CodeJoinKind, values: string[], references: ImportTargets["references"] | null | undefined }) => {
    const L = useImportLocale()
    const { PostFirst } = UseApiManager()
        // Reference data needed for the join (CodeKeyDef.reference of the region pack; a postal code is turned into a municipality with KEN_ALL, then the boundary)
    const ref = CodeKeyOf(code)?.reference
    const boundary = ref ? referenceIdOf(ref.boundary) : ""
    const via = ref?.via ? referenceIdOf(ref.via) : null
    const needed = [boundary, ...(via ? [via] : [])]
        // Even without a boundary table, if a region master exists, join with its simplified shapes
    const master = references && !references[boundary]?.exists ? references[boundary]?.master ?? null : null
    const missing = references ? needed.find(k => !references[k]?.exists && !(k === boundary && master)) : undefined
    const unreadable = references ? needed.find(k => references[k]?.exists && !references[k]?.readable) : undefined
    const sample = values.slice(0, MATCH_SAMPLE)
    const match = useQuery({
        queryKey: ["imports", "match", code, sample],
        queryFn: () => PostFirst<ReferenceMatch>("imports/match", { kind: code, values: sample }).then(r => r ?? null),
        enabled: !!references && !missing && !unreadable && sample.length > 0,
        staleTime: 60_000,
    })
    const tableOf = (k: string) => references?.[k] ? `${references[k].schema}.${references[k].table}` : ""
    if (missing) {
        return <Alert severity="warning" sx={{ py: 0 }}>{L.code_join.missing.replace("{table}", tableOf(missing)).replace("{title}", scenarioTitleOf(L, missing))}</Alert>
    }
    if (unreadable) {
        return <Alert severity="warning" sx={{ py: 0 }}>{L.code_join.unreadable.replace("{table}", tableOf(unreadable))}</Alert>
    }
    const m = match.data
    const keyText = (k: ReferenceMatchKey) => L.code_join.unmatched_item.replace("{key}", k.key).replace("{state}",
        k.status === "unknown" ? L.code_join.state_unknown
            : k.status === "abolished" ? L.code_join.state_abolished.replace("{name}", PackText(L, k.name)).replace("{date}", k.valid_to ?? "")
                : k.status === "no_shape" ? L.code_join.state_no_shape.replace("{name}", PackText(L, k.name))
                    : k.status === "reference_missing" ? L.code_join.state_reference_missing.replace("{name}", PackText(L, k.name))
                        : "")
        // A key that seems to have no such region in the reference data
    const referenceMissing = m?.unmatched_keys.filter(k => k.status === "reference_missing") ?? []
    return (
        <>
            {master && <Alert severity="info" sx={{ py: 0 }}>{L.code_join.master.replace("{table}", tableOf(boundary)).replace("{master}", PackText(L, MasterOf(master)?.label) || master).replace("{title}", scenarioTitleOf(L, boundary))}</Alert>}
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {!master && L.fields.code_join_hint.replace("{table}", tableOf(boundary))}
                {via && ` ${L.fields.code_join_postal_hint.replace("{postal}", tableOf(via))}`}
                {` ${L.code_join.no_map}`}
            </Typography>
            {match.isFetching && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.code_join.checking}</Typography>}
            {m && !match.isFetching && (
                <Alert severity={m.matched === m.values ? "success" : m.matched === 0 ? "warning" : "info"} sx={{ py: 0 }}>
                    <Typography variant="caption" component="div">{L.code_join.match.replace("{n}", m.values.toLocaleString()).replace("{m}", m.matched.toLocaleString())}</Typography>
                    {m.unmatched_keys.length > 0 && (
                        <Typography variant="caption" component="div">{L.code_join.unmatched.replace("{keys}", m.unmatched_keys.slice(0, 8).map(keyText).join(L.list_separator))}</Typography>
                    )}
                    {referenceMissing.length > 0 && (
                        <Typography variant="caption" component="div" sx={{ whiteSpace: "pre-line" }}>
                            {L.code_join.reference_missing.replace("{keys}", referenceMissing.slice(0, 8).map(k => k.key).join(L.list_separator))
                                .replace("{table}", tableOf(boundary)).replace("{title}", scenarioTitleOf(L, boundary))}
                        </Typography>
                    )}
                    {!!m.abolished_keys?.length && (
                        <Typography variant="caption" component="div">
                            {L.code_join.abolished.replace("{keys}", m.abolished_keys.slice(0, 8).map(keyText).join(L.list_separator))
                                .replace("{how}", m.master ? L.code_join.abolished_master : L.code_join.abolished_reference)}
                        </Typography>
                    )}
                    {m.invalid > 0 && <Typography variant="caption" component="div">{FormatText(L.code_join.invalid, { n: m.invalid })}</Typography>}
                </Alert>
            )}
        </>
    )
}

/** One item of the response of POST /imports/geocode (GeocodeSample in manager/ingest/geocode.ts) */
interface GeocodeSample {
    level: GeocodeResultLevel | null
    address: string | null
    point: [number, number] | null
        /** Fields that became empty in the decomposition (those in missingHints of the geocoder) */
    missing?: string[]
}

/** Number of sample addresses checked at once */
const GEOCODE_SAMPLE = 200
/** Number of examples to show */
const GEOCODE_EXAMPLES = 3

/**
  * State of the geocode reference data (of the region pack's geocoder; ABR in Japan) and the result of matching the sample addresses.
  * If the dictionary (required) is missing or cannot be read, says so (the import fails with reference_not_found / permission_denied); if other reference data
  * (block, residential) is missing, says that precision will be coarse
 */
const GeocodeStatus = ({ geocoder: geocoderId, addresses, references }: {
    geocoder: string | undefined
    addresses: string[]
    references: ImportTargets["references"] | null | undefined
}) => {
    const L = useImportLocale()
    const { PostRows } = UseApiManager()
    const geocoder = GeocoderFor(geocoderId)
        // If the first is a region master (the US), it can be looked up without importing (the master exists once the pack is enabled)
    const head = geocoder?.references[0]
    const master = head && "master" in head ? MasterOf(head.master) : null
    const kinds = (geocoder?.references ?? []).flatMap(r => "kind" in r ? [r] : [])
    const dictionaryKind = kinds[0] ? referenceIdOf(kinds[0].kind) : ""
    const dictionary = references?.[dictionaryKind]
        // The standard level is down to the municipality (representative points of the master). Guidance about finer reference data (town, lot number) is shown only when the extension pack is enabled
    const extension = ExtensionPackInstalled()
    const sample = addresses.slice(0, GEOCODE_SAMPLE)
    const ready = !!master || (!!dictionary?.exists && !!dictionary.readable)
    const result = useQuery({
        queryKey: ["imports", "geocode", geocoder?.id, sample],
                // rows of the response are in the order of the values
        queryFn: () => PostRows<GeocodeSample>("imports/geocode", { geocoder: geocoder?.id, values: sample }).then(r => r ?? null),
        enabled: !!geocoder && ready && sample.length > 0,
        staleTime: 60_000,
    })
    if (!geocoder) { return null }
    const tableOf = (k: string) => references?.[k] ? `${references[k].schema}.${references[k].table}` : ""
    if (references && !master && !dictionary?.exists) {
        return <Alert severity="warning" sx={{ py: 0 }}>{L.geocode.missing.replace("{table}", tableOf(dictionaryKind)).replace("{title}", scenarioTitleOf(L, dictionaryKind))}</Alert>
    }
    if (references && !master && !dictionary?.readable) {
        return <Alert severity="warning" sx={{ py: 0 }}>{L.geocode.unreadable.replace("{table}", tableOf(dictionaryKind))}</Alert>
    }
        // Recommended reference data (block, residential, address ranges) that is not imported or cannot be read (data chosen and imported, such as lot numbers, is explained in the geocoder's description)
    const usable = (kind: string) => !!references?.[referenceIdOf(kind)]?.exists && !!references[referenceIdOf(kind)]?.readable
    const recommended = kinds.filter(r => r.recommended)
        // Guidance about finer reference data ("Import open data") only when the extension pack is enabled (the standard level is down to the municipality)
    const lacking = references && extension ? recommended.filter(r => !usable(r.kind)).map(r => referenceIdOf(r.kind)) : []
    const samples = (result.data ?? []).filter(r => r.level !== null)
    const counts = new Map<GeocodeResultLevel, number>()
    for (const r of samples) { counts.set(r.level!, (counts.get(r.level!) ?? 0) + 1) }
    const located = samples.filter(r => r.point).length
        // Samples that did not reach the stage that uses a recommended reference data imported per range (they may be addresses in a range that is not imported)
        // This is also guidance about finer reference data (US address ranges), so only with the extension pack
    const scoped = references && extension ? recommended.filter(r => usable(r.kind) && (scopesOf(r.kind)?.length ?? 0) > 0) : []
    const below = GeocodeLevelsBelow(geocoder, scoped.map(r => r.kind))
        // Those that did not reach it because a field was missing (an address without a ZIP) are counted in the notice below
    const outside = samples.filter(r => r.point && below.has(r.level!) && !r.missing?.length).length
    const scopeLabel = scoped.length > 0 ? Localized(fileScopeOf(scoped[0].kind)?.label, L.pack_text_locale) : ""
        // Number of samples whose fields became empty in the decomposition (e.g. US addresses without a ZIP)
    const hints = (geocoder.missingHints ?? []).map(h => ({ hint: h, n: samples.filter(r => r.missing?.includes(h.field)).length })).filter(x => x.n > 0)
    const examples = sample.map((a, i) => ({ a, r: result.data?.[i] })).filter(x => x.r?.level).slice(0, GEOCODE_EXAMPLES)
    const levelLabel = (level: string) => GeocodeLevelLabel(level, L.pack_text_locale, L.geocode.unknown)
    return (
        <>
            <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>
                {extension || !master
                    ? <>{L.fields.geocode_hint.replace("{geocoder}", Localized(geocoder.label, L.pack_text_locale)).replace("{table}", dictionary?.exists || !master ? tableOf(dictionaryKind) : Localized(master.label, L.pack_text_locale))} {Localized(geocoder.hint, L.pack_text_locale)}</>
                    : L.fields.geocode_hint_standard.replace("{master}", Localized(master.label, L.pack_text_locale)).replace("{level}", GeocodeCoarseLevelLabels(geocoder, L.pack_text_locale).at(-1) ?? "")}
            </Typography>
            {lacking.length > 0 && (
                <Alert severity="info" sx={{ py: 0, whiteSpace: "pre-line" }}>
                    {L.geocode.partial.replace("{tables}", lacking.map(tableOf).join(L.list_separator)).replace("{titles}", lacking.map(k => scenarioTitleOf(L, k)).join(L.list_separator))}
                </Alert>
            )}
            {result.isFetching && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.geocode.checking}</Typography>}
            {/* When all samples match, only the fact that it is set automatically is shown in green (counts and breakdown only when some do not match) */}
            {result.data && !result.isFetching && samples.length > 0 && located === samples.length && (
                <Alert severity="success" sx={{ py: 0 }}>
                    <Typography variant="caption" component="div">{L.geocode.located_all}</Typography>
                </Alert>
            )}
            {result.data && !result.isFetching && samples.length > 0 && located < samples.length && (
                <Alert severity="warning" sx={{ py: 0 }}>
                    <Typography variant="caption" component="div">{L.geocode.result.replace("{n}", samples.length.toLocaleString()).replace("{m}", located.toLocaleString())}</Typography>
                    <Typography variant="caption" component="div">
                        {GeocodeResultLevels(geocoder).filter(l => counts.has(l)).map(l => `${levelLabel(l)} ${counts.get(l)}`).join(L.list_separator)}
                    </Typography>
                    {outside > 0 && (
                        <Typography variant="caption" component="div">
                            {L.geocode.outside.replace("{n}", outside.toLocaleString()).replace("{title}", scoped.map(r => Localized(ReferenceOf(r.kind)?.label, L.pack_text_locale) || r.kind).join(L.list_separator)).replaceAll("{scope}", scopeLabel)}
                        </Typography>
                    )}
                    {hints.map(({ hint, n }) => (
                        <Typography key={hint.field} variant="caption" component="div">
                            {FormatText(L.geocode.missing_field, { n, hint: Localized(hint.hint, L.pack_text_locale) })}
                        </Typography>
                    ))}
                    {examples.map(({ a, r }, i) => (
                        <Typography key={i} variant="caption" component="div" sx={{ color: "text.secondary" }} noWrap title={`${a} → ${r!.address ?? ""}`}>
                            {L.geocode.example_line.replace("{label}", L.geocode.examples).replace("{from}", a).replace("{to}", r!.address ?? "—").replace("{level}", levelLabel(r!.level!))}
                        </Typography>
                    ))}
                </Alert>
            )}
        </>
    )
}

/** List of SRID candidates. Choosing one decides the SRID (and the column order for xy). hint: the text above the list (by default the explanation of the "gray point"; not shown if empty) */
/** Reasons that count against a candidate (the chip gets the warning color) */
const WARNING_REASONS: string[] = ["degree_values", "name_order", "municipality_miss", "subdivision_miss", "far_others"]

export const CandidateList = ({ geometry, setGeometry, candidates, hint }: {
    geometry: Geometry
    setGeometry: (patch: Partial<Geometry>) => void
    candidates: CandidatesState
    hint?: string
}) => {
    const L = useImportLocale()
    const LC = L.candidates
    const [chosenDatum, setChosenDatum] = useState<string | null>(null)
    const srid = ParseSrid(geometry.srid)
    const xy = geometry.mode === "xy"
        // Candidates cannot swap the column order except for xy, so no swap candidate is shown
    const ranked = (candidates.result?.ranking.ranked ?? []).filter(c => xy || !EffectiveSwap(c, candidates.flipped))
    const bases = ranked.filter(c => !c.variantOf).slice(0, CANDIDATE_ROWS)
    const variantsOf = (c: ScoredSridCandidate) => [c, ...ranked.filter(v => v.variantOf === SridCandidateKey(c))]
        // What is not needed to tell candidates apart is shown once above the list (a long list is hard to scan):
        //   reasons that apply to every candidate and an identical "share inside the range" are not shown per row
    const reasonKeys = (c: ScoredSridCandidate) => c.reasons.filter(r => r.kind !== "in_region").map(r => r.kind)
    const commonReasons = bases.length > 1 ? reasonKeys(bases[0]).filter(k => bases.every(c => reasonKeys(c).includes(k))) : []
    const sameRegion = bases.length > 1 && bases.every(c => Math.round(c.inRegion * 100) === Math.round(bases[0].inRegion * 100))
        // Region and division names are those of the region that has the candidate SRID table (when there are several regions; the reasons grouped above the list use the first candidate)
    const reasonLabel = (kind: string, srid: number) => LC.reasons[kind as keyof typeof LC.reasons].replace("{region}", RegionName(L, srid)).replace("{subdivision}", SubdivisionName(L, srid))
    const regionText = (c: ScoredSridCandidate) => LC.in_region.replace("{region}", RegionName(L, c.srid)).replace("{p}", String(Math.round(c.inRegion * 100)))
        /** Row name: the distinguishing part ("Plane Rectangular zone 9") first, then the number small after it (the datum is chosen above the list) */
    const nameOf = (c: ScoredSridCandidate) => {
        const label = SridLabelOf(c.srid, L.pack_text_locale)
        const datum = DatumLabel(L, c.datum)
                // For EPSG names such as "NAD83 / Conus Albers", the separator "/" is removed too
        const rest = label && datum && label.startsWith(datum) ? label.slice(datum.length).trim().replace(/^\/\s*/, "") : ""
        return rest ? { main: rest, sub: String(c.srid) } : { main: SridLabel(L, c.srid), sub: "" }
    }

        // ---- Datum (the dropdown above the list; within a group, switched by the short name) ----
    const available = new Set(bases.flatMap(c => variantsOf(c).map(v => v.datum)))
    const families = SridDatumFamilies().filter(f => f.datums.some(d => available.has(d)))
    const current = srid ? ranked.find(v => v.srid === srid) : undefined
    const currentBase = current && (current.variantOf ? bases.find(b => SridCandidateKey(b) === current.variantOf) : current)
    const datum = chosenDatum && available.has(chosenDatum) ? chosenDatum : current?.datum ?? bases[0]?.datum ?? null
    const family = families.find(f => datum !== null && f.datums.includes(datum)) ?? null
    const familyDatums = family?.datums.filter(d => available.has(d)) ?? []
        /** Changes the datum. If a candidate is chosen, it is replaced with the candidate of that datum at the same position */
    const chooseDatum = (d: string) => {
        setChosenDatum(d)
        const v = currentBase && variantsOf(currentBase).find(x => x.datum === d)
        if (v && v.srid !== srid) { setGeometry({ srid: String(v.srid), sridConfirmed: true }) }
    }
    const rows = datum === null ? [] : bases.flatMap(c => (v => v ? [{ base: c, v }] : [])(variantsOf(c).find(v => v.datum === datum)))
    const datumHints = [family ? Localized(family.hint, L.pack_text_locale) : "", familyDatums.length > 1 && datum ? DatumHintOf(datum, L.pack_text_locale) ?? "" : ""].filter(Boolean)

    const isSelected = (c: ScoredSridCandidate) => !EffectiveSwap(c, candidates.flipped) && c.srid === srid
    const pick = (c: ScoredSridCandidate) => {
        const swap = xy && EffectiveSwap(c, candidates.flipped)
        setGeometry({ srid: String(c.srid), sridConfirmed: true, ...(swap ? { x: geometry.y, y: geometry.x } : {}) })
    }
    return (
        <Box>
            <Stack direction="row" sx={{ alignItems: "baseline", gap: 1 }}>
                <Typography variant="caption" sx={{ fontWeight: 700, flex: 1 }}>{LC.title}</Typography>
                {candidates.result && candidates.result.points > 0 && (
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{FormatText(LC.points, { n: candidates.result.points })}</Typography>
                )}
            </Stack>
            {candidates.computing && (
                <Box sx={{ py: 0.5 }}>
                    <LinearProgress />
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{LC.computing}</Typography>
                </Box>
            )}
            {candidates.error && <Typography variant="caption" sx={{ color: "error.main" }}>{candidates.error}</Typography>}
            {!candidates.computing && candidates.result && bases.length === 0 && (
                <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{LC.none.replace("{region}", RegionName(L))}</Typography>
            )}
            {bases.length > 0 && (hint ?? LC.hint) && <Typography variant="caption" component="div" sx={{ color: "text.secondary", mb: 0.5 }}>{hint ?? LC.hint}</Typography>}
            {family && (
                <Box sx={{ mb: 0.75 }}>
                    <Stack direction="row" sx={{ alignItems: "center", gap: 1, flexWrap: "wrap", my: 0.5 }}>
                        <TextField
                            select
                            size="small"
                            label={LC.datums}
                            value={family.id}
                            onChange={e => { const f = families.find(x => x.id === e.target.value); const d = f?.datums.find(x => available.has(x)); if (d) { chooseDatum(d) } }}
                            sx={{ minWidth: "11rem", flex: 1 }}
                        >
                            {families.map(f => <MenuItem key={f.id} value={f.id} dense>{Localized(f.label, L.pack_text_locale)}</MenuItem>)}
                        </TextField>
                        {familyDatums.length > 1 && (
                            <ToggleButtonGroup size="small" exclusive value={datum} onChange={(_e, d: string | null) => { if (d) { chooseDatum(d) } }} aria-label={LC.datums}>
                                {familyDatums.map(d => {
                                    const v = currentBase && variantsOf(currentBase).find(x => x.datum === d)
                                    return <ToggleButton key={d} value={d} sx={{ py: 0.25, textTransform: "none" }}>{DatumShortLabelOf(d, L.pack_text_locale)}{v ? ` (${v.srid})` : ""}</ToggleButton>
                                })}
                            </ToggleButtonGroup>
                        )}
                    </Stack>
                    {datumHints.map((h, i) => <Typography key={i} variant="caption" component="div" sx={{ color: "text.secondary" }}>{h}</Typography>)}
                </Box>
            )}
            {(commonReasons.length > 0 || sameRegion) && (
                <Box style={styles.reasons} sx={{ alignItems: "center", mb: 0.5 }}>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>{LC.all_candidates}</Typography>
                    {sameRegion && <Chip size="small" variant="outlined" label={regionText(bases[0])} sx={{ height: 18, fontSize: "0.6875rem" }} />}
                    {commonReasons.map(k => (
                        <Chip key={k} size="small" variant="outlined" color={WARNING_REASONS.includes(k) ? "warning" : "default"} label={reasonLabel(k, bases[0].srid)} sx={{ height: 18, fontSize: "0.6875rem" }} />
                    ))}
                </Box>
            )}
            {rows.map(({ base: c, v }) => {
                const selected = isSelected(v)
                const swap = EffectiveSwap(c, candidates.flipped)
                const reasons = c.reasons.filter(r => r.kind !== "in_region" && !commonReasons.includes(r.kind))
                const name = nameOf(v)
                return (
                    <Box key={SridCandidateKey(c)} sx={{ bgcolor: selected ? "action.selected" : undefined, borderRadius: 1, mb: 0.25 }}>
                        <Box
                            component="button"
                            type="button"
                            style={styles.candidate}
                            onClick={() => pick(v)}
                            aria-pressed={selected}
                            sx={{ "&:hover": { bgcolor: "action.hover" } }}
                        >
                            {selected ? <Icon.Success fontSize="small" color="primary" /> : <Icon.Pending fontSize="small" sx={{ color: "text.disabled" }} />}
                            <Box sx={{ minWidth: 0 }}>
                                <Typography variant="body2" noWrap title={SridLabel(L, v.srid)} sx={{ fontWeight: selected ? 700 : 500 }}>
                                    {name.main}
                                    {name.sub && <Typography component="span" variant="caption" sx={{ color: "text.secondary", ml: 0.75 }}>{name.sub}</Typography>}
                                    {swap && <Typography component="span" variant="caption" sx={{ color: "warning.main", ml: 0.5 }}>· {LC.swapped}</Typography>}
                                    {/* Mark of how well it fits (a triangle = seems unsuitable, x = can be said not to fit). The reason is in the chip below */}
                                    {v.fit !== "ok" && (
                                        <Tooltip title={LC.fit[v.fit]}>
                                            {v.fit === "bad"
                                                ? <Icon.NotAllowed aria-label={LC.fit.bad} sx={{ fontSize: "1rem", color: "error.main", ml: 0.5, verticalAlign: "text-bottom" }} />
                                                : <Icon.Warning aria-label={LC.fit.doubt} sx={{ fontSize: "1rem", color: "warning.main", ml: 0.5, verticalAlign: "text-bottom" }} />}
                                        </Tooltip>
                                    )}
                                </Typography>
                                {reasons.length > 0 && (
                                    <Box style={styles.reasons}>
                                        {reasons.map((r, i) => (
                                            <Chip
                                                key={i}
                                                size="small"
                                                variant="outlined"
                                                color={WARNING_REASONS.includes(r.kind) ? "warning" : "default"}
                                                label={reasonLabel(r.kind, c.srid)}
                                                sx={{ height: 18, fontSize: "0.6875rem" }}
                                            />
                                        ))}
                                    </Box>
                                )}
                            </Box>
                            {sameRegion ? <span /> : (
                                <Typography variant="caption" sx={{ color: "text.secondary", whiteSpace: "nowrap" }}>{regionText(c)}</Typography>
                            )}
                        </Box>
                    </Box>
                )
            })}
        </Box>
    )
}

/** Convert to EPSG:4326 when importing */
export const To4326Switch = ({ geometry, setGeometry, hint }: { geometry: Geometry, setGeometry: (patch: Partial<Geometry>) => void, hint?: string }) => {
    const L = useImportLocale()
    return (
        <Box>
            <FormControlLabel
                control={<Switch size="small" checked={!!geometry.to4326} onChange={e => setGeometry({ to4326: e.target.checked })} />}
                label={<Typography variant="body2">{L.fields.to4326}</Typography>}
            />
            <Typography variant="caption" component="div" sx={{ color: "text.secondary", whiteSpace: "pre-line" }}>{hint ?? L.fields.to4326_hint}</Typography>
        </Box>
    )
}

/**
  * Geometry settings.
  * - modes: methods that can be chosen (depends on the format). sources: source columns (those that are not geometry)
  * - nativeColumns: geometry columns whose SRID is decided on the screen that adds a geometry later (with native, column is that column; not passed on the import screen)
  * - fileSrid: SRID of the file's geometry (used when native and empty)
  * - guess: guess of the columns (null = no guess; undefined = not calculated yet)
  * - candidates: SRID candidates (null = not shown, e.g. the SRID is known from the file)
  * - confirmNeeded: the candidates are confusable and must be confirmed on a map
  * - references: reference data (code_join; GET /imports/targets). valuesOf: sample values of a source column (to see how many rows code_join can join)
  * - bare: no section box (the "Position" row of the import screen's right pane). to4326: shows the conversion to 4326 (the right pane shows it elsewhere)
 */
export const GeometrySettings = ({
    geometry, setGeometry, modes, sources, nativeColumns, fileSrid, issue, guess, candidates, confirmNeeded, showColumnName = true, references, valuesOf, bare, to4326 = true,
}: {
    geometry: Geometry
    setGeometry: (patch: Partial<Geometry>) => void
    modes: GeometryMode[]
    sources: string[]
    nativeColumns?: string[]
    fileSrid: number | null
    issue: (path: string) => string | undefined
    guess: GeometryGuess | null | undefined
    candidates: CandidatesState | null
    confirmNeeded: boolean
    showColumnName?: boolean
    references?: ImportTargets["references"] | null
    valuesOf?: (source: string) => string[]
    bare?: boolean
    to4326?: boolean
}) => {
    const L = useImportLocale()
    const g = geometry
    const sridError = issue("geometry.srid")
    const needsSrid = g.mode === "xy" || STRING_GEOMETRY_MODES.includes(g.mode) || (g.mode === "native" && !!nativeColumns)
    const applied = guess ? IsGuessApplied(guess, g) : false
    return (
        <Section title={L.sections.geometry} bare={bare}>
            {guess && (
                <Alert
                    severity={applied ? "success" : "info"}
                    sx={{ py: 0 }}
                    action={!applied && <Button size="small" onClick={() => setGeometry(ApplyGuess(guess, g))}>{L.guess.apply}</Button>}
                >
                    <Typography variant="caption"><GuessText guess={guess} /></Typography>
                </Alert>
            )}
            {guess === null && g.mode === "none" && modes.length > 1 && !modes.includes("native") && (
                <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.guess.none}</Typography>
            )}
            {/* When the file has a geometry and it was chosen automatically, say so (removed once the user chooses again) */}
            <TextField
                select
                size="small"
                label={g.auto && g.mode === "native" ? `${L.fields.geometry_mode}${L.fields.auto_selected}` : L.fields.geometry_mode}
                value={g.mode}
                onChange={e => setGeometry({ mode: e.target.value as GeometryMode, sridConfirmed: false, auto: false })}
            >
                {modes.map(m => <MenuItem key={m} value={m} dense>{L.geometry_modes[m].replace("{grid}", Grids().map(x => GridLabel(L, x.id)).join(L.list_separator))}</MenuItem>)}
            </TextField>
            {g.mode === "none" && <Typography variant="caption" sx={{ color: "text.secondary" }}>{L.geometry_none_hint}</Typography>}
            {g.mode === "native" && nativeColumns && (
                <TextField select size="small" label={L.add_geometry.target_column} value={g.column} onChange={e => setGeometry({ column: e.target.value })}>
                    {nativeColumns.map(n => <MenuItem key={n} value={n} dense>{n}</MenuItem>)}
                </TextField>
            )}
            {g.mode === "xy" && (
                <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                    <TextField select size="small" fullWidth label={L.fields.x} value={g.x ?? ""} onChange={e => setGeometry({ x: e.target.value, sridConfirmed: false })} error={!!issue("geometry.x")}>
                        {sources.map(n => <MenuItem key={n} value={n} dense>{n}</MenuItem>)}
                    </TextField>
                    <Tooltip title={L.fields.swap}>
                        <span>
                            <IconButton size="small" aria-label={L.fields.swap} disabled={!g.x || !g.y} onClick={() => setGeometry({ x: g.y, y: g.x })}>
                                <Icon.Swap fontSize="small" />
                            </IconButton>
                        </span>
                    </Tooltip>
                    <TextField select size="small" fullWidth label={L.fields.y} value={g.y ?? ""} onChange={e => setGeometry({ y: e.target.value, sridConfirmed: false })} error={!!issue("geometry.y")}>
                        {sources.map(n => <MenuItem key={n} value={n} dense>{n}</MenuItem>)}
                    </TextField>
                </Stack>
            )}
            {g.mode === "code_join" && (
                <TextField select size="small" label={L.fields.code_join_code} value={g.code} onChange={e => setGeometry({ code: e.target.value as CodeJoinKind })}>
                    {CodeJoinKinds().map(k => <MenuItem key={k} value={k} dense>{CodeJoinLabel(L, k)}</MenuItem>)}
                </TextField>
            )}
            {g.mode === "grid" && Grids().length > 1 && (
                <TextField select size="small" label={L.fields.grid_kind} value={g.grid || DefaultGrid()} onChange={e => setGeometry({ grid: e.target.value })}>
                    {Grids().map(x => <MenuItem key={x.id} value={x.id} dense>{GridLabel(L, x.id)}</MenuItem>)}
                </TextField>
            )}
            {g.mode === "geocode" && Geocoders().length > 1 && (
                <TextField select size="small" label={L.fields.geocoder} value={g.geocoder || Geocoders()[0].id} onChange={e => setGeometry({ geocoder: e.target.value })}>
                    {Geocoders().map(x => <MenuItem key={x.id} value={x.id} dense>{GeocoderLabel(x, L.pack_text_locale)}</MenuItem>)}
                </TextField>
            )}
            {g.mode === "geocode" && (
                <Autocomplete
                    multiple
                    size="small"
                    options={sources}
                    value={g.sources ?? []}
                    onChange={(_e, v) => setGeometry({ sources: v })}
                    disableCloseOnSelect
                    renderInput={params => <TextField {...params} label={L.fields.geocode_sources} error={!!issue("geometry.sources")} />}
                />
            )}
            {g.mode === "geocode" && (
                <GeocodeStatus
                    geocoder={g.geocoder}
                    references={references}
                    addresses={valuesOf && (g.sources ?? []).length > 0 ? JoinRowValues((g.sources ?? []).map(valuesOf)) : []}
                />
            )}
            {SOURCE_GEOMETRY_MODES.includes(g.mode) && (
                <TextField
                    select
                    size="small"
                    label={g.mode === "grid" ? L.fields.grid_source.replace("{grid}", GridLabel(L, g.grid || DefaultGrid())) : g.mode === "code_join" ? L.fields.code_join_source : L.fields.source.replace("{type}", g.mode.toUpperCase())}
                    value={g.source ?? ""}
                    onChange={e => setGeometry({ source: e.target.value, sridConfirmed: false })}
                    error={!!issue("geometry.source")}
                >
                    {sources.map(n => <MenuItem key={n} value={n} dense>{n}</MenuItem>)}
                </TextField>
            )}
            {g.mode === "grid" && <Typography variant="caption" sx={{ color: "text.secondary" }}>{PackText(L, GridOf(g.grid || DefaultGrid())?.hint)}</Typography>}
            {g.mode === "code_join" && <CodeJoinStatus code={g.code} values={g.source && valuesOf ? valuesOf(g.source) : []} references={references} />}
            {g.mode !== "none" && (
                <>
                    {!FIXED_SRID_MODES.includes(g.mode) && <SridField
                        value={g.srid}
                        onChange={srid => setGeometry({ srid, sridConfirmed: !!srid })}
                        placeholder={g.mode === "native" && fileSrid ? SridLabel(L, fileSrid) : undefined}
                        error={!!sridError || (needsSrid && !g.srid) || confirmNeeded}
                        helperText={confirmNeeded ? L.candidates.confirm_needed
                            : g.mode === "native" && !nativeColumns
                                ? (fileSrid ? L.fields.srid_native.replace("{srid}", SridLabel(L, fileSrid)) : L.fields.srid_native_unknown)
                                : !g.srid ? L.fields.srid_required : sridError}
                    />}
                    {candidates && <CandidateList geometry={g} setGeometry={setGeometry} candidates={candidates} />}
                    {to4326 && CanTo4326(g, fileSrid, nativeColumns) && <To4326Switch geometry={g} setGeometry={setGeometry} />}
                    {showColumnName && !(g.mode === "native" && nativeColumns) && (
                        <TextField
                            size="small"
                            label={L.fields.geometry_column}
                            value={g.column}
                            onChange={e => setGeometry({ column: e.target.value })}
                            error={!!issue("geometry.column")}
                            helperText={issue("geometry.column")}
                        />
                    )}
                </>
            )}
        </Section>
    )
}
