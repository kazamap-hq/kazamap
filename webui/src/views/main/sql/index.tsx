import { useTableLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import { Box } from "@mui/material"
import type { QuerySettings } from "kazamap-shared/types/queries"
import type { OpenMapTarget } from "../layer/save"
import { useLayers } from "../map/utils"
import { type QueryResultState, type QueryResultStore, type QueryWriteInfo, SQL_PANEL_KEY } from "../query/state"
import { QueryPanel } from "../table/query"

// SQL panel of the rail. Write SQL and make a layer without opening a table.
// The contents are the same QueryPanel as the table view's query tab (scope = "sql_panel", empty initial SQL, table_uid null).
// MainView owns the result state (to overlay it as a temporary layer on the open map on the right); this only holds the editor and result grid.
// "Edit SQL" in the layer list (edit) remounts QueryPanel with that layer's SQL and runs it at once.
// An AI draft (uid null) only fills in the SQL and does not run it (the user checks it and runs it).
// Reset is shown only while editing a layer and restores the saved layer's SQL and search_path (after a save, the new version).

/** SQL to put into the SQL panel (nonce changes each time and remounts QueryPanel) */
export interface SqlPanelEdit {
    /** Layer from "Edit SQL" in the layer list. null for a draft */
    uid: string | null
    sql: string
    /** The layer's search_path (null = the connection default) */
    searchPath: string[] | null
    /** Run right after filling in (layer SQL only reads; draft SQL may write, so it is not run) */
    run: boolean
    nonce: number
}

const styles = {
    root: {
        height: "100%",
        minWidth: 0,
    },
} satisfies StyleSet

export const SqlPanel = ({ settings, active, state, edit, openMap, onWrite }: {
    settings: QuerySettings
    /** Whether the panel is visible (if the stored result was too large to keep, it is run again when first shown) */
    active: boolean
    state: QueryResultStore
    edit: SqlPanelEdit | null
    /** Map to add a newly saved layer to (the save dialog shows a checkbox; layers are never added silently). Absent with no open map */
    openMap?: OpenMapTarget
    /** Called after a write statement ran (marks the AI draft as run) */
    /** Called after a write statement was sent (ran is the SQL sent, compared with the AI draft) */
    onWrite?: (write: QueryWriteInfo, ran: QueryResultState["ran"]) => void
}) => {
    const { stored, result, setResult, geom, setGeom, row, setRow } = state
    const LT = useTableLocale()
    // The edited layer is looked up in the list (['layers']) so it is the new version after a save
    const layers = useLayers()
    const editTarget = edit?.uid ? layers.data?.find(l => l.uid === edit.uid) ?? null : null
    const changeResult = (r: QueryResultState) => {
        // A new run clears the selected row (loading more rows lazily does not move rows)
        if (r.runId !== result?.runId || r.ran.sort !== result?.ran.sort) { setRow(null) }
        if (r.write && r.runId !== result?.runId) { onWrite?.(r.write, r.ran) }
        setResult(r)
    }
    const limit = stored?.limit ?? settings.limit.default
    return (
        <Box style={styles.root} sx={{ bgcolor: "background.paper" }}>
            <QueryPanel
                key={edit?.nonce ?? "stored"}
                scope={{ key: SQL_PANEL_KEY, initialSql: edit?.sql ?? stored?.sql ?? "", tableUid: null, origin: "sql_panel" }}
                settings={settings}
                active={active}
                initialLimit={limit}
                initialLazy={stored?.lazy ?? false}
                initialSearchPath={edit ? edit.searchPath : stored?.searchPath ?? null}
                pendingRerun={edit ? (edit.run ? { sql: edit.sql, limit, lazy: false, sort: null, searchPath: edit.searchPath } : null) : stored?.ran && !stored.data ? stored.ran : null}
                result={result}
                onResult={changeResult}
                geom={geom}
                onGeomChange={setGeom}
                selectedRow={row}
                onSelectRow={setRow}
                onHoverRow={state.hoverRow}
                editTarget={editTarget}
                openMap={openMap}
                resetTo={editTarget?.source.kind === "query" ? { sql: editTarget.source.sql ?? "", searchPath: editTarget.source.search_path ?? null, hint: LT.query.reset_hint_layer } : null}
            />
        </Box>
    )
}
