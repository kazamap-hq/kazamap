import type { PopperPlacementType } from "@mui/material"
import type { TourImage } from "@_components/tutorial"
import type { TutorialSection } from "@_manager/tutorial"
import type TUTORIAL_EN_US from "@_src/locales/en_US/views/main/tutorial"

// Steps of the first-run tutorial. The text is in locales views/main/tutorial steps (id is the key).
// Parts to point at have data-tour="<target>". Steps whose part is not shown (empty data, the right map on a narrow screen, only one basemap, etc.) are skipped by Tour.
// Flow: overall (welcome -> product purpose -> left rail) -> whether to look at the current tab -> current tab -> header parts -> "Look here to see it again".
// Other tabs show their steps the first time they are opened. When reviewed from the account menu, it asks at the end whether to look at the other tabs too

/** Inputs for deciding whether to show a step (permissions, settings) */
export type TutorialContext = {
    sqlEnabled: boolean
    aiAvailable: boolean
    isAdmin: boolean
}

export type TutorialStepId = keyof typeof TUTORIAL_EN_US["steps"]

export type TutorialStepDef = {
    id: TutorialStepId
    target?: string
    placement?: PopperPlacementType
    when?: (ctx: TutorialContext) => boolean
    /** Time to wait for the part to appear (ms). If absent, the Tour default (1 second) */
    wait?: number
}

// Illustrations: assets/tutorial/tutorial-<step id>.(webp|svg). Steps without one are shown without a picture
const TUTORIAL_IMAGE_FILES = import.meta.glob<string>(["../../../assets/tutorial/tutorial-*.{webp,svg}", "!**/tutorial-character.*"], { eager: true, query: "?url", import: "default" })

/**
 * Illustration of a step. Steps that do not point at a part (the center card) and the first step of a tab (points at the whole left pane) are large; steps pointing at other parts are small.
 * Same as the large/small split in the request list
 */
export const TutorialImageOf = (id: string, target?: string): TourImage | undefined => {
    const src = TUTORIAL_IMAGE_FILES[`../../../assets/tutorial/tutorial-${id}.webp`] ?? TUTORIAL_IMAGE_FILES[`../../../assets/tutorial/tutorial-${id}.svg`]
    return src ? { src, size: !target || target === "pane" ? "large" : "small" } : undefined
}

/** Time to wait for parts that load slowly and for steps right after moving screens */
export const TUTORIAL_SLOW_WAIT = 3000

/** Overall explanation (same on every tab; the screen does not move) */
export const TUTORIAL_INTRO: readonly TutorialStepDef[] = [
    { id: "welcome" },
    { id: "about" },
    { id: "rail", target: "rail", placement: "right" },
]

/** Explanation per tab. The first step is what the tab means (points at the left pane). "New table" (5) and "Export" (15) in the table are not placed */
export const TUTORIAL_SECTIONS: Record<TutorialSection, { route: "/tables" | "/layers" | "/map" | "/sql", steps: readonly TutorialStepDef[], when?: (ctx: TutorialContext) => boolean }> = {
    data: {
        route: "/tables",
        steps: [
            { id: "data", target: "pane", placement: "right" },
            { id: "scan", target: "data.scan", placement: "bottom" },
            { id: "import", target: "data.import", placement: "bottom" },
            { id: "filter", target: "data.filter", placement: "bottom" },
            { id: "preview", target: "preview", placement: "left" },
        ],
    },
    layers: {
        route: "/layers",
        steps: [
            { id: "layers", target: "pane", placement: "right" },
        ],
    },
    map: {
        route: "/map",
        steps: [
            { id: "map", target: "pane", placement: "right" },
            { id: "new_map", target: "map.new", placement: "bottom" },
            { id: "map_scope", target: "map.scope", placement: "bottom" },
            { id: "basemap", target: "map.basemap", placement: "left" },
        ],
    },
    sql: {
        route: "/sql",
        when: ctx => ctx.sqlEnabled,
        steps: [
            { id: "sql", target: "sql.toolbar", placement: "bottom", wait: TUTORIAL_SLOW_WAIT },
        ],
    },
}

/** Order of the rail (the order toured when "look at the other tabs too" in a review) */
export const TUTORIAL_SECTION_ORDER: readonly TutorialSection[] = ["data", "layers", "map", "sql"]

/** Header parts. Shown on every tab */
export const TUTORIAL_HEADER: readonly TutorialStepDef[] = [
    { id: "ai", target: "header.ai", placement: "bottom", when: ctx => ctx.aiAvailable },
    { id: "language", target: "header.language", placement: "bottom" },
]

/** End: "Look here to see it again" from the account icon (also shown at the end after skip or Esc) */
export const TUTORIAL_FINISH: TutorialStepDef = { id: "finish", target: "header.account", placement: "bottom-end" }

/** Screens and tabs where it starts automatically (the entry screen only; it does not start from a shared link or in the middle of an import) */
export const TUTORIAL_SECTION_OF_ROUTE: Readonly<Record<string, TutorialSection>> = {
    "/tables": "data",
    "/layers": "layers",
    "/map": "map",
    "/sql": "sql",
}
