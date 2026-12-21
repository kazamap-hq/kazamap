import _ from "ansuko"
import type { AnyObject } from "kazamap-shared/types"
import type { GetBuiltinsResult } from "kazamap-shared/types/setup"
import { useCallback, useEffect, useRef, useState } from "react"
import { ApplyRegions, GuessRegions, REGION_MAP_KEYS, SplitRegionMap } from "../map_config"
import { EnvPublicUrlOf } from "kazamap-shared/setup/public_url"
import { IsSecretMark } from "kazamap-shared/setup/secrets"
import { SETUP_SECTIONS } from "."
import { IsSecretPath, SecretPathsIn } from "./secrets"
import { SECTION_IDS, type SectionId, type SetupAckCode, type SetupDraft } from "./types"

// Draft of the setup. Kept in sessionStorage so it survives a reload (gone when the tab is closed).
// Secrets (the secrets paths of each section) are not stored. A secret that equaled the default is restored from the re-read defaults,
// and only the secrets the user entered must be entered again (missingSecrets)

const STORAGE_KEY = "kazamap:setup_draft"

interface StoredDraft {
    values: Partial<Record<SectionId, AnyObject>>
    /** Paths of secrets that had values different from the default (the user enters them again after re-reading) */
    secrets: Partial<Record<SectionId, string[]>>
    /** Paths of generated values (the values themselves are not stored) */
    generated?: Partial<Record<SectionId, string[]>>
    /** The "I understand and use it anyway" checks */
    acknowledged?: Partial<Record<SectionId, SetupAckCode[]>>
}

/** Secret paths of a section (with *) */
const secretPatternsOf = (s: SectionId) => SETUP_SECTIONS.find(d => d.id === s)?.secrets ?? []
/** Concrete secret paths inside a value */
const secretsOf = (s: SectionId, value: AnyObject | undefined) => SecretPathsIn(secretPatternsOf(s), value)

/**
 * Defaults (base) of app: countries or regions come from KAZAMAP_DEFAULT_REGIONS (builtins.app.regions); when empty they are guessed from the browser languages.
 * The default language and map come from that country or region's recommendation (map_config.ts).
 * The screen URL is the origin of the environment variable API_BASE_URL, or the origin currently open (always sent in the first setup)
 */
const createBaseApp = (app: GetBuiltinsResult["app"], hints: GetBuiltinsResult["hints"]): AnyObject => {
    const regions = app.regions?.length ? app.regions : GuessRegions(navigator.languages ?? [navigator.language])
    const base = { ...ApplyRegions(app as AnyObject, regions), public_url: app.public_url ?? (hints && EnvPublicUrlOf(hints)) ?? window.location.origin }
    return app.map ? { ...base, map: app.map } : base
}

/** Defaults (base). Countries or regions and the map hold the initial value of the recommended card's choice (map_config.ts). tile_server is empty (the API's db is reused) and mail is empty (nothing is sent) */
const createBase = (builtins: GetBuiltinsResult): SetupDraft["base"] => ({
    db: builtins.db as unknown as AnyObject,
    redis: builtins.redis as unknown as AnyObject,
    auth: builtins.auth as AnyObject,
    tile_server: {},
    // Countries or regions and the map are part of app.yaml but are shown as a separate section (REGION_MAP_KEYS in map_config.ts)
    ...SplitRegionMap(createBaseApp(builtins.app, builtins.hints)),
    // Empty means no email is sent
    mail: (builtins.mail ?? {}) as AnyObject,
    // Empty means the organization key AI is not used
    ai: (builtins.ai ?? {}) as AnyObject,
    // No default value is set (the user must choose in setup)
    error_report: (builtins.error_report ?? {}) as AnyObject,
})

const readStored = (): StoredDraft | undefined => {
    const stored = _.parseJSON(sessionStorage.getItem(STORAGE_KEY)) as StoredDraft | null
    return _.isPlainObject(stored?.values) ? stored! : undefined
}

const writeStored = (draft: SetupDraft) => {
    const stored: StoredDraft = { values: {}, secrets: {}, generated: draft.generated, acknowledged: draft.acknowledged }
    for (const s of SECTION_IDS) {
        const value = draft.values[s]
        const secrets = secretsOf(s, value)
        stored.values[s] = _.omit(value, secrets)
        // Ones not entered again yet are kept too (so the marker does not disappear when reading again)
        stored.secrets[s] = _.uniq([
            ...secrets.filter(p => _.has(value, p) && !_.isEqual(_.get(value, p), _.get(draft.base[s], p))),
            ...MissingSecretsOf(draft, s),
        ])
    }
    try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(stored))
    } catch (e) {
        // Quota exceeded or disabled (e.g. private browsing). The draft is in memory, so it can go on
        console.warn("SETUP_DRAFT", "failed to save", e)
    }
}

const restoreDraft = (base: SetupDraft["base"], stored: StoredDraft | undefined, hints: SetupDraft["hints"]): SetupDraft => {
    const values = {} as SetupDraft["values"]
    const missingSecrets: SetupDraft["missingSecrets"] = {}
    for (const s of SECTION_IDS) {
        const restored = stored?.values[s]
        if (!_.isPlainObject(restored)) {
            values[s] = _.cloneDeep(base[s])
            continue
        }
        const value = _.cloneDeep(restored!)
        const missing = stored!.secrets[s] ?? []
        for (const p of secretsOf(s, base[s])) {
            if (!missing.includes(p) && _.has(base[s], p)) { _.set(value, p, _.cloneDeep(_.get(base[s], p))) }
        }
        // Ordered by the default's key order so restored secrets do not move to the end (only for how the YAML tab looks; it does not affect value comparison)
        values[s] = { ..._.pick(value, Object.keys(base[s])), ...value }
        if (missing.length){ missingSecrets[s] = missing }
    }
    return {
        base,
        values,
        missingSecrets,
        generated: _.isPlainObject(stored?.generated) ? stored!.generated! : {},
        acknowledged: _.isPlainObject(stored?.acknowledged) ? stored!.acknowledged! : {},
        hints,
    }
}

/** Whether the section was changed from the defaults */
export const IsSectionChanged = (draft: SetupDraft, s: SectionId) => !_.isEqual(draft.values[s], draft.base[s])

/**
 * Values to note down on the completion screen (generated values that still have a value). In section order
 */
export const GeneratedValuesOf = (draft: SetupDraft) => SECTION_IDS.flatMap(s =>
    (draft.generated[s] ?? [])
        .filter(p => !_.isNil(_.get(draft.values[s], p)) && _.get(draft.values[s], p) !== "")
        .map(p => ({ section: s, path: p, value: String(_.get(draft.values[s], p)) })))

/** Codes of the "I understand and use it anyway" checks that are not ticked yet */
export const MissingAcksOf = (draft: SetupDraft, s: SectionId): SetupAckCode[] =>
    (SETUP_SECTIONS.find(d => d.id === s)?.acknowledgements?.(draft.values[s], draft.values) ?? []).filter(c => !(draft.acknowledged[s] ?? []).includes(c))

/** Paths of secrets that were lost by a reload and not entered again yet */
export const MissingSecretsOf = (draft: SetupDraft, s: SectionId) =>
    (draft.missingSecrets[s] ?? []).filter(p => _.isNil(_.get(draft.values[s], p)) || _.get(draft.values[s], p) === "")

export interface DiffEntry {
    path: string
    before: unknown
    after: unknown
    secret: boolean
}

const flatten = (value: unknown, prefix: string, out: Map<string, unknown>) => {
    // A secret marker (the current value on the settings screen; shared/setup/secrets.ts) is one value
    if (_.isPlainObject(value) && !_.isEmpty(value) && !IsSecretMark(value)) {
        for (const [k, v] of Object.entries(value as AnyObject)) { flatten(v, prefix ? `${prefix}.${k}` : k, out) }
    } else if (prefix) {
        out.set(prefix, value)
    }
}

/** Difference from the defaults (per leaf; an array is compared as one value). Secret paths and what is under them get secret set (masked when shown) */
export const DiffSection = (draft: SetupDraft, s: SectionId): DiffEntry[] => {
    const before = new Map<string, unknown>()
    const after = new Map<string, unknown>()
    flatten(draft.base[s], "", before)
    flatten(draft.values[s], "", after)
    const secrets = secretPatternsOf(s)
    // A path that is a leaf on one side and an object on the other (cors: false -> { origin: [...] }, etc.) is one row at that path, not split into two
    const under = (map: Map<string, unknown>, p: string) => [...map.keys()].some(k => k.startsWith(`${p}.`))
    const reshaped = [...before.keys()].filter(p => under(after, p)).concat([...after.keys()].filter(p => under(before, p)))
    const outer = (p: string) => reshaped.find(r => p === r || p.startsWith(`${r}.`)) ?? p
    const paths = _.uniq([...before.keys(), ...after.keys()].map(outer))
    return paths
        .map(p => reshaped.includes(p) ? [p, _.get(draft.base[s], p), _.get(draft.values[s], p)] as const : [p, before.get(p), after.get(p)] as const)
        .filter(([, b, a]) => !_.isEqual(b, a))
        .map(([p, b, a]) => ({
            path: p,
            before: b,
            after: a,
            secret: IsSecretPath(secrets, p),
        }))
}

/**
 * Holds the draft (SetupWizardView). When builtins arrive, Init puts the defaults in and overlays the draft in sessionStorage if there is one.
 * Values change with setSection (replaces a whole section) and resetSection (back to the defaults). clear after the setup succeeds
 */
export const useSetupDraft = () => {
    const [draft, setDraft] = useState<SetupDraft>()
    // Do not write back after Clear
    const clearedRef = useRef(false)

    useEffect(() => {
        if (draft && !clearedRef.current) { writeStored(draft) }
    }, [draft])

    const init = useCallback((builtins: GetBuiltinsResult) => {
        setDraft(restoreDraft(createBase(builtins), readStored(), builtins.hints))
    }, [])

    const setSection = useCallback((s: SectionId, value: AnyObject) => {
        setDraft(d => d && { ...d, values: { ...d.values, [s]: value } })
    }, [])

    /** Back to the defaults. Also removes the markers for entering secrets again, the generated markers and the "I understand" checks (so someone who decided not to use a secret can clear the marker) */
    const resetSection = useCallback((s: SectionId) => {
        setDraft(d => d && {
            ...d,
            values: { ...d.values, [s]: _.cloneDeep(d.base[s]) },
            missingSecrets: _.omit(d.missingSecrets, [s]),
            generated: _.omit(d.generated, [s]),
            acknowledged: _.omit(d.acknowledged, [s]),
        })
    }, [])

    /**
     * Loading the all-in-one YAML. Sections not written get the defaults. Exports remove secrets by default, so
     * a section that equals the defaults except for secrets gets its missing secrets back from the defaults (the bundled password is not asked again; same idea as a reload)
     */
    const importValues = useCallback((imported: Partial<Record<SectionId, AnyObject>>) => {
        setDraft(d => {
            if (!d) { return d }
            const values = {} as SetupDraft["values"]
            // A YAML that wrote app.yaml as is into app (with the countries or regions and map keys in app) is also read, split into region_map
            const app = imported.app
            const sections = _.isPlainObject(app) && REGION_MAP_KEYS.some(k => _.has(app, k))
                ? { ...imported, app: SplitRegionMap(app!).app, region_map: { ...imported.region_map, ...SplitRegionMap(app!).region_map } }
                : imported
            for (const s of SECTION_IDS) {
                const value = sections[s]
                if (!_.isPlainObject(value)) { values[s] = _.cloneDeep(d.base[s]); continue }
                const next = _.cloneDeep(value!)
                if (_.isEqual(_.omit(next, secretsOf(s, next)), _.omit(d.base[s], secretsOf(s, d.base[s])))) {
                    for (const p of secretsOf(s, d.base[s])) {
                        if (!_.has(next, p) && _.has(d.base[s], p)) { _.set(next, p, _.cloneDeep(_.get(d.base[s], p))) }
                    }
                }
                values[s] = next
            }
            // Markers of the previous draft (enter again, generated values, review checks) are not carried over, because the values were replaced
            return { ...d, values, missingSecrets: {}, generated: {}, acknowledged: {} }
        })
    }, [])

    /** Ticks or unticks the "I understand and use it anyway" check */
    const acknowledge = useCallback((s: SectionId, code: SetupAckCode, on: boolean) => {
        setDraft(d => {
            if (!d) { return d }
            const rest = (d.acknowledged[s] ?? []).filter(c => c !== code)
            return { ...d, acknowledged: { ...d.acknowledged, [s]: on ? [...rest, code] : rest } }
        })
    }, [])

    /** Remembers the path of a generated value (the completion screen asks the user to note it down) */
    const markGenerated = useCallback((s: SectionId, path: string) => {
        setDraft(d => d && { ...d, generated: { ...d.generated, [s]: _.uniq([...(d.generated[s] ?? []), path]) } })
    }, [])

    const clear = useCallback(() => {
        clearedRef.current = true
        sessionStorage.removeItem(STORAGE_KEY)
    }, [])

    return { draft, init, setSection, resetSection, importValues, markGenerated, acknowledge, clear }
}
