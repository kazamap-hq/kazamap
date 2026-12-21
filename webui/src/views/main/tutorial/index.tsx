import { useCallback, useEffect, useMemo } from "react"
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router"
import { Tour, type TourStep } from "@_components/tutorial"
import { FormatText, useTutorialLocale } from "@_src/locales/helper"
import { EndTutorial, MarkTutorialSectionSeen, StartTutorial, TutorialRecordOf, useTutorialRun, type TutorialSection } from "@_manager/tutorial"
import {
    TUTORIAL_FINISH, TUTORIAL_HEADER, TUTORIAL_INTRO, TUTORIAL_SECTION_OF_ROUTE, TUTORIAL_SECTION_ORDER, TUTORIAL_SECTIONS, TUTORIAL_SLOW_WAIT, TutorialImageOf,
    type TutorialContext, type TutorialStepDef,
} from "./steps"

const useRouteSection = () => {
    const routeId = useRouterState({ select: s => s.matches.at(-1)?.routeId })
    return routeId ? TUTORIAL_SECTION_OF_ROUTE[routeId] ?? null : null
}

/**
 * First-run tutorial. One is placed at the end of MainContent.
 * On the entry screen (the tab list): if the overall explanation has not been seen, it starts from the overall one; if it has, the explanation of a tab appears the first time that tab is opened.
 * Skip and Esc show "Look here to see it again" and then end it, and it does not start automatically afterwards. Screen moves use replace (so the browser back is not filled)
 */
export const MainTutorial = ({ sqlEnabled, aiAvailable, isAdmin }: TutorialContext) => {
    const L = useTutorialLocale()
    const run = useTutorialRun()
    const navigate = useNavigate()
    const router = useRouter()
    const section = useRouteSection()

    useEffect(() => {
        if (run || !section) { return }
        const rec = TutorialRecordOf()
        if (rec.off) { return }
        const returnTo = router.state.location.href
        if (!rec.intro) {
            StartTutorial({ mode: "first", section, returnTo })
        } else if (!rec.sections.includes(section) && (TUTORIAL_SECTIONS[section].when?.({ sqlEnabled, aiAvailable, isAdmin }) ?? true)) {
            StartTutorial({ mode: "section", section, returnTo })
        }
    }, [run, section, router, sqlEnabled, aiAvailable, isAdmin])

    const returnTo = run?.returnTo
    const goBack = useCallback(() => {
        if (returnTo && router.state.location.href !== returnTo) { void navigate({ href: returnTo, replace: true }) }
    }, [returnTo, navigate, router])

    const steps = useMemo((): TourStep[] => {
        if (!run) { return [] }
        const ctx = { sqlEnabled, aiAvailable, isAdmin }
        const usable = (s: { when?: (ctx: TutorialContext) => boolean }) => !s.when || s.when(ctx)
        /** Strip above the speech bubble (what is being explained). Separate for overall, tab and top-right button */
        const headingOf = (group: string | undefined) => !group ? undefined
            : group === "intro" ? L.groups.intro
                : group === "header" ? L.groups.header
                    : FormatText(L.groups.section, { section: L.sections[group as TutorialSection] })
        const make = (s: TutorialStepDef, group: string | undefined, extra?: Partial<TourStep>): TourStep => ({
            id: s.id,
            target: s.target,
            placement: s.placement,
            wait: s.wait,
            title: L.steps[s.id].title,
            body: L.steps[s.id].body,
            image: TutorialImageOf(s.id, s.target),
            group,
            heading: headingOf(group),
            ...extra,
        })
        const sectionName = (s: TutorialSection) => L.sections[s]
        /** Steps of a tab. When moving (touring other tabs), the first step moves the screen and records that it was seen */
        const sectionSteps = (s: TutorialSection, move: boolean): TourStep[] => {
            const def = TUTORIAL_SECTIONS[s]
            if (!usable(def)) { return [] }
            return def.steps.filter(usable).map((d, i) => make(d, s, i === 0 && move ? {
                wait: Math.max(d.wait ?? 0, TUTORIAL_SLOW_WAIT),
                enter: () => {
                    MarkTutorialSectionSeen(s)
                    if (router.state.location.pathname !== def.route) { void navigate({ to: def.route, replace: true }) }
                },
            } : {}))
        }
        const current = run.section && usable(TUTORIAL_SECTIONS[run.section]) ? run.section : null
        const header = TUTORIAL_HEADER.filter(usable).map(d => make(d, "header"))
        const finish = (skipOnly: boolean) => make(TUTORIAL_FINISH, undefined, { skipOnly })

        if (run.mode === "section" && current) {
            return [...sectionSteps(current, false), finish(true)]
        }

        const own = current ? sectionSteps(current, false) : []
        if (run.mode === "first") {
            const intro = TUTORIAL_INTRO.filter(usable).map(d => make(d, "intro"))
            // Whether to look at the current tab (skipping goes to the header parts)
            const ask: TourStep[] = current && own.length ? [{
                id: "ask_section",
                title: FormatText(L.ask_section.title, { section: sectionName(current) }),
                body: FormatText(L.ask_section.body, { section: sectionName(current) }),
                image: TutorialImageOf("ask_section"),
                actions: [{ label: L.ask_section.no, to: header[0]?.id ?? TUTORIAL_FINISH.id }, { label: L.ask_section.yes }],
            }] : []
            return [...intro, ...ask, ...own, ...header, finish(false)]
        }

        // Review: "About this screen" (jump to the start of the current tab) is added to the overall steps. At the end it asks whether to look at the other tabs too
        const jump = current && own[0] ? { label: FormatText(L.this_screen, { section: sectionName(current) }), to: own[0].id } : undefined
        const intro = TUTORIAL_INTRO.filter(usable).map(d => make(d, "intro", jump ? { extra: jump } : {}))
        const others = TUTORIAL_SECTION_ORDER.filter(s => s !== current).flatMap(s => sectionSteps(s, true))
        const more: TourStep[] = others.length ? [{
            id: "more",
            title: L.more.title,
            body: L.more.body,
            image: TutorialImageOf("more"),
            actions: [{ label: L.more.no, end: true }, { label: L.more.yes }],
        }] : []
        return [...intro, ...own, ...header, finish(false), ...more, ...others]
    }, [run, sqlEnabled, aiAvailable, isAdmin, L, navigate, router])

    const onEnd = useCallback((_finished: boolean, skipped: boolean) => {
        goBack()
        EndTutorial(skipped)
    }, [goBack])

    if (!run || !steps.length) { return null }
    // Reset the step position on each restart (not recreated within the same run)
    return <Tour key={`${run.mode}:${run.section}:${run.returnTo}`} steps={steps} labels={L} onEnd={onEnd} skipTo={TUTORIAL_FINISH.id} />
}
