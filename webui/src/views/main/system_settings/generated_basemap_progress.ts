import type { useSetupLocale } from "@_src/locales/helper"
import { MasterOf, ScenarioOf } from "kazamap-shared/plugin/registry"
import type { AxiosError } from "axios"
import type { AnyObject } from "kazamap-shared/types"
import type { GeneratedBuildProgress, GeneratedBuildStage } from "kazamap-shared/types/generated_basemap"
import { ListSeparator } from "@_locales/punct"

// Progress text and ratio of blank basemaps built from region masters. Used by the system settings box, the header jobs and the setup apply screen.

type L = ReturnType<typeof useSetupLocale>["settings"]["generated_basemaps"]

/** Scenario name (UI language -> English -> first; id if unreadable) */
const scenarioName = (id: string, locale: string): string => {
    const title = ScenarioOf(id)?.title as Record<string, string> | undefined
    return title?.[locale] ?? title?.en_US ?? Object.values(title ?? {})[0] ?? id
}

/** Name (UI language, else the first) */
const textOf = (label: Record<string, string> | null | undefined, locale: string): string | null =>
    label ? label[locale] ?? label.en_US ?? Object.values(label)[0] ?? null : null

/** Level name of a pair ("master/level"; the level id if unreadable) */
const levelName = (group: string, locale: string): string => {
    const [master, level] = group.split("/")
    return textOf(MasterOf(master)?.levels.find(l => l.id === level)?.label as Record<string, string> | undefined, locale) ?? level ?? group
}

/** Adds the per-range-value run (name and n / total), or the pair and zoom, to the step text */
export const stepText = (L: L, locale: string, p: GeneratedBuildProgress): string => {
    const step = p.step ? (L.steps as Record<string, string>)[p.step] ?? p.step : ""
    const extra = p.chunks
        ? (name => (name ? L.step_chunk.replace("{name}", name) : L.step_chunk_unnamed)
            .replace("{index}", String(p.chunks!.index + 1)).replace("{total}", String(p.chunks!.labels.length)))(textOf(p.chunks.labels[p.chunks.index], locale))
        : p.group
            ? (p.zoom !== undefined ? L.step_group.replace("{zoom}", String(p.zoom)) : L.step_group_only).replace("{level}", levelName(p.group, locale))
            : null
    return extra ? `${step}${ListSeparator()}${extra}` : step
}

/**
 * Text of the step being built (settings box, header jobs, setup apply screen). Source boundaries show the scenario name and step text
 * ({index}/{total} counts scenarios; stale pairs of other basemaps are fetched together with the one requested).
 */
export const GeneratedStageText = (L: L, locale: string, stage: GeneratedBuildStage | null, p: GeneratedBuildProgress | null): string => {
    // Queued: behind other blank basemaps in the api queue (before preparing source boundaries) or the tile-server queue (tile step)
    if (p?.queued) { return p.queued_after ? L.stages.queued_after.replace("{name}", textOf(p.queued_after, locale) ?? "") : L.stages.queued }
    if (stage === "import") { return p?.step === "sending" ? L.stages.import_sending : L.stages.import_downloading }
    if (stage === "tiles") {
        return p?.tiles_total ? L.stages.tiles.replace("{done}", (p.tiles_done ?? 0).toLocaleString()).replace("{total}", p.tiles_total.toLocaleString()) : L.stages.tiles_start
    }
    return p?.scenario
        ? L.stages.details.replace("{index}", String(p.index)).replace("{total}", String(p.total)).replace("{scenario}", scenarioName(p.scenario, locale))
            .replace("{step}", stepText(L, locale, p))
        : L.stages.details_start
}

/** Error of a request as "reason: details", the same form as the error of a job (build.error) */
export const GeneratedRequestError = (e: unknown): string => {
    const body = (e as AxiosError<AnyObject>)?.response?.data
    const reason = body?.reason
    if (typeof reason !== "string") { return String((e as Error)?.message ?? e) }
    const message = typeof body?.message === "string" ? body.message : ""
    return !message || message === reason ? reason : message.startsWith(`${reason}:`) ? message : `${reason}: ${message}`
}

/** Text of an error ("reason", "reason: details" or "reason (status)"). An unknown reason is shown as it is. */
export const GeneratedErrorText = (L: L, error: string): string => {
    const [, reason, detail] = error.match(/^([a-z_]+)(?:: ([\s\S]*)| \(.*\))?$/) ?? []
    const text = reason ? (L.errors as Record<string, string>)[reason] : undefined
    return text ? text.replace("{detail}", detail ?? "") : error
}

/** Duration (seconds -> "1 h 5 min", "12 min 30 s", "20 s") */
export const GeneratedDurationText = (L: L, seconds: number): string => {
    const t = Math.max(0, Math.floor(seconds))
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60
    return (h ? L.duration.h : m ? L.duration.m : L.duration.s).replace("{h}", String(h)).replace("{m}", String(m)).replace("{s}", String(s))
}

/**
 * Elapsed time text of this step (null when the step start is unknown). now is the screen clock (advanced every second). It changes
 * every second, so minutes and seconds are padded to 2 digits ("0 h 18 min 05 s") to keep digits from shifting (shown with tabular numbers).
 */
export const GeneratedElapsedText = (L: L, p: GeneratedBuildProgress | null, now: number): string | null => {
    if (!p?.step_started_at) { return null }
    const t = Math.max(0, Math.floor((now - Date.parse(p.step_started_at)) / 1000))
    const pad = (n: number) => String(n).padStart(2, "0")
    return L.elapsed.replace("{time}", L.clock.replace("{h}", String(Math.floor(t / 3600))).replace("{mm}", pad(Math.floor((t % 3600) / 60))).replace("{ss}", pad(t % 60)))
}

/** Estimated remaining time (when the api computed it from the recent rate; in minutes, "soon" under a minute) */
export const GeneratedEtaText = (L: L, p: GeneratedBuildProgress | null): string | null => {
    if (p?.eta_seconds === undefined) { return null }
    const m = Math.round(p.eta_seconds / 60)
    if (m < 1) { return L.eta_soon }
    const time = (m >= 60 ? L.eta_time.h : L.eta_time.m).replace("{h}", String(Math.floor(m / 60))).replace("{m}", String(m >= 60 ? m % 60 : m))
    return L.eta.replace("{time}", time)
}

/**
 * Seconds without a response before it counts as stalled. The source boundary step has an api heartbeat every 30 s and the tile step is
 * reread every 3 s, so two heartbeats plus margin = 75 s. Past this the icon turns yellow with "No response" (the api treats 5 minutes
 * as stopped and marks error, LOST_MS).
 */
export const GENERATED_SILENT_SECONDS = 75

/** Ratio built (0 to 1; undefined when unknown = indeterminate bar) */
export const GeneratedRatio = (stage: GeneratedBuildStage | null, p: GeneratedBuildProgress | null): number | undefined => {
    if (stage === "tiles") { return p?.tiles_total ? (p.tiles_done ?? 0) / p.tiles_total : undefined }
    return p?.ratio
}
