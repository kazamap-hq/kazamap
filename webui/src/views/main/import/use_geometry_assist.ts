import { EMPTY_SRID_HINTS, MergeSridHints, SridCandidateKey, SridHintsFromText } from "kazamap-shared/ingest/srid"
import { useEffect, useMemo, useState } from "react"
import type { CandidatesState } from "./geometry_settings"
import { ApplyGuess, EffectiveSwap, type ImportFormState, PreviewGeometryOf, SridSourceOf } from "./plan"
import type { GhostFeatures, ImportPreview, LocateMunicipalities, PreviewFeatures, PreviewInspection, PreviewResult, SridSource } from "./preview"

// Geometry guess, map features and SRID candidates. Shared by the import screen (index.tsx) and the screen that adds a geometry later (add_geometry.tsx).
//   1. Guess the columns once read (preview.inspect). With autoGuess, the guess becomes the default once per preview (when the method is "none")
//   2. Build map features from the geometry method (preview.features; only when the SRID is known)
//   3. If the SRID is not known from the file, score the candidates (preview.sridCandidates). For xy, score without fixing the column order (with the column names swapped),
//      and express the order with the candidate's swap (swapping the columns does not rescore)
//   4. If the SRID is empty, put in the top candidate (not a confirmation). If the candidates are confusable, confirmNeeded until one is chosen

type Geometry = ImportFormState["geometry"]

export interface GeometryAssistOptions {
    preview: ImportPreview | null
        /** The result read with the current way of reading (null while reading again) */
    result: PreviewResult | null
        /** Key of the way of reading (changes when read again) */
    readKey: string
    geometry: Geometry | null
    setGeometry: (fn: (g: Geometry) => Geometry) => void
        /** SRID of the file's geometry (used when native and the SRID is empty) */
    fileSrid: number | null
        /** Text used as an SRID hint (file name, contents of .prj, table name) */
    hintTexts: (string | null | undefined)[]
        /** Extent of the other files of the same import (lon/lat; candidates are ordered by whether they are near it) */
    nearby?: [number, number, number, number][]
    autoGuess: boolean
        /** When the guess is done (once per reading again; the import screen puts the value guess into the column settings) */
    onInspected?: (inspection: PreviewInspection) => void
        /** Looks up the municipality a point falls in (only when the reference data can be read; used for SRID scoring) */
    locate?: LocateMunicipalities
    /**
          * Shows candidates even when the file's SRID is known (while the import screen's map dialog is open, so the user can choose again).
          * In that case the top candidate is not put in automatically and no confirmation is asked (the file's value is the default)
     */
    fileCandidates?: boolean
}

export interface GeometryAssist {
    inspected: PreviewInspection | null
        /** Map features (null means not built yet) */
    features: PreviewFeatures | null
    featuresError: string | null
    featuresLoading: boolean
        /** The method is decided but the SRID is unknown (cannot be shown on the map) */
    needsSrid: boolean
    candidates: CandidatesState | null
    confirmNeeded: boolean
        /** Whether the SRID candidates are confusable (false: no need to choose from the candidates, or not confusable. null: the candidates are being calculated) */
    sridAmbiguous: boolean | null
    ghosts: GhostFeatures | null
}

export const useGeometryAssist = ({ preview, result, readKey, geometry, setGeometry, fileSrid, hintTexts, nearby, autoGuess, onInspected, locate, fileCandidates = false }: GeometryAssistOptions): GeometryAssist => {
    const [inspection, setInspection] = useState<{ key: string, value: PreviewInspection } | null>(null)
    const [guessedFor, setGuessedFor] = useState<ImportPreview | null>(null)
    const [features, setFeatures] = useState<{ key: string, features: PreviewFeatures | null, error: string | null } | null>(null)
    const [candidates, setCandidates] = useState<{ key: string, state: CandidatesState } | null>(null)

        // ---- 1. Guess ----
    useEffect(() => {
        if (!preview || !result) { return }
        let cancelled = false
        preview.inspect().then(value => {
            if (cancelled) { return }
            setInspection({ key: readKey, value })
            onInspected?.(value)
            if (autoGuess && guessedFor !== preview && value.guess) {
                const guess = value.guess
                setGuessedFor(preview)
                setGeometry(g => g.mode === "none" ? ApplyGuess(guess, g) : g)
            }
        }).catch(e => console.warn("IMPORT_INSPECT", e))
        return () => { cancelled = true }
                // readKey changes together with result. guessedFor is used for the once-only decision
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [preview, result])
    const inspected = inspection?.key === readKey ? inspection.value : null

        // ---- 2. Map features ----
    const previewGeometry = geometry ? PreviewGeometryOf({ geometry }, fileSrid) : { type: "none" as const }
    const geometryKey = JSON.stringify(previewGeometry)
    const featureKey = `${readKey}|${geometryKey}`
    const needsSrid = previewGeometry.type !== "none" && !previewGeometry.srid
    useEffect(() => {
        if (!preview || !result) { return }
        let cancelled = false
        const g = JSON.parse(geometryKey) as typeof previewGeometry
        const run = g.type === "none" || !g.srid ? Promise.resolve(null) : preview.features(g)
        run.then(f => { if (!cancelled) { setFeatures({ key: featureKey, features: f, error: null }) } })
            .catch(e => { if (!cancelled) { setFeatures({ key: featureKey, features: null, error: e instanceof Error ? e.message : String(e) }) } })
        return () => { cancelled = true }
    }, [preview, result, geometryKey, featureKey])
    const shown = features?.key === featureKey ? features : null

        // ---- 3. SRID candidates ----
    const sridSource = geometry ? SridSourceOf({ geometry }) : null
        /** The SRID is not known from the file (must be chosen from the candidates) */
    const needsCandidates = !!sridSource && !(sridSource.type === "native" && fileSrid)
    const wantsCandidates = needsCandidates || (!!sridSource && fileCandidates)
    const canonical: { source: SridSource, flipped: boolean } | null = !sridSource || !wantsCandidates ? null
        : sridSource.type === "xy"
            ? (() => { const [x, y] = [sridSource.x, sridSource.y].sort(); return { source: { type: "xy" as const, x, y }, flipped: sridSource.x !== x } })()
            : { source: sridSource, flipped: false }
    const hintKey = JSON.stringify(hintTexts)
    const guess = inspected?.guess ?? null
    const hints = useMemo(() => MergeSridHints(
        ...hintTexts.map(t => SridHintsFromText(t)),
        guess && "srid" in guess && guess.srid ? { ...EMPTY_SRID_HINTS, srids: [guess.srid] } : EMPTY_SRID_HINTS,
                // hintTexts are compared by hintKey
        // eslint-disable-next-line react-hooks/exhaustive-deps
    ), [hintKey, guess])
    const namedLonLat = !!guess && guess.type === "xy" && guess.by === "name" && guess.lonlat
        && sridSource?.type === "xy" && [guess.x, guess.y].sort().join("\u0000") === [sridSource.x, sridSource.y].sort().join("\u0000")
    const canLocate = !!locate && !!inspected?.addressColumn
    const nearbyKey = JSON.stringify(nearby ?? [])
    const candidateKey = canonical && inspected ? `${readKey}|${JSON.stringify(canonical.source)}|${JSON.stringify(hints)}|${namedLonLat}|${canLocate}|${nearbyKey}` : ""
    useEffect(() => {
        if (!preview || !result || !candidateKey || !canonical || !inspected) { return }
        let cancelled = false
        const flipped = canonical.flipped
        preview.sridCandidates(canonical.source, { hints, subdivisions: inspected.subdivisions, namedLonLat, addressColumn: inspected.addressColumn, locate, nearby: JSON.parse(nearbyKey) as [number, number, number, number][] })
            .then(r => { if (!cancelled) { setCandidates({ key: candidateKey, state: { computing: false, result: r, error: null, flipped } }) } })
            .catch(e => { if (!cancelled) { setCandidates({ key: candidateKey, state: { computing: false, result: null, error: e instanceof Error ? e.message : String(e), flipped } }) } })
        return () => { cancelled = true }
                // While calculating, candidateState is "computing" (because the key changes). canonical / hints / inspected / namedLonLat / nearby are included in candidateKey
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [preview, result, candidateKey])
    const candidateState: CandidatesState | null = candidates?.key === candidateKey && canonical
        ? { ...candidates.state, flipped: canonical.flipped }
        : wantsCandidates ? { computing: true, result: null, error: null, flipped: false } : null
    const ranking = candidateState?.result?.ranking ?? null
    const xy = geometry?.mode === "xy"

        // ---- 4. If the SRID is empty, the top candidate (other than xy the column order cannot be changed, so swap candidates are not used) ----
    const flipped = canonical?.flipped ?? false
    const top = ranking?.ranked.find(c => xy || !EffectiveSwap(c, flipped)) ?? null
    const topKey = top ? SridCandidateKey(top) : null
    useEffect(() => {
        if (!top || !needsCandidates || !geometry || geometry.srid || geometry.mode === "none") { return }
        const swap = geometry.mode === "xy" && EffectiveSwap(top, flipped)
        setGeometry(g => g.srid ? g : { ...g, srid: String(top.srid), sridConfirmed: false, ...(swap ? { x: g.y, y: g.x } : {}) })
                // top is compared by topKey
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [topKey, candidateKey, geometry?.srid, geometry?.mode, needsCandidates])
    const confirmNeeded = !!geometry && needsCandidates && !!ranking && ranking.ambiguous && !geometry.sridConfirmed && !!geometry.srid
    const sridAmbiguous = !needsCandidates ? false : ranking ? ranking.ambiguous : null

        // Other candidates faintly overlaid on the map (excluding the one now chosen and its datum variants)
    const srid = Number(geometry?.srid)
    const ghosts = useMemo((): GhostFeatures | null => {
        const r = candidateState?.result
        if (!r || !srid) { return null }
        const current = r.ranking.ranked.find(c => c.srid === srid && !EffectiveSwap(c, flipped))
        const currentKey = current ? current.variantOf ?? SridCandidateKey(current) : null
        return {
            type: "FeatureCollection",
            features: r.ghosts.features.filter(f => f.properties.candidate !== currentKey && (xy || !f.properties.candidate.endsWith(":swap"))),
        }
    }, [candidateState?.result, srid, flipped, xy])

    return {
        inspected,
        features: shown?.features ?? null,
        featuresError: shown?.error ?? null,
        featuresLoading: !!result && previewGeometry.type !== "none" && !needsSrid && !shown,
        needsSrid,
        candidates: candidateState,
        confirmNeeded,
        sridAmbiguous,
        ghosts,
    }
}
