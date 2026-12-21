import UseApiManager, { API_BASE_URL } from "@_manager/api"
import { useQuery } from "@tanstack/react-query"
import type { AxiosError } from "axios"
import type { ApiKeyItem, CreateApiKeyRequest, CreateApiKeyResult } from "kazamap-shared/types/api_keys"
import { useCallback } from "react"

// API key calls, shared by the screen (./index.tsx) and the seed cURL example.

/** Environment variable name referenced in cURL (the secret is not embedded in the command) */
export const API_KEY_ENV = "KAZAMAP_API_KEY"

export type ApiKeysCallResult<T> = { ok: true, data: T } | { ok: false, reason: string }

/** Picks the reason from a failure (axios throws on 4xx). system_error when there is none */
export const ReasonOf = (e: unknown): string =>
    ((e as AxiosError<{ reason?: string }>)?.response?.data?.reason) ?? "system_error"

/** Lists keys. Without userUid, your own (other users' keys are admin only: GET /auth/api_keys?user=) */
export const useApiKeys = (enabled = true, userUid?: string) => {
    const { GetRows } = UseApiManager()
    return useQuery({
        queryKey: ["auth", "api_keys", userUid ?? null],
        queryFn: () => GetRows<ApiKeyItem>("auth/api_keys", userUid ? { user: userUid } : undefined),
        enabled,
    })
}

/** Issues a key for yourself (POST /auth/api_key). The raw key is only in the result's key */
export const useCreateApiKey = () => {
    const { PostFirst } = UseApiManager()
    return useCallback(async (body: CreateApiKeyRequest): Promise<ApiKeysCallResult<CreateApiKeyResult>> => {
        try {
            const res = await PostFirst<CreateApiKeyResult>("auth/api_key", body)
            return res ? { ok: true, data: res } : { ok: false, reason: "system_error" }
        } catch (e) {
            console.error("[ApiKeys]", "create", e)
            return { ok: false, reason: ReasonOf(e) }
        }
    }, [PostFirst])
}

/** cURL example (the key is an environment variable reference; the api URL comes from this page's origin) */
export const ApiKeyCurlExample = (path = "auth/me") =>
    `curl -H "Authorization: Bearer $${API_KEY_ENV}" ${window.location.origin}${API_BASE_URL}/${path}`
