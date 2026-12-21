import _ from "ansuko"
import { type Draft, type Patch, applyPatches, enablePatches, produceWithPatches } from "immer"
import { type KazaLayer, type StyleIssue, ValidateLayers } from "kazamap-shared/style"
import { LAYER_STATS_METHODS, type LayerStatsMethod } from "kazamap-shared/types/layers"
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import { modeOf } from "./expressions"

// State of the style editor: the list of kazamap-format sublayers, held with useReducer and Immer.
// - Undo and redo use Immer patches (forward and inverse patches are pushed for each change).
// - Consecutive changes to the same place (slider drag, typing in an input, input in the JSON tab) within 1 second are merged into one change.
// - Unsaved is decided by comparing with the saved (loaded) list (if undo makes it equal, it is not unsaved).
// - The map shows the last list that passed validation (ValidateLayers), so that a broken intermediate value does not crash MapLibre's setStyle.

/** One sublayer while editing (kazamap format; read and written by key, so handled as a Record). */
export type SubLayer = Record<string, unknown> & { id: string, type: string }

interface Entry {
    patches: Patch[]
    inverse: Patch[]
    /** Marker for merging (consecutive changes with the same marker are merged). */
    key: string | null
    at: number
}

interface State {
    layers: KazaLayer[]
    /** Saved (loaded) list. Different from it means unsaved. */
    baseline: KazaLayer[]
    past: Entry[]
    future: Entry[]
}

type Action =
    | { type: "edit", recipe: (draft: Draft<SubLayer[]>) => void | SubLayer[], key: string | null, at: number }
    | { type: "undo" }
    | { type: "redo" }
    /** Reload (the history is discarded too). */
    | { type: "load", layers: KazaLayer[] }
    /** Saved (the history is kept; only the saved list changes). */
    | { type: "saved", layers: KazaLayer[] }

/** Upper limit of history entries. */
const HISTORY_LIMIT = 200
/** Interval (ms) within which consecutive changes to the same place are merged into one. */
const COALESCE_MS = 1000

enablePatches()

const reducer = (state: State, action: Action): State => {
    switch (action.type) {
        case "edit": {
            const [next, patches, inverse] = produceWithPatches(state.layers as unknown as SubLayer[], action.recipe)
            if (patches.length === 0) { return state }
            const last = state.past.at(-1)
            const merge = !!last && action.key !== null && last.key === action.key && action.at - last.at < COALESCE_MS
            // When merging: forward is the previous one then this one; inverse is this one's inverse then the previous one's inverse
            const entry: Entry = merge
                ? { patches: [...last.patches, ...patches], inverse: [...inverse, ...last.inverse], key: action.key, at: action.at }
                : { patches, inverse, key: action.key, at: action.at }
            const past = merge ? [...state.past.slice(0, -1), entry] : [...state.past, entry].slice(-HISTORY_LIMIT)
            return { ...state, layers: next as unknown as KazaLayer[], past, future: [] }
        }
        case "undo": {
            const entry = state.past.at(-1)
            if (!entry) { return state }
            return {
                ...state,
                layers: applyPatches(state.layers, entry.inverse),
                past: state.past.slice(0, -1),
                // After a redo, do not merge with later changes
                future: [{ ...entry, key: null }, ...state.future],
            }
        }
        case "redo": {
            const [entry, ...future] = state.future
            if (!entry) { return state }
            return { ...state, layers: applyPatches(state.layers, entry.patches), past: [...state.past, entry], future }
        }
        case "load":
            return { layers: action.layers, baseline: action.layers, past: [], future: [] }
        case "saved":
            return { ...state, baseline: action.layers }
    }
}

const init = (layers: KazaLayer[]): State => ({ layers, baseline: layers, past: [], future: [] })

/**
 * State of the style editor. initial is the style when opened (recreate with key when the layer changes).
 * fonts are the distributed fonts (to check text-font; undefined until the map settings are loaded, and then no check is done).
 */
export const useStyleEditorState = (initial: KazaLayer[], fonts?: readonly string[]) => {
    const [state, dispatch] = useReducer(reducer, initial, init)
    const issues = useMemo<StyleIssue[]>(() => ValidateLayers(state.layers, { fonts }), [state.layers, fonts])
    const dirty = useMemo(() => !_.isEqual(state.layers, state.baseline), [state.layers, state.baseline])

    // List shown on the map (the last one that passed validation; fixed during render, not in an effect)
    const [preview, setPreview] = useState(state.layers)
    if (issues.length === 0 && preview !== state.layers) { setPreview(state.layers) }

    /** Changes. A change with the same key within 1 second is merged into one (not merged if null). */
    const edit = useCallback((recipe: (draft: Draft<SubLayer[]>) => void | SubLayer[], key: string | null = null) =>
        dispatch({ type: "edit", recipe, key, at: Date.now() }), [])
    const undo = useCallback(() => dispatch({ type: "undo" }), [])
    const redo = useCallback(() => dispatch({ type: "redo" }), [])
    const load = useCallback((layers: KazaLayer[]) => dispatch({ type: "load", layers }), [])
    const markSaved = useCallback((layers: KazaLayer[]) => dispatch({ type: "saved", layers }), [])
    /**
     * The newest earlier list that matches match (built by going back through the undo history with inverse patches; done once when pressed).
     * If it is not in the history, the saved list; if that does not match either, null (such as after saving while extruded and reopening). Used when returning a height to flat.
     */
    const findPast = useCallback((match: (layers: readonly SubLayer[]) => boolean): SubLayer[] | null => {
        let layers = state.layers
        for (let i = state.past.length - 1; i >= 0; i--) {
            layers = applyPatches(layers, state.past[i].inverse)
            if (match(layers as unknown as SubLayer[])) { return layers as unknown as SubLayer[] }
        }
        const baseline = state.baseline as unknown as SubLayer[]
        return match(baseline) ? baseline : null
    }, [state.layers, state.past, state.baseline])

    return {
        layers: state.layers,
        issues,
        dirty,
        preview,
        canUndo: state.past.length > 0,
        canRedo: state.future.length > 0,
        edit, undo, redo, load, markSaved, findPast,
    }
}

export type StyleEditorStore = ReturnType<typeof useStyleEditorState>

// ------------------------------------------------------------------ List operations (passed to edit; they rewrite an Immer draft)

/**
 * Sets a property (removes it if undefined = back to the spec default). With classify, the split is remembered too (when built from statistics in the data mode).
 * When it is no longer in the data mode (fixed, zoom, expression, reset to default), the remembered split is removed.
 */
export const setProperty = (index: number, key: string, value: unknown, classify?: ClassifyMeta) => (draft: Draft<SubLayer[]>) => {
    const layer = draft[index]
    if (!layer) { return }
    if (value === undefined) {
        delete layer[key]
    } else {
        layer[key] = value as Draft<unknown>
    }
    if (classify) {
        withClassify(layer, key, classify)
    } else if (modeOf(value) !== "data") {
        withClassify(layer, key, undefined)
    }
}

// ------------------------------------------------------------------ Note of the split (the UI information is kept in metadata)

/**
 * Split of the data mode (what cannot be known from the expression). Held in "kazamap:classify" of the sublayer's metadata, per property key.
 * Number of steps, smoothness and the number range can be read from the expression, so they are not kept. Not used for drawing (only the initial values of the split form when reopened).
 */
export interface ClassifyMeta {
    method: LayerStatsMethod
    /** Colors only (id in palettes.ts). */
    palette?: string
    reverse?: boolean
}

const CLASSIFY_KEY = "kazamap:classify"

/** The remembered split (undefined if none or of a different shape). */
export const classifyOf = (layer: Record<string, unknown>, key: string): ClassifyMeta | undefined => {
    const all = (layer.metadata as Record<string, unknown> | undefined)?.[CLASSIFY_KEY] as Record<string, unknown> | undefined
    const meta = all?.[key] as Partial<ClassifyMeta> | undefined
    return typeof meta?.method === "string" && LAYER_STATS_METHODS.includes(meta.method) ? meta as ClassifyMeta : undefined
}

/** Writes the split (removes it if undefined; an emptied metadata is removed too; layer is rewritten as it is, so pass an Immer draft or one still being built). */
export const withClassify = (layer: Record<string, unknown>, key: string, meta: ClassifyMeta | undefined) => {
    const metadata = _.isPlainObject(layer.metadata) ? layer.metadata as Record<string, unknown> : undefined
    const all = _.isPlainObject(metadata?.[CLASSIFY_KEY]) ? metadata![CLASSIFY_KEY] as Record<string, unknown> : undefined
    if (!meta) {
        if (!all || !(key in all)) { return layer }
        delete all[key]
        if (_.isEmpty(all)) { delete metadata![CLASSIFY_KEY] }
        if (_.isEmpty(metadata)) { delete layer.metadata }
        return layer
    }
    if (!metadata) {
        layer.metadata = { [CLASSIFY_KEY]: { [key]: meta } }
    } else if (!all) {
        metadata[CLASSIFY_KEY] = { [key]: meta }
    } else {
        all[key] = meta
    }
    return layer
}

/** Moves the sublayer at from to position to (array positions; from the bottom). */
export const moveLayer = (from: number, to: number) => (draft: Draft<SubLayer[]>) => {
    if (from === to || from < 0 || to < 0 || from >= draft.length || to >= draft.length) { return }
    draft.splice(to, 0, ...draft.splice(from, 1))
}

export const removeLayer = (index: number) => (draft: Draft<SubLayer[]>) => {
    draft.splice(index, 1)
}

/** Adds at index (the top = frontmost if index is omitted). */
export const insertLayer = (layer: SubLayer, index?: number) => (draft: Draft<SubLayer[]>) => {
    draft.splice(index ?? draft.length, 0, layer as Draft<SubLayer>)
}

/** An id that does not collide within the list (base, base-2, base-3, ...). */
export const uniqueLayerId = (layers: readonly { id?: unknown }[], base: string) => {
    const used = new Set(layers.map(l => l.id))
    if (!used.has(base)) { return base }
    for (let n = 2; ; n++) {
        if (!used.has(`${base}-${n}`)) { return `${base}-${n}` }
    }
}

/**
 * A call throttled with requestAnimationFrame (slider drag): once per frame, with the last value.
 * flush calls the pending one at once (the end of a drag).
 */
export const useRafCallback = <A extends unknown[]>(fn: (...args: A) => void) => {
    const fnRef = useRef(fn)
    useEffect(() => { fnRef.current = fn }, [fn])
    const pending = useRef<{ args: A, frame: number } | null>(null)
    useEffect(() => () => { if (pending.current) { cancelAnimationFrame(pending.current.frame) } }, [])
    const call = useCallback((...args: A) => {
        if (pending.current) {
            pending.current.args = args
            return
        }
        const frame = requestAnimationFrame(() => {
            const p = pending.current
            pending.current = null
            if (p) { fnRef.current(...p.args) }
        })
        pending.current = { args, frame }
    }, [])
    const flush = useCallback(() => {
        const p = pending.current
        if (!p) { return }
        cancelAnimationFrame(p.frame)
        pending.current = null
        fnRef.current(...p.args)
    }, [])
    return { call, flush }
}
