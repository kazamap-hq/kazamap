import UseApiManager from "@_manager/api"
import { useImportLocale, useTableLocale } from "@_src/locales/helper"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ParseKzColumnComment } from "kazamap-shared/helpers/kz_comment"
import { ScenarioColumnHeaders } from "kazamap-shared/ingest/scenarios"
import { ImportSourceMetaOf } from "kazamap-shared/types/import"
import {
    type TableDetail,
    type TableMetaErrorReason,
    type TableMetaUpdate,
} from "kazamap-shared/types/tables"
import { useCallback, useMemo } from "react"

// Display names of columns and saving the display settings (PUT /tables/:uid).
// The display name is the api's display_name (kazamap alias, then kz[name] in the column comment), then the import scenario's.
// Used by grid headings, the column table of the info tab, map popups and the reference label column choice. The dialog that changes the alias is column_label_dialog.tsx

/**
 * Table detail (GET /tables/:uid). Shares the cache ['table', uid] with the table view. A 404 gives null (not found) instead of throwing.
 * Not fetched if uid is null (an open-map feature that does not come from a table)
 */
export const useTableDetail = (uid: string | null) => {
    const { Get } = UseApiManager()
    return useQuery({ ...tableDetailQuery(Get, uid ?? ""), enabled: uid !== null })
}

/** Fetches useTableDetail for several tables at once (useQueries) */
export const tableDetailQuery = (Get: ReturnType<typeof UseApiManager>["Get"], uid: string) => ({
    queryKey: ["table", uid],
    queryFn: () => Get<{ result?: boolean; rows?: TableDetail[] }, true>(
        `tables/${encodeURIComponent(uid)}`,
        undefined,
        { responseRaw: true, validateStatus: (s: number) => [200, 404].includes(s) },
    ).then(res => (res.status === 404 ? null : res.data?.rows?.[0]) ?? null),
})

/** Failure reasons shown together as errors in the request body */
const INVALID_REASONS: TableMetaErrorReason[] = [
    "invalid_body", "invalid_key_columns", "key_columns_not_view", "invalid_tags", "invalid_label", "invalid_group", "invalid_column_labels", "invalid_column_filters",
]

export type MetaMessage = { severity: "success" | "error" | "warning"; text: string }

/**
 * Saves the display settings (a partial update with only the changed items; base_updated_at is for optimistic locking).
 * On success, replaces the detail cache with the response and refetches the list and the update history. A failure is returned as the text to show (on 409, the latest is fetched again)
 */
export const useSaveTableMeta = (detail: TableDetail) => {
    const save = useSaveTableMetaOf()
    return useCallback((body: Omit<TableMetaUpdate, "base_updated_at">) => save(detail, body), [save, detail])
}

/** Shape passed when calling the target of useSaveTableMeta (display name and group from a row menu of the data list; sent with the list row's uid and updated_at) */
export const useSaveTableMetaOf = () => {
    const { info: L } = useTableLocale()
    const { Put } = UseApiManager()
    const queryClient = useQueryClient()
    return useCallback(async (detail: { uid: string, updated_at: string }, body: Omit<TableMetaUpdate, "base_updated_at">): Promise<{ ok: true } | { ok: false, message: MetaMessage }> => {
        try {
            const res = await Put<{ result?: boolean; reason?: TableMetaErrorReason; rows?: TableDetail[] }, true>(
                `tables/${encodeURIComponent(detail.uid)}`,
                { ...body, base_updated_at: detail.updated_at } satisfies TableMetaUpdate,
                { responseRaw: true, validateStatus: s => [200, 400, 403, 404, 409].includes(s) },
            )
            const next = res.data?.rows?.[0]
            if (res.status === 200 && next) {
                // Changing key_columns changes the kind of key, so drop the grid's block cache
                if (body.key_columns !== undefined) {
                    await queryClient.resetQueries({ queryKey: ["rows", detail.uid] })
                }
                void queryClient.invalidateQueries({ queryKey: ["tables"] })
                void queryClient.invalidateQueries({ queryKey: ["table", detail.uid, "history"] })
                // updated_at changes, so the info tab's draft is rebuilt by key
                queryClient.setQueryData(["table", detail.uid], next)
                return { ok: true }
            }
            const reason = res.data?.reason
            if (reason === "conflict") {
                // Fetch the latest detail (updated_at changes, and the draft is rebuilt with the latest values)
                void queryClient.invalidateQueries({ queryKey: ["table", detail.uid] })
                return { ok: false, message: { severity: "warning", text: L.errors.conflict } }
            }
            return {
                ok: false,
                message: {
                    severity: "error",
                    text: reason === "forbidden" ? L.errors.forbidden
                        : reason === "busy" ? L.errors.busy
                        : reason && INVALID_REASONS.includes(reason) ? L.errors.invalid
                        : res.status === 404 ? L.errors.not_found
                        : L.errors.save_failed,
                },
            }
        } catch (e) {
            console.error("TABLE_META_SAVE", e)
            return { ok: false, message: { severity: "error", text: L.errors.save_failed } }
        }
    }, [Put, queryClient, L])
}

/** Where a column's display name comes from (label and comment are from the api, scenario is looked up in the web UI) */
export type ColumnLabelSource = "label" | "comment" | "scenario"

export interface ColumnHeaders {
    /** Column name -> display name (only columns that have one) */
    labels: Map<string, string>
    /** Column name -> where the display name comes from */
    sources: Map<string, ColumnLabelSource>
    /** Column name -> upper heading row (the scenario's columnGroups) */
    groups: Map<string, string>
    /** Column name -> display name without the kazamap alias (kz[name] in the column comment, then the scenario). Absent if none */
    fallbacks: Map<string, string>
}

/** Looks up display names of columns (the api's display_name, then the import scenario). All empty if there is no detail */
export const useColumnHeaders = (detail: Pick<TableDetail, "columns" | "properties"> | null | undefined): ColumnHeaders => {
    const { pack_text_locale: packLocale } = useImportLocale()
    const columnsOf = detail?.columns
    const properties = detail?.properties ?? null
    return useMemo(() => {
        const columns = columnsOf ?? []
        const source = ImportSourceMetaOf(properties)
        const scenario = source ? ScenarioColumnHeaders(source.scenario, packLocale, columns.map(c => c.name)) : null
        const labels = new Map<string, string>()
        const sources = new Map<string, ColumnLabelSource>()
        const fallbacks = new Map<string, string>()
        for (const c of columns) {
            const scenarioLabel = scenario?.labels.get(c.name)
            if (c.display_name) {
                labels.set(c.name, c.display_name)
                sources.set(c.name, c.display_name_source ?? "label")
            } else if (scenarioLabel) {
                labels.set(c.name, scenarioLabel)
                sources.set(c.name, "scenario")
            }
            const fallback = ParseKzColumnComment(c.comment).name ?? scenarioLabel
            if (fallback) { fallbacks.set(c.name, fallback) }
        }
        return { labels, sources, groups: scenario?.groups ?? new Map(), fallbacks }
    }, [columnsOf, properties, packLocale])
}
