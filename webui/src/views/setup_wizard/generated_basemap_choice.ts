import { GeneratedBasemapEntries } from "kazamap-shared/plugin/registry"
import type { GeneratedBasemapDef } from "kazamap-shared/plugin/types"
import type { SetupGeneratedBasemap } from "kazamap-shared/types/generated_basemap"

// Which blank basemaps setup prepares, and how (the card is in generated_basemaps.tsx).

/** Basemaps the packs of the selected countries or regions make */
export const SetupGeneratedBasemaps = (regions: readonly string[]): GeneratedBasemapDef[] => GeneratedBasemapEntries(regions).map(e => e.def)

/** How a blank basemap is prepared in setup */
export type SetupGeneratedChoice = "prebuilt" | "build" | "none"

/** What applies to a basemap: the user's choice, else the ready-made one when there is one. Nothing when downloads are off. */
export const SetupGeneratedChoiceOf = (d: GeneratedBasemapDef, value: Readonly<Record<string, SetupGeneratedChoice>>, scenarioFetch: boolean): SetupGeneratedChoice =>
    scenarioFetch ? value[d.id] ?? (d.prebuilt ? "prebuilt" : "none") : "none"

/** generated_basemaps of POST /setup for the selected countries or regions */
export const SetupGeneratedPayload = (regions: readonly string[], value: Readonly<Record<string, SetupGeneratedChoice>>, scenarioFetch: boolean): SetupGeneratedBasemap[] =>
    SetupGeneratedBasemaps(regions).flatMap((d): SetupGeneratedBasemap[] => {
        const choice = SetupGeneratedChoiceOf(d, value, scenarioFetch)
        return choice === "prebuilt" ? [{ id: d.id, source: "prebuilt" }] : choice === "build" ? [d.id] : []
    })
