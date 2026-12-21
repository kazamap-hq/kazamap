import { AppDataContext } from "@_data/index"
import { ListAiUserKeys, type AiSecretLoader } from "@_manager/ai_user_key"
import UseApiManager from "@_manager/api"
import { useQuery } from "@tanstack/react-query"
import type { AiAccessInfo, AiUserKeySecret } from "kazamap-shared/types/ai"
import { useCallback, useContext, useMemo } from "react"
import { AI_CHAT_USER_KEYS_KEY, type AiChatTarget } from "./chat_api"

// Whether AI is available, the key that decrypts the user's own keys, and hooks for the conversation destination.
// Not a component (react-refresh). Used by the header button (main/index.tsx), the "AI key" section of My account (ai_user_key.tsx),
// the side sheet (ai_chat.tsx) and the draft for an import failure report (import/failure_ai_draft.ts).

/** GET /ai/info (decides whether My account shows the section; contains no key) */
export const useAiInfo = (enabled: boolean) => {
    const { GetFirst } = UseApiManager()
    return useQuery({
        queryKey: ["ai", "info"],
        queryFn: () => GetFirst<AiAccessInfo>("ai/info"),
        enabled,
    })
}

/** Function that fetches the decryption key (GET /ai/user_key/secret; passed to manager/ai_user_key.ts) */
export const useAiSecretLoader = (): AiSecretLoader => {
    const { GetFirst } = UseApiManager()
    return useCallback(async () => {
        const secret = await GetFirst<AiUserKeySecret>("ai/user_key/secret")
        if (!secret?.key_id || !secret.secret) { throw new Error("no secret") }
        return secret
    }, [GetFirst])
}

/**
 * Candidate destinations for the conversation: the organization key (relay), then the providers of the user's own keys registered on this device.
 * Used by the side sheet (ai_chat.tsx) and by the one-line draft for an import failure report (import/failure_ai_draft.ts)
 */
export const useAiChatTargets = (info: AiAccessInfo | null | undefined) => {
    const { state } = useContext(AppDataContext)
    const uid = state.user?.uid
    const load = useAiSecretLoader()
    const keys = useQuery({
        queryKey: [...AI_CHAT_USER_KEYS_KEY, uid],
        queryFn: () => ListAiUserKeys(uid!, load).then(r => r.entries.map(e => e.provider)),
        enabled: !!uid && !!info?.user_key.enabled,
    })
    return useMemo<AiChatTarget[]>(() => [
        ...(info?.org.enabled ? ["org" as const] : []),
        ...(info?.user_key.enabled ? keys.data ?? [] : []),
    ], [info, keys.data])
}

