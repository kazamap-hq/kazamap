import { useLocaleKey, useSetupLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Box, Button, CircularProgress, LinearProgress, Tooltip, Typography, type TypographyProps } from "@mui/material"
import { keyframes } from "@mui/material/styles"
import type { GeneratedBuildProgress, GeneratedBuildStage } from "kazamap-shared/types/generated_basemap"
import { useEffect, useState } from "react"
import { GENERATED_SILENT_SECONDS, GeneratedDurationText, GeneratedElapsedText, GeneratedEtaText, GeneratedRatio, GeneratedStageText } from "./generated_basemap_progress"

// Step, progress bar and sub line (time in this step, last response dot) of a blank basemap being built, and "Details" when
// fetched per range value (done / current / pending per prefecture or state). Used by the system settings box, the header jobs
// and the setup apply screen.

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        gap: "0.25rem",
    },
    subRow: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.5rem",
    },
    chunks: {
        display: "flex",
        flexWrap: "wrap",
        gap: "0.125rem 0.75rem",
        maxHeight: "12rem",
        overflowY: "auto",
    },
    chunk: {
        display: "flex",
        alignItems: "center",
        gap: "0.25rem",
    },
    sub: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
    },
    heart: {
        display: "flex",
        alignItems: "center",
        gap: "0.375rem",
    },
    dot: {
        width: "0.5rem",
        height: "0.5rem",
        borderRadius: "50%",
    },
} satisfies StyleSet

/** Dot that flashes once on every response (motion tells progress better than seconds; a green dot after the elapsed time) */
const blink = keyframes`
    0% { transform: scale(1.6); box-shadow: 0 0 6px 2px currentColor; }
    100% { transform: scale(1); box-shadow: 0 0 0 0 transparent; }
`

/** Last response dot. Flashes on each response (updatedAt changes); turns yellow with "No response" when they stop. Seconds in the tooltip */
const Heartbeat = ({ updatedAt, now }: { updatedAt: string, now: number }) => {
    const { settings: { generated_basemaps: L } } = useSetupLocale()
    const silent = (now - Date.parse(updatedAt)) / 1000
    const quiet = silent > GENERATED_SILENT_SECONDS
    return (
        <Tooltip title={L.last_response.replace("{time}", GeneratedDurationText(L, silent))}>
            <Box style={styles.heart}>
                <Box
                    // The response time is the key, so each change redraws it and it flashes once
                    key={updatedAt}
                    style={styles.dot}
                    sx={{ color: quiet ? "warning.main" : "success.main", bgcolor: "currentColor", animation: quiet ? undefined : `${blink} 0.8s ease-out 1` }}
                />
                {quiet && <Typography variant="caption" color="warning.main">{L.no_response.replace("{time}", GeneratedDurationText(L, silent))}</Typography>}
            </Box>
        </Tooltip>
    )
}

/** Clock for the elapsed time (every second) */
const useNow = (): number => {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
    }, [])
    return now
}

export const GeneratedBuildStatus = ({ stage, progress, updatedAt, stageText, format, variant = "caption", details = false }: {
    stage: GeneratedBuildStage | null
    progress: GeneratedBuildProgress | null
    updatedAt: string | null | undefined
    /** Builds the step text (jobs other than blank basemaps, i.e. search town blocks and block numbers, pass their own; else the blank basemap text) */
    stageText?: string
    /** Wraps the step text (e.g. "Building: {stage}" in the settings box) */
    format?: (stageText: string) => string
    variant?: TypographyProps["variant"]
    /** Whether to show per-range-value "Details" (wide layouts only) */
    details?: boolean
}) => {
    const { settings: { generated_basemaps: L } } = useSetupLocale()
    const locale = useLocaleKey()
    const now = useNow()
    const [open, setOpen] = useState(false)
    const ratio = GeneratedRatio(stage, progress)
    const text = stageText ?? GeneratedStageText(L, locale, stage, progress)
    const elapsed = GeneratedElapsedText(L, progress, now)
    const eta = GeneratedEtaText(L, progress)
    const chunks = details ? progress?.chunks : undefined
    return (
        <Box style={styles.root}>
            <Typography variant={variant} color={variant === "caption" ? "text.secondary" : undefined}>{format ? format(text) : text}</Typography>
            <LinearProgress variant={ratio === undefined ? "indeterminate" : "determinate"} value={(ratio ?? 0) * 100} />
            {(!!elapsed || !!updatedAt || !!chunks) && (
                <Box style={styles.subRow}>
                    <Box style={styles.sub}>
                        {elapsed && <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: "tabular-nums" }}>{elapsed}</Typography>}
                        {/* Nothing is built while queued, so responses are not watched */}
                        {updatedAt && !progress?.queued && <Heartbeat updatedAt={updatedAt} now={now} />}
                        {eta && <Typography variant="caption" color="text.secondary">{eta}</Typography>}
                    </Box>
                    {chunks && <Button size="small" onClick={() => setOpen(o => !o)}>{open ? L.details_hide : L.details_show}</Button>}
                </Box>
            )}
            {chunks && open && (
                <Box style={styles.chunks}>
                    {chunks.labels.map((label, i) => (
                        <Box key={i} style={styles.chunk}>
                            {i < chunks.index
                                ? <Icon.Success color="success" sx={{ fontSize: 14 }} />
                                : i === chunks.index
                                    ? <CircularProgress size={12} />
                                    : <Icon.Pending color="disabled" sx={{ fontSize: 14 }} />}
                            <Typography variant="caption" color={i > chunks.index ? "text.disabled" : undefined} sx={{ fontWeight: i === chunks.index ? 700 : undefined }}>
                                {(label ? label[locale] ?? label.en_US ?? Object.values(label)[0] : null) ?? L.step_chunk_unnamed.replace("{index}", String(i + 1)).replace("{total}", String(chunks.labels.length))}
                            </Typography>
                        </Box>
                    ))}
                </Box>
            )}
        </Box>
    )
}
