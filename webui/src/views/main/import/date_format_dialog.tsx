import { FormatText, useImportLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    Chip,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    FormControlLabel,
    IconButton,
    MenuItem,
    Radio,
    RadioGroup,
    Stack,
    TextField,
    Tooltip,
    Typography,
} from "@mui/material"
import {
    CompileDateFormat, DATE_FORMAT_MAX_PATTERNS, DateFormatBaseOf, DateFormatCandidates, DateFormatTypeOf, type DateFormatInfo, type DateFormatIssue, DateFormatIssues,
    DateFormatPackContext, type DateFormatSpec, type DateFormatUnmatched, ParseDateFormat, PrepareDateFormatValue,
} from "kazamap-shared/ingest/date_format"
import { DATE_FORMAT_TYPES, IsValueNormalizer, type ImportColumnType } from "kazamap-shared/types/import"
import { useMemo, useState } from "react"
import { ColumnTimeZone, type ColumnSetting } from "./plan"

// Dialog to specify a date / time format (opened from "Specify a format..." in the column normalization menu).
// Applies candidate formats to sample values (grid rows, up to 100), lists them, and shows the result of reading each value with the format the user wrote.
// Values that do not match only produce a warning (the UI warns, it does not block).

/** Number of candidates to list (most matches first) */
const CANDIDATES_SHOWN = 8
/** Number of candidates to search for pairs of two (the top of the most-matches order; pairs are n(n-1)/2) */
const PAIR_POOL = 16
/** Number of examples of mismatching values */
const UNMATCHED_EXAMPLES = 5

type UnmatchedKind = "error" | "null" | "today" | "now" | "value"

const styles = {
    rows: {
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr) auto minmax(0, 1fr) auto",
        alignItems: "baseline",
        columnGap: "0.5rem",
        rowGap: "0.125rem",
        maxHeight: "16rem",
        overflowY: "auto",
        fontSize: "0.8125rem",
    },
    cell: {
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        minWidth: 0,
    },
} satisfies StyleSet

/** Result of parsing a format (info is absent if there is an error) */
const infoOf = (pattern: string): DateFormatInfo | null => (p => p.ok ? p.info : null)(ParseDateFormat(pattern))

/** Whether the date format has a lowercase m (minute) where the uppercase M (month) was meant */
const looksLikeMinuteForMonth = (pattern: string): boolean => {
    const p = ParseDateFormat(pattern)
    return p.ok && !p.info.hasHour && p.tokens.some(t => t.kind === "field" && t.symbol === "m")
}

export const DateFormatDialog = ({ column, type, values, sourceDateTyped, onApply, onClose }: {
    column: ColumnSetting
        /** Column type (the guessed type if none was decided) */
    type: ImportColumnType | null
        /** Sample values (original values of the grid rows) */
    values: (string | null)[]
        /** The original values are already a date / time type (no format is applied; IsDateTimeDuckType) */
    sourceDateTyped?: boolean
        /** Applies to the column (date_format: undefined when removing the format) */
    onApply: (patch: Partial<ColumnSetting>) => void
    onClose: () => void
}) => {
    const L = useImportLocale()
    const D = L.date_format
    const initial = column.date_format
    const [patterns, setPatterns] = useState<string[]>(initial?.patterns.length ? initial.patterns : [""])
    const [yearKind, setYearKind] = useState<"fixed" | "import">(initial?.year === "import" ? "import" : "fixed")
    const ctx = useMemo(() => ({ ...DateFormatPackContext(), base: DateFormatBaseOf(ColumnTimeZone({ type, timezone: column.timezone }) ?? null) }), [type, column.timezone])
    const baseYear = Number(ctx.base.today.slice(0, 4))
    const [year, setYear] = useState(typeof initial?.year === "number" ? String(initial.year) : String(baseYear))
    const initialUnmatched = initial?.unmatched ?? "error"
    const [unmatchedKind, setUnmatchedKind] = useState<UnmatchedKind>(typeof initialUnmatched === "object" ? "value" : initialUnmatched)
    const [fixedValue, setFixedValue] = useState(typeof initialUnmatched === "object" ? initialUnmatched.value : "")
    const eras = !!ctx.eras?.length

        // Samples are only non-empty values (empty stays NULL and does not depend on the format)
    const samples = useMemo(() => values.filter((v): v is string => v !== null && PrepareDateFormatValue(v) !== ""), [values])

        // ---- Candidates: applied to the samples, most matches first, shorter first on a tie, none shown with 0 matches
    const candidates = useMemo(() => {
        if (!samples.length) { return { singles: [], pair: null } }
        const scored = DateFormatCandidates().flatMap(pattern => {
            const info = infoOf(pattern)
            if (!info || (info.hasEra && !eras)) { return [] }
            try {
                const f = CompileDateFormat({ patterns: [pattern], year: "import", unmatched: "null" }, null, ctx)
                                // Values whose ignored trailing text starts with a digit (e.g. a year-only format on a Heisei 31 / May 1 value, or a date-only format on "2023/4/1 10:30")
                                // are only read by a coarse format, so they are not counted as matches for the candidate (the way of reading is not changed; finer formats and pairs are listed first)
                const hits = samples.map(v => {
                    const m = f.match(v)
                    return m.pattern !== null && !/^[0-9]/.test(PrepareDateFormatValue(v).slice(m.length).trimStart())
                })
                const count = hits.filter(Boolean).length
                return count ? [{ pattern, hits, count }] : []
            } catch {
                return []
            }
        }).sort((a, b) => b.count - a.count || a.pattern.length - b.pattern.length)
                // If no single format matches everything, look for a pair of two that matches everything (or the most), such as date-only + with-time
        const best = scored[0]?.count ?? 0
        let pair: { patterns: [string, string], count: number } | null = null
        if (best < samples.length) {
            const pool = scored.slice(0, PAIR_POOL)
            pool.forEach((a, i) => pool.slice(i + 1).forEach(b => {
                const count = a.hits.filter((h, k) => h || b.hits[k]).length
                if (count > best && (!pair || count > pair.count)) { pair = { patterns: [a.pattern, b.pattern], count } }
            }))
        }
        return { singles: scored.slice(0, CANDIDATES_SHOWN), pair: pair as { patterns: [string, string], count: number } | null }
    }, [samples, eras, ctx])

        // ---- The format the user wrote
    const written = patterns.map(p => p.trim()).filter(Boolean)
    const infos = written.map(infoOf)
    const okInfos = infos.filter((i): i is DateFormatInfo => i !== null)
    const needsYear = okInfos.some(i => i.hasDate && !i.hasYear)
    const targetType: ImportColumnType = type && DATE_FORMAT_TYPES.includes(type) ? type : okInfos.length ? DateFormatTypeOf(okInfos) : "date"
    const unmatched: DateFormatUnmatched = unmatchedKind === "value" ? { value: fixedValue.trim() } : unmatchedKind
    const yearNumber = Number(year)
    const yearValid = Number.isInteger(yearNumber) && yearNumber >= 1 && yearNumber <= 9999
    const spec: DateFormatSpec = {
        patterns: written,
        ...(needsYear ? { year: yearKind === "import" ? "import" as const : yearNumber } : {}),
        ...(unmatched !== "error" ? { unmatched } : {}),
    }
    const issues = written.length ? DateFormatIssues(spec, { eras, type: targetType }) : []
    const issueOf = (k: number) => issues.find(i => i.pattern === k)
    const issueText = (i: DateFormatIssue) => D.issues[i.code].replace("{symbol}", i.symbol ?? "")
        // At most 8 formats and 100 samples, so rebuild on every input
    const compiled = (() => {
        if (!written.length || issues.length || (needsYear && yearKind === "fixed" && !yearValid)) { return null }
        try {
            return CompileDateFormat(spec, targetType, ctx)
        } catch {
            return null
        }
    })()
    const results = compiled ? samples.map(v => ({ raw: v, prepared: PrepareDateFormatValue(v), ...compiled.match(v) })) : []
    const matched = results.filter(r => r.pattern !== null).length
    const unmatchedExamples = [...new Set(results.filter(r => r.pattern === null).map(r => r.raw))].slice(0, UNMATCHED_EXAMPLES)
    const fixedInvalid = unmatchedKind === "value" && !fixedValue.trim()

    const setPattern = (k: number, v: string) => setPatterns(ps => ps.map((p, j) => j === k ? v : p))
        /** Adds a candidate (into an empty field if there is one; the same format is not added twice) */
    const addPatterns = (add: string[]) => setPatterns(ps => {
        const kept = ps.filter(p => p.trim())
        return [...kept, ...add.filter(p => !kept.includes(p))].slice(0, DATE_FORMAT_MAX_PATTERNS)
    })
    const apply = () => {
        const normalize = column.normalize.filter(n => !IsValueNormalizer(n))
        onApply({ date_format: spec, normalize, ...(type && DATE_FORMAT_TYPES.includes(type) && column.type ? {} : { type: targetType }) })
        onClose()
    }
    const remove = () => {
        onApply({ date_format: undefined })
        onClose()
    }

    return (
        <Dialog open onClose={onClose} maxWidth="md" fullWidth aria-labelledby="date-format-dialog-title">
            <DialogTitle id="date-format-dialog-title">{D.title.replace("{column}", column.source)}</DialogTitle>
            <DialogContent dividers>
                <Stack spacing={2}>
                    {sourceDateTyped && <Alert severity="info" sx={{ py: 0 }}>{D.source_typed}</Alert>}
                    {/* Candidates */}
                    <Box>
                        <Typography variant="subtitle2">{D.candidates}</Typography>
                        {candidates.singles.length || candidates.pair ? (
                            <Stack direction="row" sx={{ flexWrap: "wrap", gap: 0.5, mt: 0.5 }}>
                                {candidates.pair && <Chip
                                    size="small"
                                    color="primary"
                                    variant="outlined"
                                    label={D.candidate_pair.replace("{a}", candidates.pair.patterns[0]).replace("{b}", candidates.pair.patterns[1])
                                        .replace("{n}", String(candidates.pair.count)).replace("{total}", String(samples.length))}
                                    onClick={() => addPatterns(candidates.pair!.patterns)}
                                />}
                                {candidates.singles.map(c => (
                                    <Chip
                                        key={c.pattern}
                                        size="small"
                                        variant="outlined"
                                        label={D.candidate.replace("{pattern}", c.pattern).replace("{n}", String(c.count)).replace("{total}", String(samples.length))}
                                        onClick={() => addPatterns([c.pattern])}
                                    />
                                ))}
                            </Stack>
                        ) : (
                            <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>{samples.length ? D.no_candidates : D.no_samples}</Typography>
                        )}
                    </Box>

                    {/* Formats (the one that matches longest is used to read; the order matters only on a tie of length) */}
                    <Box>
                        <Typography variant="subtitle2">{D.patterns}</Typography>
                        <Typography variant="caption" component="div" sx={{ color: "text.secondary", mb: 0.5 }}>{D.patterns_hint}</Typography>
                        <Stack spacing={0.75}>
                            {patterns.map((p, k) => {
                                const trimmed = p.trim()
                                const index = written.indexOf(trimmed)
                                const issue = trimmed ? issueOf(index) : undefined
                                const info = trimmed ? infoOf(trimmed) : null
                                const warn = !trimmed || issue ? null
                                    : looksLikeMinuteForMonth(trimmed) ? D.warn_minute
                                        : info && targetType === "date" && info.hasTime ? D.warn_time_on_date
                                            : info && info.hasTimeZone && targetType !== "timestamptz" ? D.warn_timezone
                                                : null
                                return (
                                    <Stack key={k} direction="row" spacing={0.5} sx={{ alignItems: "flex-start" }}>
                                        <Chip size="small" label={`#${k + 1}`} sx={{ mt: 0.75 }} />
                                        <TextField
                                            size="small"
                                            fullWidth
                                            value={p}
                                            placeholder="yyyy/M/d"
                                            onChange={e => setPattern(k, e.target.value)}
                                            error={!!issue}
                                            helperText={issue ? issueText(issue) : warn}
                                            slotProps={{ htmlInput: { "aria-label": `${D.patterns} #${k + 1}`, spellCheck: false, style: { fontFamily: "monospace" } }, formHelperText: { sx: { whiteSpace: "pre-line", ...warn && !issue ? { color: "warning.main" } : {} } } }}
                                        />
                                        <Tooltip title={D.remove_pattern}>
                                            <span>
                                                <IconButton size="small" aria-label={`${D.remove_pattern} #${k + 1}`} disabled={patterns.length === 1} onClick={() => setPatterns(ps => ps.filter((_p, j) => j !== k))} sx={{ mt: 0.25 }}>
                                                    <Icon.Remove fontSize="small" />
                                                </IconButton>
                                            </span>
                                        </Tooltip>
                                    </Stack>
                                )
                            })}
                            <Box>
                                <Button size="small" startIcon={<Icon.Add />} disabled={patterns.length >= DATE_FORMAT_MAX_PATTERNS} onClick={() => setPatterns(ps => [...ps, ""])}>{D.add_pattern}</Button>
                            </Box>
                        </Stack>
                    </Box>

                    {/* Formats without a year */}
                    {needsYear && <Box>
                        <Typography variant="subtitle2">{D.year}</Typography>
                        <RadioGroup row value={yearKind} onChange={e => setYearKind(e.target.value as "fixed" | "import")}>
                            <FormControlLabel value="fixed" control={<Radio size="small" />} label={<Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                                <Typography variant="body2">{D.year_fixed}</Typography>
                                <TextField
                                    size="small"
                                    type="number"
                                    value={year}
                                    disabled={yearKind !== "fixed"}
                                    error={yearKind === "fixed" && !yearValid}
                                    onChange={e => setYear(e.target.value)}
                                    slotProps={{ htmlInput: { min: 1, max: 9999, "aria-label": D.year_fixed } }}
                                    sx={{ width: "6.5rem", "& .MuiInputBase-input": { py: 0.5 } }}
                                />
                            </Stack>} />
                            <FormControlLabel value="import" control={<Radio size="small" />} label={<Typography variant="body2">{D.year_import}</Typography>} />
                        </RadioGroup>
                        {yearKind === "import" && <Typography variant="caption" component="div" sx={{ color: "warning.main" }}>{D.year_wrap}</Typography>}
                    </Box>}

                    {/* Values that do not match */}
                    <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                        <TextField
                            select
                            size="small"
                            label={D.unmatched}
                            value={unmatchedKind}
                            onChange={e => setUnmatchedKind(e.target.value as UnmatchedKind)}
                            sx={{ minWidth: "16rem" }}
                        >
                            {(["error", "null", "today", "now", "value"] as const).filter(k => !(k === "today" && targetType === "time")).map(k => (
                                <MenuItem key={k} value={k} dense>{D.unmatched_kinds[k]}</MenuItem>
                            ))}
                        </TextField>
                        {unmatchedKind === "value" && <TextField
                            size="small"
                            label={D.unmatched_value}
                            value={fixedValue}
                            placeholder={targetType === "time" ? "00:00:00" : targetType === "date" ? "1900-01-01" : "1900-01-01 00:00:00"}
                            error={fixedInvalid}
                            onChange={e => setFixedValue(e.target.value)}
                        />}
                    </Stack>

                    {/* Result of reading (the ignored trailing text is only shown dimmed) */}
                    {compiled && samples.length > 0 && <Box>
                        <Typography variant="subtitle2">{FormatText(D.result, { n: matched, m: samples.length - matched, total: samples.length })}</Typography>
                        {unmatchedExamples.length > 0 && <Alert severity="warning" sx={{ my: 0.5, py: 0 }}>
                            {D.unmatched_examples.replace("{list}", unmatchedExamples.join(L.list_separator))}
                        </Alert>}
                        <Box style={styles.rows} sx={{ border: 1, borderColor: "divider", borderRadius: 1, p: 1 }}>
                            {results.flatMap((r, i) => [
                                <Box key={`v${i}`} style={styles.cell} title={r.raw}>
                                    {r.pattern !== null
                                        ? <>{r.prepared.slice(0, r.length)}<Box component="span" sx={{ color: "text.disabled" }}>{r.prepared.slice(r.length)}</Box></>
                                        : <Box component="span" sx={{ color: "warning.main" }}>{r.raw}</Box>}
                                </Box>,
                                <Box key={`a${i}`} sx={{ color: "text.secondary" }}>→</Box>,
                                <Box key={`r${i}`} style={styles.cell} sx={{ color: r.pattern === null ? "warning.main" : undefined }}>{r.value ?? "NULL"}</Box>,
                                <Box key={`p${i}`} sx={{ color: "text.secondary" }}>{r.pattern !== null ? `#${r.pattern + 1}` : D.no_match}</Box>,
                            ])}
                        </Box>
                    </Box>}
                </Stack>
            </DialogContent>
            <DialogActions>
                {initial && <Button color="error" onClick={remove} sx={{ mr: "auto" }}>{D.remove}</Button>}
                <Button onClick={onClose}>{D.cancel}</Button>
                <Button variant="contained" onClick={apply} disabled={!compiled || fixedInvalid}>{D.apply}</Button>
            </DialogActions>
        </Dialog>
    )
}
