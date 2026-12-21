import UseApiManager from "@_manager/api"
import { isAxiosError } from "axios"
import { useCallback } from "react"

/** api response envelope (ResponseJson / ResponseApiError). Read with responseRaw because the failure reason maps to screen messages */
interface Envelope<T> {
    result?: boolean
    rows?: T[]
    reason?: string
}

export type UsersCallResult<T> = { ok: true, data: T } | { ok: false, reason: string }

/** Calls to /users (admin only; api service/users.ts). Returns only success and reason (exceptions become system_error) */
export const useUsersApi = () => {
    const { Post, Put, Delete } = UseApiManager()
    return useCallback(async <T = unknown>(method: "post" | "put" | "delete", path: string, data?: unknown): Promise<UsersCallResult<T>> => {
        try {
            const res = method === "post"
                ? await Post<Envelope<T>, true>(path, data, { responseRaw: true })
                : method === "put"
                    ? await Put<Envelope<T>, true>(path, data, { responseRaw: true })
                    : await Delete<Envelope<T>, true>(path, data, { responseRaw: true })
            if (!res.data?.result) { return { ok: false, reason: res.data?.reason ?? "system_error" } }
            return { ok: true, data: res.data.rows?.[0] as T }
        } catch (e) {
            // Show the reason even for non-2xx (403 cannot_disable_self / local_admin_not_disablable from PUT /users/:uid/disabled)
            const reason = isAxiosError<Envelope<T>>(e) ? e.response?.data?.reason : undefined
            if (reason) { return { ok: false, reason } }
            console.error("[Users]", path, e)
            return { ok: false, reason: "system_error" }
        }
    }, [Post, Put, Delete])
}

export const FormatDateTime = (iso: string): string =>
    new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })
