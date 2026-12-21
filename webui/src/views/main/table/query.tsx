import UseApiManager from "@_manager/api"
import { AppDataContext } from "@_data/index"
import { getDialog } from "@_components/useDialog"
import { CodeEditor, type CodeEditorApi, type CodeEditorMarker } from "@_components/code_editor"
import type { SqlCompletionSource } from "@_components/sql_completion.types"
import { useDataExportLocale, useLocaleKey, useMainLocale, useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert,
    Box,
    Button,
    Chip,
    CircularProgress,
    IconButton,
    MenuItem,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
} from "@mui/material"
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import type { Layer, LayerOrigin } from "kazamap-shared/types/layers"
import type {
    QueryErrorDetail, QueryErrorReason, QueryRunResult, QuerySettings, QuerySort, QueryWriteResult,
} from "kazamap-shared/types/queries"
import { QUERY_PAGE_SIZE } from "kazamap-shared/types/queries"
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels"
import _ from "ansuko"
import { LayerSaveDialog, type OpenMapTarget } from "../layer/save"
import { DataExportDialog, type DataExportTarget } from "../data/export"
import { useLayers, useMapColors } from "../map/utils"
import { QueryGrid } from "../query/grid"
import {
    IsSameQueryLayer, IsWriteResult, type QueryResultState, type QueryRun, WriteCommandOf, clampLimit, geometryColumns, mergePages, nextOffset, queryStyle,
    saveQueryState, toWriteRunResult, useQueryCatalog, useQuerySchemas,
} from "../query/state"
import { RiskySchemaNames, SearchPathSelect } from "../query/search_path_select"
import { TableExplorer } from "./explorer"
import { useQueryMemo } from "../query/memo"
import { InsertIntoTextarea, type QueryInsertTarget, useRegisterQueryEditor } from "../query/editor_target"
import { Paren } from "@_locales/punct"
import { useAuthRoles } from "../auth_roles"

// Query tab. Writes SQL in Monaco, fetches up to the row limit with POST /queries/run, and shows the result in the grid and on the map.
// The loading mode can be switched between all at once (default) and 100 rows at a time (lazy load: useInfiniteQuery fetches the next page when scrolling near the end; sorting is done on the server).
// Lazy mode does not materialize the result, so each page reruns the whole query with OFFSET.
// Results are not kept on the server. The last state (SQL, row limit, geometry column, a small result) is saved per table in localStorage (query_state.ts).
// The result state (also used by the map) is owned by TableView; this file owns the editor and the run and save operations.
// Writes: when a user who can write (sql_write.allowed of GET /queries/settings) runs something other than SELECT, it asks for confirmation and is sent once, all at once.
// If the response is a write (QueryWriteResult), the result area shows the command, the row count and the RETURNING rows (no map, lazy load or sorting).
// The result of a write is not kept in the last state (so that reopening and rerunning does not run the write twice).
// What depends on the table (the initial SQL, react-query keys, localStorage keys and the table_uid when saving) is passed from outside as scope
// (the query tab uses scope = the table; the SQL panel in the rail, sql_panel.tsx, uses scope = "sql_panel").

/**
 * When placed in a dialog (editing a layer's SQL, layer/sql_dialog.tsx). It does not write the last state to localStorage, and
 * receives from outside the orientation and contents of the result area (wrapped in tabs) and a button that replaces the toolbar's Save as layer
 */
export interface QueryPanelEmbed {
    /** Puts the result area to the right (horizontal) or below (vertical) */
    orientation: "horizontal" | "vertical"
    /** Hides the result area (editor only) */
    hidden: boolean
    /** Contents of the result area. data is the result grid and the export bar */
    renderResult: (data: ReactNode) => ReactNode
    /** Replaces the toolbar's Save as layer */
    save: ReactNode
    /** When the editor's SQL or search_path changes (used for the confirmation before closing) */
    onSqlChange: (sql: string, searchPath: string[] | null) => void
}

/** Where QueryPanel is placed */
export interface QueryScope {
    /** Key for react-query and localStorage (the table uid, or "sql_panel") */
    key: string
    /** Initial SQL of the editor (the previous state if there is one) */
    initialSql: string
    /** Table recorded when saving a layer (null for the SQL panel) */
    tableUid: string | null
    /** Where it was made from (properties.source of map_layers) */
    origin: LayerOrigin
}

interface QueryError {
    reason: QueryErrorReason | "load_failed"
    message?: string
    detail?: QueryErrorDetail
    /** SQL that failed (marks the position only while the editor's SQL is the same) */
    sql: string
}

type RunResponse = { rows?: (QueryRunResult | QueryWriteResult)[], reason?: QueryErrorReason, message?: string, detail?: QueryErrorDetail }

/** Run of lazy load (it is the key of useInfiniteQuery). seed: the already loaded rows restored on reopening */
interface LazyRun {
    run: QueryRun
    runId: number
    seed: QueryRunResult | null
}

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
    },
    toolbar: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "0.5rem",
        padding: "0.25rem 0.5rem",
        minHeight: "36px",
    },
    status: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.5rem",
        marginInlineStart: "auto",
    },
    panel: {
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        height: "100%",
    },
    editor: {
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
    },
    editorBar: {
        display: "flex",
        alignItems: "center",
        gap: "0.125rem",
        padding: "0 0.25rem",
        minHeight: "30px",
        flexShrink: 0,
    },
    memo: {
        flex: 1,
        minHeight: 0,
        width: "100%",
        resize: "none",
        border: "none",
        outline: "none",
        padding: "0.5rem",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: "0.8125rem",
        background: "transparent",
        color: "inherit",
    },
    resultBar: {
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-end",
        padding: "0 0.25rem",
        minHeight: "30px",
        flexShrink: 0,
    },
    empty: {
        padding: "1.5rem",
        textAlign: "center",
    },
    dialogForm: {
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        paddingTop: "0.5rem",
    },
} satisfies StyleSet

/** Position (in code points, 1-based) -> line and column */
const lineCol = (sql: string, position: number) => {
    const before = Array.from(sql).slice(0, position - 1).join("")
    const lines = before.split("\n")
    return { line: lines.length, col: Array.from(lines.at(-1) ?? "").length + 1 }
}

export const QueryPanel = ({
    scope, settings, active, initialLimit, initialLazy, initialSearchPath, pendingRerun, result, onResult, geom, onGeomChange, selectedRow, onSelectRow, onHoverRow, editTarget = null, onLayerSaved, openMap, resetTo, embed,
}: {
    scope: QueryScope
    settings: QuerySettings
    /** Whether the tab is shown (if the saved result was large and not kept, it is rerun when first shown) */
    active: boolean
    initialLimit: number
    initialLazy: boolean
    /** search_path of the editor (from the last state, or of the layer being edited; null is the connection's default) */
    initialSearchPath: string[] | null
    /** Condition to rerun on reopening (the result was too large to save; lazy mode starts from the first page) */
    pendingRerun: QueryRun | null
    result: QueryResultState | null
    onResult: (r: QueryResultState) => void
    geom: number | null
    onGeomChange: (i: number | null) => void
    /** Selected row (position in the result; shared with the map). onSelectRow: changed by a click on a grid row and Esc */
    selectedRow: number | null
    onSelectRow?: (i: number | null) => void
    onHoverRow: (i: number | null, column?: number | null) => void
    /**
     * The layer being edited (Edit SQL of the SQL panel). Makes the default of saving Update existing (this layer) and
     * chooses this layer's geometry column. If the SQL that was run equals this layer's SQL, the result is drawn with this layer (its saved style)
     */
    editTarget?: Layer | null
    /** When saved as a layer */
    onLayerSaved?: (layer: Layer) => void
    /** The map a newly saved layer is added to (the table view and the SQL panel; the save dialog shows a checkbox) */
    openMap?: OpenMapTarget
    /**
     * SQL and search_path restored by Reset at the right end of the toolbar (the query tab uses the table's initial SQL, the SQL panel the saved layer's SQL).
     * Not shown if null or omitted. It only swaps the editor's value, so undo (Ctrl / Cmd + Z) brings it back
     */
    resetTo?: { sql: string, searchPath: string[] | null, hint: string } | null
    /** Placed in a dialog (QueryPanelEmbed) */
    embed?: QueryPanelEmbed
}) => {
    const { query: L } = useTableLocale()
    const { layer_save: LS } = useMainLocale()
    const { Post } = UseApiManager()
    const queryClient = useQueryClient()
    const colors = useMapColors()
    const [sql, setSql] = useState(scope.initialSql)
    const [limit, setLimit] = useState(initialLimit)
    const [limitText, setLimitText] = useState(String(initialLimit))
    const [lazy, setLazy] = useState(initialLazy)
    const [searchPath, setSearchPath] = useState(initialSearchPath)
    const [running, setRunning] = useState(false)
    const [error, setError] = useState<QueryError | null>(null)
    const [saveOpen, setSaveOpen] = useState(false)
    const layers = useLayers(saveOpen)
    const [savedMessage, setSavedMessage] = useState<string | null>(null)
    // Table explorer (explorer.tsx). A double-clicked name is appended to the end of the SQL (with a space if there is no gap)
    const [explorerOpen, setExplorerOpen] = useState(false)
    // Memo area at the right of the editor (not run; not shown in the dialog)
    const memo = useQueryMemo()
    const memoShown = memo.open && !embed
    // Handle to operate the editor from outside (the toolbar's formatting). While shown, it is also the destination of Insert into query from the result map
    const [editorApi, setEditorApi] = useState<CodeEditorApi | null>(null)
    // Insert into query goes to whichever of the editor and the memo area had the cursor last (focus is already gone when the map is pressed, so it is decided by last)
    const memoRef = useRef<HTMLTextAreaElement>(null)
    const [lastFocus, setLastFocus] = useState<"query" | "memo">("query")
    const insertTo = memoShown && lastFocus === "memo" ? "memo" : "query"
    const setMemoText = memo.setText
    const insertTarget = useMemo<QueryInsertTarget | null>(() => {
        if (insertTo === "memo") {
            return { to: "memo", insert: text => { if (memoRef.current) { InsertIntoTextarea(memoRef.current, text, setMemoText) } } }
        }
        return editorApi ? { to: "query", insert: editorApi.insert } : null
    }, [insertTo, editorApi, setMemoText])
    const appendSql = (text: string) => setSql(s => !s || /\s$/.test(s) ? s + text : `${s} ${text}`)

    // The warning that the connection role is a superuser is only for admins (ordinary users cannot fix it, so it is not shown)
    const { state: appState } = useContext(AppDataContext)
    const showSuperuserWarning = settings.connection_superuser && appState.user?.role === "admin"

    const blocked = settings.sql_mode === "strict" && !settings.role_configured
    useRegisterQueryEditor(insertTarget, active && !blocked)
    // Whether the current role is just missing (choosing one makes it usable), or there is a role but no connection info (the administrator's setting). Split the same way as the api's reasons (role_required / sql_role_not_configured).
    // No guidance until it is read (otherwise, while reading, even a user who just has no role briefly saw the role_not_configured message)
    const authRolesQuery = useAuthRoles()
    const authRoles = authRolesQuery.data
    const roleMissing = blocked && !!authRoles && authRoles.active === null
    const schemas = useQuerySchemas(settings.enabled && !blocked)
    const riskySchemas = RiskySchemaNames(searchPath, schemas.data)
    // Completion candidates. Unqualified names are resolved with the chosen search_path (the connection's default if null)
    const catalog = useQueryCatalog(settings.enabled && !blocked)
    const { data: { table_types: tableTypes } } = useMainLocale()
    const localeKey = useLocaleKey()
    const sqlCompletion = useMemo<SqlCompletionSource | null>(() => catalog.data ? {
        catalog: catalog.data,
        searchPath: searchPath ?? schemas.data?.default_search_path ?? [],
        // Only the language part is passed for the manual's language (PostgisManualUrl decides whether it is translated; English if not)
        locale: localeKey.split("_")[0],
        labels: { ...L.completion, tableTypes },
    } : null, [catalog.data, searchPath, schemas.data, localeKey, L.completion, tableTypes])

    /** Picks the geometry column of a new result again (kept if the column chosen before is still geometry; if a layer is being edited, look for that layer's column name first) */
    const pickGeom = (data: QueryRunResult) => {
        const geoms = geometryColumns(data.columns)
        if (geom === null || !geoms.includes(geom)) {
            onGeomChange(geoms.find(i => editTarget && data.columns[i].name === editTarget.geom_column) ?? geoms[0] ?? null)
        }
    }
    /** If the SQL that was run (and search_path) equals the layer being edited, the result is that layer (same idea as useRestoreSavedLayer) */
    const savedFor = (q: QueryRun): Layer | null => IsSameQueryLayer(editTarget, q) ? editTarget : null

    /** POST /queries/run. It reads reason / detail from the body of 4xx and 5xx (504 statement_timeout), so it does not throw */
    const postRun = async (body: Record<string, unknown>): Promise<QueryRunResult | QueryWriteResult | Omit<QueryError, "sql">> => {
        try {
            const res = await Post<RunResponse, true>("queries/run", body, { responseRaw: true, validateStatus: () => true })
            const data = res.status === 200 ? res.data?.rows?.[0] : undefined
            return data ?? { reason: res.data?.reason ?? "load_failed", message: res.data?.message, detail: res.data?.detail }
        } catch (e) {
            console.error("[TABLE_QUERY]", "run failed", e)
            return { reason: "load_failed" }
        }
    }
    const isResult = (r: QueryRunResult | QueryWriteResult | Omit<QueryError, "sql">): r is QueryRunResult | QueryWriteResult => "rows" in r

    /**
     * Checks only the syntax first (POST /queries/parse). Returns the same shape of error as POST /queries/run if it is wrong, otherwise null.
     * If it cannot be reached or fails otherwise, null (go on to the confirmation and leave the decision to the run)
     */
    const syntaxError = async (sql: string): Promise<Omit<QueryError, "sql"> | null> => {
        try {
            const res = await Post<{ reason?: string, message?: string, detail?: QueryError["detail"] }, true>(
                "queries/parse", { sql }, { responseRaw: true, validateStatus: () => true },
            )
            return res.status === 400 && res.data?.reason === "query_error" ? { reason: "query_error", message: res.data.message, detail: res.data.detail } : null
        } catch (e) {
            console.warn("[TABLE_QUERY]", "parse failed", e)
            return null
        }
    }

    /** Shows the result of a write. After a scan that follows DDL and the like, rereads the table list (and completion candidates) */
    const applyWrite = (q: QueryRun, w: QueryWriteResult) => {
        const data = toWriteRunResult(w)
        onResult({ ran: { ...q, lazy: false, sort: null }, data, runId: Date.now(), saved: null, partial: false, write: { command: w.command, row_count: w.row_count, rescanned: w.rescanned, effect: w.effect } })
        pickGeom(data)
        if (w.rescanned) { void queryClient.invalidateQueries({ queryKey: ["tables"] }) }
    }

    // ---- lazy load: 100 rows at a time. The key is per run and per sort ----
    // On reopening, the restored rows are the first page and reading continues from there (joined results have no "more" in truncated_by, so they are restored as partial)
    const [lazyRun, setLazyRun] = useState<LazyRun | null>(() => result?.ran.lazy
        ? { run: result.ran, runId: result.runId, seed: result.partial ? { ...result.data, truncated_by: "limit" } : result.data }
        : null)
    const pages = useInfiniteQuery<QueryRunResult, Omit<QueryError, "sql">>({
        queryKey: ["queries", "run", scope.key, lazyRun?.runId, lazyRun?.run.sort],
        enabled: !!lazyRun,
        initialPageParam: 0,
        queryFn: async ({ pageParam }) => {
            const r = await postRun({
                sql: lazyRun!.run.sql, limit: QUERY_PAGE_SIZE, offset: pageParam, sort: lazyRun!.run.sort, search_path: lazyRun!.run.searchPath,
            })
            if (!isResult(r)) { throw r }
            // A write that the pre-check missed (a statement the api judged to be a write). It ran once and is already committed, so later pages and sorting do not run it again
            if (IsWriteResult(r)) {
                applyWrite(lazyRun!.run, r)
                setLazyRun(null)
                return toWriteRunResult(r)
            }
            return r
        },
        getNextPageParam: (_last, all) => nextOffset(all, lazyRun?.run.limit ?? 0),
        initialData: lazyRun?.seed ? { pages: [lazyRun.seed], pageParams: [0] } : undefined,
        staleTime: Infinity,
        retry: false,
        refetchOnWindowFocus: false,
    })
    const busy = running || pages.isFetching
    // Joins the loaded pages into the result (when only more pages were loaded, runId does not change = the map's extent is not fitted again)
    const resultRef = useRef(result)
    useEffect(() => { resultRef.current = result }, [result])
    const pagesData = pages.data
    const hasMore = pages.hasNextPage
    useEffect(() => {
        if (!lazyRun || !pagesData?.pages.length) { return }
        if (pagesData.pages.length === 1 && pagesData.pages[0] === lazyRun.seed) { return }
        const prev = resultRef.current
        const data = mergePages(pagesData.pages, lazyRun.run.limit)
        onResult({ ran: lazyRun.run, data, runId: lazyRun.runId, saved: prev?.runId === lazyRun.runId ? prev.saved : savedFor(lazyRun.run), partial: hasMore })
        if (prev?.runId !== lazyRun.runId) { pickGeom(data) }
        // onResult / pickGeom are functions recreated on every render. Only when pages increase
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pagesData, hasMore, lazyRun])
    const { fetchNextPage, isFetchingNextPage } = pages
    const loadedRows = pagesData?.pages.reduce((n, p) => n + p.rows.length, 0) ?? 0
    // shown: the number of rows shown in the grid. Right after a page arrives, it is not yet reflected in the result (TableView's state) and still has the previous count,
    // which would be judged "near the end", so the next page is not read until it catches up (otherwise one scroll reads two pages)
    const loadMore = useCallback((shown: number) => {
        if (hasMore && !isFetchingNextPage && shown >= Math.min(loadedRows, lazyRun?.run.limit ?? 0)) { void fetchNextPage() }
    }, [hasMore, isFetchingNextPage, fetchNextPage, loadedRows, lazyRun])
    const changeSort = (sort: QuerySort | null) => {
        if (!lazyRun) { return }
        setLazyRun({ run: { ...lazyRun.run, sort }, runId: lazyRun.runId, seed: null })
    }

    const run = async (q: QueryRun) => {
        if (busy || blocked) { return }
        // A write is sent once, all at once, after confirmation (the check is for display; the api decides whether it can be written)
        const command = settings.sql_write.allowed ? WriteCommandOf(q.sql) : null
        if (command) {
            // For a syntax error, tell the user at once without a confirmation (PG rejects it at the parse step even if run, so the confirmation would be wasted)
            setError(null)
            setRunning(true)
            const syntax = await syntaxError(q.sql).finally(() => setRunning(false))
            if (syntax) {
                setError({ ...syntax, sql: q.sql })
                return
            }
            const ok = await getDialog().confirm(L.write.confirm.replace("{command}", command), {
                title: L.write.confirm_title, okLabel: L.write.confirm_ok, okProps: { color: "error", variant: "contained" },
            })
            if (!ok) { return }
            q = { ...q, lazy: false, sort: null }
        }
        setError(null)
        setSavedMessage(null)
        if (q.lazy) {
            setLazyRun({ run: q, runId: Date.now(), seed: null })
            return
        }
        setLazyRun(null)
        setRunning(true)
        try {
            const r = await postRun({ sql: q.sql, limit: q.limit, search_path: q.searchPath })
            if (IsWriteResult(r)) {
                applyWrite(q, r)
                return
            }
            if (isResult(r)) {
                onResult({ ran: q, data: r, runId: Date.now(), saved: savedFor(q), partial: false })
                pickGeom(r)
                return
            }
            setError({ ...r, sql: q.sql })
        } finally {
            setRunning(false)
        }
    }
    const runCurrent = () => void run({ sql, limit, lazy, sort: null, searchPath })

    // If the previous result was large and not saved, rerun when the tab is first shown
    const rerunDone = useRef(false)
    useEffect(() => {
        if (!active || rerunDone.current || !pendingRerun) { return }
        rerunDone.current = true
        void run(pendingRerun)
        // run is a function recreated on every render. It happens only once when first shown, so it is not in the dependencies
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active, pendingRerun])

    // The dialog is told the SQL for the confirmation before closing
    const onSqlChange = embed?.onSqlChange
    useEffect(() => { onSqlChange?.(sql, searchPath) }, [onSqlChange, sql, searchPath])

    // Saves the last state. To avoid converting a large result to JSON on every keystroke, it waits a little and writes in one go (the dialog does not write)
    const persist = !embed
    useEffect(() => {
        if (!persist) { return }
        const t = setTimeout(() => saveQueryState(scope.key, {
            sql, limit, lazy, searchPath, geom, ran: result ? (result.write ? null : result.ran) : pendingRerun, data: result && !result.write ? result.data : null,
            partial: result?.partial ?? false, saved: result?.saved?.uid ?? null,
        }), 500)
        return () => clearTimeout(t)
    }, [persist, scope.key, sql, limit, lazy, searchPath, geom, result, pendingRerun])

    const commitLimit = () => {
        const n = clampLimit(Number(limitText))
        setLimit(n)
        setLimitText(String(n))
    }

    const data = result?.data ?? null
    const geoms = data ? geometryColumns(data.columns) : []

    // Data export: the SQL that was run, whole, without cutting at the screen's limit. The result of a write is not shown.
    // The chosen geometry column comes first (sent by name)
    const LX = useDataExportLocale()
    const [exportTarget, setExportTarget] = useState<DataExportTarget | null>(null)
    const exportable = appState.user?.canDataExport === true && !!result && !result.write && !!data
    const openExport = () => {
        if (!result || !data) { return }
        const names = (geom !== null && geoms.includes(geom) ? [geom, ...geoms.filter(i => i !== geom)] : geoms).map(i => data.columns[i].name)
        setExportTarget({
            source: { kind: "query", sql: result.ran.sql, ...(result.ran.searchPath ? { search_path: result.ran.searchPath } : {}) },
            name: LX.query_name,
            tableUid: scope.tableUid,
            geometryColumns: [...new Set(names)],
        })
    }
    // Error from fetching a lazy page (rows up to the previous page remain)
    const shownError: QueryError | null = error
        ?? (lazyRun && pages.error ? { ...pages.error, sql: lazyRun.run.sql } : null)
    const marker: CodeEditorMarker | null = shownError && shownError.sql === sql && shownError.message
        ? { position: shownError.detail?.position ?? null, message: shownError.message }
        : null
    const lazyResult = !!result?.ran.lazy
    // In lazy mode without ORDER BY, rows can repeat or be lost at page boundaries. Not shown if sorting is done on the server
    const unorderedWarning = lazyResult && !result?.ran.sort && data?.ordered === false

    /** Reason a write statement was refused (not_a_query: SELECT-only for users who cannot write; read_only: tried to write through the read path) */
    const writeDeniedText = (reason: QueryError["reason"]) => {
        if (reason !== "not_a_query" && reason !== "read_only") { return null }
        const w = L.write.denied
        return settings.sql_mode === "strict" ? w.strict
            : settings.sql_write.access === "none" ? w.disabled
                : !settings.sql_write.allowed ? w.not_allowed
                    : null
    }
    const errorText = (e: QueryError) => {
        // For read_only of a user who can write, show only why it went to the read path, not "writes are not allowed"
        const base = e.reason === "read_only" && settings.sql_write.allowed ? L.write.denied.read_path
            : e.reason in L.errors ? L.errors[e.reason as keyof typeof L.errors] : L.errors.load_failed
        const pos = e.detail?.position ? lineCol(e.sql, e.detail.position) : null
        return [
            base,
            writeDeniedText(e.reason),
            e.message ? `${e.message}${pos ? `${Paren(L.position.replace("{line}", String(pos.line)).replace("{col}", String(pos.col)))}` : ""}` : null,
            e.detail?.hint ?? null,
        ].filter(Boolean).join("\n")
    }

    // Save as layer (the dialog; new or update existing). After saving, the map draws that layer (tiles of all rows, saved style)
    // search_path is the one used at the run (if null, the api resolves the default at that time and saves it)
    const saveSource = result && geom !== null
        ? { kind: "query" as const, sql: result.ran.sql, geom_column: geom, table_uid: scope.tableUid, search_path: result.ran.searchPath }
        : null
    // Validation errors of the query (with a position) use the query tab's messages. Others use the dialog's
    const saveErrorText = (e: { reason: string, message?: string, detail?: unknown }) => result && e.reason in L.errors && !(e.reason in LS.errors)
        ? errorText({ reason: e.reason as QueryError["reason"], message: e.message, detail: e.detail as QueryErrorDetail | undefined, sql: result.ran.sql })
        : null

    const write = result?.write ?? null
    // effect: commit says it is already committed; none (SHOW, EXPLAIN) changed nothing, so it does not say COMMIT;
    // session (SET and so on) discards the committed connection, so it adds that it does not remain for the next run
    const doneTexts = write?.effect === "commit" ? L.write.done : L.write.done_plain
    const writeText = write
        ? [write.command === null ? doneTexts.unknown
            : write.row_count === null ? doneTexts.no_count.replace("{command}", write.command)
                : doneTexts.count.replace("{command}", write.command).replace("{n}", write.row_count.toLocaleString()),
            write.effect === "session" ? L.write.session_only : null].filter(Boolean).join("\n")
        : null
    // rescanned: true = scanned, false = the scan failed, null = a statement that needs no scan (not shown)
    const rescanText = write?.rescanned === true ? L.write.rescanned : write?.rescanned === false ? L.write.rescan_needed : null

    const truncatedText = data?.truncated
        ? (data.truncated_by === "size" ? L.truncated_size : L.truncated_limit).replace("{n}", data.rows.length.toLocaleString())
        : null

    // Collapse and open the result area of the dialog
    const resultPanel = usePanelRef()
    const collapsed = !!embed?.hidden
    useEffect(() => {
        const panel = resultPanel.current
        if (!panel) { return }
        if (collapsed && !panel.isCollapsed()) { panel.collapse() }
        if (!collapsed && panel.isCollapsed()) { panel.expand() }
    }, [resultPanel, collapsed])

    // Contents of the result area (the result grid, the empty case and the export bar). The dialog wraps it in tabs
    const resultBody = (
        <>
            {data && data.columns.length > 0 && (
                <QueryGrid
                    columns={data.columns}
                    rows={data.rows}
                    selectedRow={selectedRow}
                    onSelectRow={onSelectRow}
                    onHoverRow={onHoverRow}
                    resetKey={`${result?.runId}:${JSON.stringify(result?.ran.sort ?? null)}`}
                    serverSort={lazyResult && lazyRun ? { value: lazyRun.run.sort, onChange: changeSort } : undefined}
                    onNearEnd={lazyResult ? loadMore : undefined}
                />
            )}
            {data && data.columns.length === 0 && (
                <Typography variant="body2" style={styles.empty} sx={{ color: "text.secondary" }}>{write ? (write.effect === "commit" ? L.write.no_rows : L.write.no_rows_plain) : L.no_columns}</Typography>
            )}
            {!data && !busy && <Typography variant="body2" style={styles.empty} sx={{ color: "text.secondary" }}>{L.empty}</Typography>}
            {/* Toolbar under the grid (export; the top toolbar's place was given to the table explorer) */}
            {appState.user?.canDataExport && (
                <Box style={styles.resultBar} sx={{ borderTop: 1, borderColor: "divider", mt: "auto" }}>
                    <Tooltip title={LX.action}>
                        <span>
                            <IconButton size="small" aria-label={LX.action} onClick={openExport} disabled={!exportable || busy}>
                                <Icon.Export fontSize="small" />
                            </IconButton>
                        </span>
                    </Tooltip>
                </Box>
            )}
        </>
    )
    const orientation = embed?.orientation ?? "vertical"
    const resultShown = !embed?.hidden

    return (
        <Box style={styles.root}>
            {showSuperuserWarning && (
                <Alert severity="warning" sx={{ borderRadius: 0, py: 0 }}>
                    {L.superuser_warning.replace("{role}", settings.connection_role ?? "")}
                </Alert>
            )}
            {blocked && !authRolesQuery.isPending && (
                <Alert severity="info" sx={{ borderRadius: 0, py: 0 }}>{roleMissing ? L.role_required : L.role_not_configured}</Alert>
            )}
            {riskySchemas.length > 0 && (
                <Alert severity="warning" sx={{ borderRadius: 0, py: 0, whiteSpace: "pre-line" }}>{L.search_path.warning.replace("{names}", riskySchemas.join(", "))}</Alert>
            )}

            <Box style={styles.toolbar} sx={{ borderBottom: 1, borderColor: "divider" }} data-tour={embed ? undefined : "sql.toolbar"}>
                <Tooltip title={settings.sql_write.allowed ? L.run_hint_write : L.run_hint}>
                    <span>
                        <Button
                            size="small"
                            variant="contained"
                            startIcon={busy ? <CircularProgress size={14} color="inherit" /> : <Icon.Run />}
                            onClick={runCurrent}
                            disabled={busy || blocked || !sql.trim()}
                        >
                            {L.run}
                        </Button>
                    </span>
                </Tooltip>
                <ToggleButtonGroup
                    size="small"
                    exclusive
                    value={lazy ? "lazy" : "bulk"}
                    onChange={(_e, v: string | null) => { if (v) { setLazy(v === "lazy") } }}
                    sx={{ "& .MuiToggleButton-root": { py: 0.25, px: 1, fontSize: "0.75rem", textTransform: "none" } }}
                >
                    <Tooltip describeChild title={L.mode.bulk_hint}><ToggleButton value="bulk">{L.mode.bulk}</ToggleButton></Tooltip>
                    <Tooltip describeChild title={L.mode.lazy_hint} slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}><ToggleButton value="lazy">{L.mode.lazy.replace("{n}", String(QUERY_PAGE_SIZE))}</ToggleButton></Tooltip>
                </ToggleButtonGroup>
                <TextField
                    size="small"
                    type="number"
                    label={L.limit}
                    value={limitText}
                    onChange={e => setLimitText(e.target.value)}
                    onBlur={commitLimit}
                    onKeyDown={e => { if (e.key === "Enter") { commitLimit() } }}
                    slotProps={{ htmlInput: { min: settings.limit.min, max: settings.limit.max, step: 100 } }}
                    sx={{ width: 120, "& .MuiInputBase-input": { py: 0.5, fontSize: "0.8125rem" } }}
                />
                <SearchPathSelect value={searchPath} onChange={setSearchPath} schemas={schemas.data} disabled={blocked} />
                {embed ? embed.save : (
                    <Tooltip title={geoms.length ? L.save_hint : L.save_disabled_hint}>
                        <span>
                            <Button size="small" variant="outlined" startIcon={<Icon.SaveAsLayer />} onClick={() => setSaveOpen(true)} disabled={!data || geom === null || busy}>
                                {L.save_layer}
                            </Button>
                        </span>
                    </Tooltip>
                )}
                <Box style={styles.status} sx={{ color: "text.secondary" }}>
                    {truncatedText && <Chip size="small" color="warning" variant="outlined" label={truncatedText} />}
                    {lazyResult && pages.isFetching && <CircularProgress size={14} />}
                    {data && (
                        <Typography variant="caption">
                            {write && data.columns.length === 0
                                ? `${data.elapsed_ms.toLocaleString()} ms`
                                : `${(lazyResult && result?.partial ? L.rows_partial : L.rows).replace("{n}", data.rows.length.toLocaleString())} · ${data.elapsed_ms.toLocaleString()} ms`}
                        </Typography>
                    )}
                </Box>
            </Box>

            {shownError && (
                <Alert
                    severity={["statement_timeout", "canceled"].includes(shownError.reason) ? "warning" : "error"}
                    sx={{ borderRadius: 0, py: 0, whiteSpace: "pre-line" }}
                    onClose={error ? () => setError(null) : undefined}
                >
                    {errorText(shownError)}
                </Alert>
            )}
            {unorderedWarning && <Alert severity="warning" sx={{ borderRadius: 0, py: 0 }}>{L.mode.unordered_warning}</Alert>}
            {writeText && (
                <Alert severity={write?.rescanned === false ? "warning" : write?.effect === "session" ? "info" : "success"} sx={{ borderRadius: 0, py: 0, whiteSpace: "pre-line" }}>
                    {[writeText, rescanText].filter(Boolean).join("\n")}
                </Alert>
            )}
            {savedMessage && <Alert severity="success" sx={{ borderRadius: 0, py: 0 }} onClose={() => setSavedMessage(null)}>{savedMessage}</Alert>}

            <Box sx={{ flex: 1, minHeight: 0 }}>
                {/* The dialog changes orientation and can collapse the result area (the editor is not recreated: recreating it breaks Monaco's completion while open) */}
                <Group orientation={orientation}>
                    <Panel id="editor" defaultSize={embed ? "45%" : "35%"} minSize="60px" style={styles.panel}>
                        {/* Editor toolbar (format, table list, memo, reset; moved from the top toolbar) */}
                        <Box style={styles.editorBar} sx={{ borderBottom: 1, borderColor: "divider" }}>
                            <Tooltip title={`${L.format} (Shift+Alt+F)`}>
                                <span>
                                    <IconButton size="small" aria-label={L.format} onClick={() => editorApi?.format()} disabled={!editorApi || !sql.trim()}>
                                        <Icon.FormatSql sx={{ fontSize: 18 }} />
                                    </IconButton>
                                </span>
                            </Tooltip>
                            <Tooltip title={L.explorer.open}>
                                <span>
                                    <IconButton size="small" aria-label={L.explorer.open} aria-pressed={explorerOpen} color={explorerOpen ? "primary" : "default"} onClick={() => setExplorerOpen(o => !o)} disabled={blocked}>
                                        <Icon.SchemaTree sx={{ fontSize: 18 }} />
                                    </IconButton>
                                </span>
                            </Tooltip>
                            {!embed && (
                                <Tooltip title={L.memo}>
                                    <IconButton size="small" aria-label={L.memo} aria-pressed={memo.open} color={memo.open ? "primary" : "default"} onClick={() => memo.setOpen(!memo.open)}>
                                        <Icon.Notes sx={{ fontSize: 18 }} />
                                    </IconButton>
                                </Tooltip>
                            )}
                            {resetTo && (
                                <Tooltip title={resetTo.hint}>
                                    <span>
                                        <Button
                                            size="small"
                                            startIcon={<Icon.Reset />}
                                            onClick={() => { setSql(resetTo.sql); setSearchPath(resetTo.searchPath) }}
                                            disabled={sql === resetTo.sql && _.isEqual(searchPath, resetTo.searchPath)}
                                            sx={{ ml: "auto", py: 0 }}
                                        >
                                            {L.reset}
                                        </Button>
                                    </span>
                                </Tooltip>
                            )}
                        </Box>
                        <Box sx={{ flex: 1, minHeight: 0 }}>
                        <Group orientation="horizontal">
                            <Panel id="sql" minSize="120px" style={styles.panel}>
                                <Box style={styles.editor} onFocus={() => setLastFocus("query")} data-tour={embed ? undefined : "sql.editor"}>
                                    <CodeEditor value={sql} onChange={setSql} language="pgsql" onRun={runCurrent} marker={marker} sqlCompletion={sqlCompletion} onReady={setEditorApi} />
                                </Box>
                            </Panel>
                            {memoShown && (
                                <>
                                    <Box component={Separator} sx={{ flexShrink: 0, width: "4px", bgcolor: "divider", "&[data-separator=hover], &[data-separator=active], &[data-separator=focus]": { bgcolor: "primary.main" } }} />
                                    <Panel id="memo" defaultSize="28%" minSize="120px" style={styles.panel}>
                                        <Box component="textarea" ref={memoRef} onFocus={() => setLastFocus("memo")} style={styles.memo} value={memo.text} onChange={e => memo.setText((e.target as HTMLTextAreaElement).value)} placeholder={L.memo} aria-label={L.memo} spellCheck={false} />
                                    </Panel>
                                </>
                            )}
                        </Group>
                        </Box>
                    </Panel>
                    <Box
                        component={Separator}
                        sx={{
                            flexShrink: 0,
                            ...(orientation === "vertical" ? { height: "4px" } : { width: "4px" }),
                            ...(resultShown ? {} : { display: "none" }),
                            bgcolor: "divider",
                            "&[data-separator=hover], &[data-separator=active], &[data-separator=focus]": { bgcolor: "primary.main" },
                        }}
                    />
                    <Panel id="result" panelRef={resultPanel} defaultSize={embed ? "55%" : "65%"} minSize="40px" collapsible={!!embed} collapsedSize={0} style={styles.panel}>
                        {embed ? resultShown && embed.renderResult(resultBody) : resultBody}
                    </Panel>
                </Group>
            </Box>

            <LayerSaveDialog
                open={saveOpen}
                onClose={() => setSaveOpen(false)}
                source={saveSource}
                origin={scope.origin}
                defaultName={LS.default_query_name.replace("{n}", String((layers.data?.length ?? 0) + 1))}
                style={queryStyle(result?.saved ?? null, colors.query)}
                defaultTarget={result?.saved?.uid ?? editTarget?.uid ?? null}
                formatError={saveErrorText}
                onSaved={layer => {
                    if (result) { onResult({ ...result, saved: layer }) }
                    setSavedMessage(L.saved.replace("{name}", layer.name))
                    onLayerSaved?.(layer)
                }}
                openMap={openMap}
            >
                {data && geoms.length > 1 && (
                    <TextField select size="small" label={L.geom_column} value={geom ?? ""} onChange={e => onGeomChange(Number(e.target.value))}>
                        {geoms.map(i => <MenuItem key={i} value={i} dense>{`${data.columns[i].name} (${data.columns[i].type})`}</MenuItem>)}
                    </TextField>
                )}
            </LayerSaveDialog>
            {exportTarget && <DataExportDialog target={exportTarget} onClose={() => setExportTarget(null)} />}
            {/* Not shown while the panel is hidden (other sections or tabs): the window is fixed to the screen, so it would float over another screen */}
            {explorerOpen && active && !blocked && (
                <TableExplorer
                    enabled={settings.enabled}
                    searchPath={searchPath ?? schemas.data?.default_search_path ?? []}
                    onInsert={appendSql}
                    onClose={() => setExplorerOpen(false)}
                    aboveModal={!!embed}
                />
            )}
        </Box>
    )
}
