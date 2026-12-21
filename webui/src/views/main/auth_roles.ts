import { getDialog } from "@_components/useDialog"
import UseApiManager from "@_manager/api"
import { useRoleLocale } from "@_src/locales/helper"
import { useQuery } from "@tanstack/react-query"
import type { AuthRoles, SetAuthRoleRequest } from "kazamap-shared/types/auth_role"
import { AiChatRunning, StashAiChatBeforeReload, StopAiChat } from "./ai/chat_api"

/** queryKey of GET /auth/roles. Refetch it when the user's own set of roles changes (user management screen). */
export const AUTH_ROLES_KEY = ["auth", "roles"]

/** Roles of the signed-in user (GET /auth/roles); null when the api returns nothing. */
export const useAuthRoles = () => {
    const { GetFirst } = UseApiManager()
    // Refetch when the user returns to the screen, so the header does not keep a stale role after an admin changed roles
    // (the global default is refetchOnWindowFocus: false)
    return useQuery({ queryKey: AUTH_ROLES_KEY, queryFn: () => GetFirst<AuthRoles>("auth/roles").then(r => r ?? null), refetchOnWindowFocus: true })
}

/**
 * Returns a function that switches the role: confirms, PUTs /auth/role and reloads the whole screen. role null returns to the default role.
 * reloadTo reopens that URL instead (the draft banner: go back to /draft/:uid, not the screen it was replaced with).
 */
export const useSwitchRole = () => {
    const L = useRoleLocale()
    const { PutFirst } = UseApiManager()
    return async (roles: AuthRoles, role: string | null, reloadTo?: string) => {
        const next = role ?? roles.default
        if (next === roles.active) { return }
        // If an AI conversation is running, cancel it and wait for the current batch of tools to finish before switching
        const text = L.switch_confirm.replace("{role}", next ?? L.none) + (AiChatRunning() ? ` ${L.switch_ai_running}` : "")
        if (!await getDialog().confirm(text, { okLabel: L.switch_ok })) { return }
        try {
            await StopAiChat()
            await PutFirst<AuthRoles>("auth/role", { role } satisfies SetAuthRoleRequest)
            // Set the on-screen conversation aside while reloading (after the reload a notice "role changed from X to Y" is shown)
            StashAiChatBeforeReload()
            if (reloadTo) {
                window.location.assign(reloadTo)
            } else {
                window.location.reload()
            }
        } catch (e) {
            console.error("[RoleSwitcher]", e)
            await getDialog().alert(L.switch_failed, { severity: "error" })
        }
    }
}
