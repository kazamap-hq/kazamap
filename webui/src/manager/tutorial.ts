import { useSyncExternalStore } from "react"
import { ReadPref, WritePref } from "./local_pref"

// First-run tutorial. The record of what was seen is kept only in this device's localStorage.
//   tutorial:v2  JSON { intro, sections, off }
//     intro: the overall introduction was seen (counted as seen when it starts)
//     sections: the screens (tabs) whose explanation was seen. The explanation of a tab is shown the first time it is opened.
//     off: skipped or left with Esc. It is no longer shown automatically (it can still be viewed from the "tutorial" item of the account menu).
//   When the steps change a lot, bump the version so it is shown again.

const KEY = "tutorial:v2"

export type TutorialSection = "data" | "layers" | "map" | "sql"

type TutorialRecord = { intro: boolean, sections: TutorialSection[], off: boolean }

/**
 * The running tutorial.
 * first: first run (overall -> current tab -> parts at the top). section: a tab opened for the first time.
 * replay: from the account menu (overall -> current tab -> whether to view the other tabs too).
 * returnTo is the screen where it started (returned to after touring the other tabs).
 */
export type TutorialRun = { mode: "first" | "section" | "replay", section: TutorialSection | null, returnTo: string }

let run: TutorialRun | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach(l => l())
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** Reads the saved record of what was seen (a default record if missing or broken). */
export const TutorialRecordOf = (): TutorialRecord => {
    try {
        const v = JSON.parse(ReadPref(KEY) ?? "{}") as Partial<TutorialRecord>
        return { intro: v.intro === true, sections: Array.isArray(v.sections) ? v.sections : [], off: v.off === true }
    } catch {
        return { intro: false, sections: [], off: false }
    }
}

const write = (patch: Partial<TutorialRecord>) => WritePref(KEY, JSON.stringify({ ...TutorialRecordOf(), ...patch }))

/** Records that the explanation of a tab was seen. */
export const MarkTutorialSectionSeen = (section: TutorialSection) => {
    const rec = TutorialRecordOf()
    if (!rec.sections.includes(section)) { write({ sections: [...rec.sections, section] }) }
}

/** Starts a tutorial run. A first run counts the introduction as seen; a section run marks that tab as seen. */
export const StartTutorial = (next: TutorialRun) => {
    if (next.mode === "first") { write({ intro: true }) }
    if (next.mode !== "replay" && next.section) { MarkTutorialSectionSeen(next.section) }
    run = next
    emit()
}

/** Ends the run. skipped: skipped or left with Esc (it is no longer shown automatically). */
export const EndTutorial = (skipped: boolean) => {
    if (skipped) { write({ off: true }) }
    run = null
    emit()
}

/** Subscribes to the running tutorial (null when none). */
export const useTutorialRun = () => useSyncExternalStore(subscribe, () => run)
