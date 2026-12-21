import { StartTutorial } from "@_manager/tutorial"
import { useRouter } from "@tanstack/react-router"
import { useCallback } from "react"
import { TUTORIAL_SECTION_OF_ROUTE } from "./steps"

/** "Tutorial" in the account menu: overall -> current tab -> header -> end -> whether to look at the other tabs too */
export const useStartTutorial = () => {
    const router = useRouter()
    return useCallback(() => {
        const routeId = router.state.matches.at(-1)?.routeId
        StartTutorial({ mode: "replay", section: (routeId && TUTORIAL_SECTION_OF_ROUTE[routeId]) || null, returnTo: router.state.location.href })
    }, [router])
}
