import UseApiManager from "@_manager/api"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect } from "react"
import type {
    AiDraft, AiDraftExecutedRequest, AiDraftListItem, AiDraftShareBody, AiDraftShareResult, AiDraftSqlBody, AiDraftSqlResult, AiDraftStyleResult, AiDraftSummary,
} from "kazamap-shared/types/ai"
import type { KazaLayer } from "kazamap-shared/style"
import type { CreateTablePlanInput } from "../import/create_table"

// Reading the body of an AI-made draft (ai_draft.tsx), the list of drafts waiting, and the APIs that mark a draft executed or discard it

/** Key of the list of waiting drafts (GET /ai/drafts). The chat invalidates it after a draft tool runs */
export const AI_DRAFTS_KEY = ["ai", "drafts"]

/**
 * The user's drafts that have not been run yet. Drafts are usually made outside this screen (an AI connected with MCP), so the list is read again
 * whenever the window gets the focus. A failure only means that no notice is shown.
 */
export const useAiDrafts = () => {
    const { GetRows } = UseApiManager()
    const query = useQuery({ queryKey: AI_DRAFTS_KEY, queryFn: () => GetRows<AiDraftListItem>("ai/drafts"), staleTime: 0 })
    const { refetch } = query
    useEffect(() => {
        // refetchOnWindowFocus only looks at the visibility, which does not change when coming back from another app beside the browser
        const onFocus = () => void refetch()
        window.addEventListener("focus", onFocus)
        return () => window.removeEventListener("focus", onFocus)
    }, [refetch])
    return query.data ?? []
}

/** Discards a draft (DELETE /ai/drafts/:uid). true also when it was already gone */
export const useDiscardAiDraft = () => {
    const { Delete } = UseApiManager()
    const queryClient = useQueryClient()
    return async (uid: string): Promise<boolean> => {
        try {
            await Delete<unknown, true>(`ai/drafts/${encodeURIComponent(uid)}`, undefined, { responseRaw: true, validateStatus: s => [200, 404].includes(s) })
            return true
        } catch (e) {
            console.error("[AI_DRAFT]", "discard failed", e)
            return false
        } finally {
            void queryClient.invalidateQueries({ queryKey: AI_DRAFTS_KEY })
        }
    }
}

/** Body of a sql draft (null if the shape is wrong) */
export const SqlDraftBody = (d: AiDraft): AiDraftSqlBody | null => {
    const b = d.body as Partial<AiDraftSqlBody>
    if (typeof b.sql !== "string") { return null }
    const path = Array.isArray(b.search_path) && b.search_path.every(s => typeof s === "string") ? b.search_path : undefined
    return { sql: b.sql, ...(path?.length ? { search_path: path } : {}) }
}

/**
 * Body of a style draft: layer uid, the version at the time it was stored, and sublayers (normalized to kazamap format by the api). null if the shape is wrong.
 * The contents of the sublayers are checked by the drawer's validation (ValidateLayers) and the save api
 */
export const StyleDraftBody = (d: AiDraft): { layerUid: string, mapUid: string | null, baseUpdatedAt: string, layers: KazaLayer[] } | null => {
    if (d.kind !== "style") { return null }
    const b = d.body as { layer_uid?: unknown, map_uid?: unknown, base_updated_at?: unknown, style?: { type?: unknown, style?: { layers?: unknown } } }
    const layers = b.style?.type === "kazamap" ? b.style.style?.layers : undefined
    if (typeof b.layer_uid !== "string" || !b.layer_uid || typeof b.base_updated_at !== "string" || !Array.isArray(layers) || !layers.length) { return null }
    // With map_uid it is a map-specific style. base_updated_at is the map's version
    const mapUid = typeof b.map_uid === "string" && b.map_uid ? b.map_uid : null
    return { layerUid: b.layer_uid, mapUid, baseUpdatedAt: b.base_updated_at, layers: layers as KazaLayer[] }
}

/**
 * Body of a share draft. null if the shape is wrong. A proposed change to the current sharing, applied by the share dialog.
 * Whether the other party exists and whether the sharing may be changed are checked by the save api (PUT .../share)
 */
export const ShareDraftBody = (d: AiDraft): AiDraftShareBody | null => {
    if (d.kind !== "share") { return null }
    const b = d.body as Partial<AiDraftShareBody>
    if (!["map", "layer"].includes(b.target as string) || typeof b.uid !== "string" || !b.uid) { return null }
    const users = Array.isArray(b.add_users) ? b.add_users.filter(u => u && typeof u.user_uid === "string" && ["view", "edit"].includes(u.access)) : []
    const removed = Array.isArray(b.remove_users) ? b.remove_users.filter((u): u is string => typeof u === "string") : []
    return {
        target: b.target!,
        uid: b.uid,
        ...(["none", "view", "edit"].includes(b.all as string) ? { all: b.all } : {}),
        ...(typeof b.all_hide_sql === "boolean" ? { all_hide_sql: b.all_hide_sql } : {}),
        ...(users.length ? { add_users: users.map(u => ({ ...u, name: typeof u.name === "string" ? u.name : u.user_uid, email: typeof u.email === "string" ? u.email : null })) } : {}),
        ...(removed.length ? { remove_users: removed } : {}),
        ...(["enable", "regenerate", "disable"].includes(b.public_link as string) ? { public_link: b.public_link } : {}),
    }
}

/**
 * Plan of an import draft that creates an empty table (draft_create_table). null for other imports and wrong shapes.
 * The screen it opens in (ParseImportPlan) and the api it is sent to check the contents
 */
export const CreateTableDraftPlan = (d: AiDraft): CreateTablePlanInput | null => {
    if (d.kind !== "import") { return null }
    const plan = (d.body as { plan?: unknown }).plan
    return plan && typeof plan === "object" && (plan as { kind?: unknown }).kind === "create" ? plan as CreateTablePlanInput : null
}

/**
 * Import drafts that flow into the import screen (draft_import, draft_schedule_import; Plan with kind: table).
 * false for create (empty table), raster, split Plans and wrong shapes. The import screen (ParseImportPlan) and the api it is sent to check the contents
 */
export const IsTableImportDraft = (d: AiDraft): boolean => {
    if (d.kind !== "import") { return false }
    const plan = (d.body as { plan?: unknown }).plan
    return !!plan && typeof plan === "object" && (plan as { kind?: unknown }).kind === "table"
}

/** Marks the draft after it was run on the screen (POST /ai/drafts/:uid/executed). Returns the new summary, or null on failure (the run itself is done) */
export const useMarkAiDraftExecuted = () => {
    const { PostFirst } = UseApiManager()
    const queryClient = useQueryClient()
    return async (uid: string, result: AiDraftSqlResult | AiDraftStyleResult | AiDraftShareResult | { import_id: string, table_uid?: string }): Promise<AiDraftSummary | null> => {
        try {
            return await PostFirst<AiDraftSummary>(`ai/drafts/${encodeURIComponent(uid)}/executed`, { result: { ...result } } satisfies AiDraftExecutedRequest) ?? null
        } catch (e) {
            console.error("[AI_DRAFT]", "mark executed failed", e)
            return null
        } finally {
            void queryClient.invalidateQueries({ queryKey: AI_DRAFTS_KEY })
        }
    }
}
