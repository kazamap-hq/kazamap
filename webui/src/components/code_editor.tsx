import { Box, CircularProgress } from "@mui/material"
import { Suspense, lazy } from "react"
import type { SqlCompletionSource } from "./sql_completion.types"

// Monaco editor wrapper: SQL in the query tab, JSON / long text in the value dialog, YAML in setup, JSON5 in the style JSON tab,
// and Dart / TSX / CartoCSS (.mss) code samples of the style export (read-only).
// monaco-editor is large, so it is loaded as a separate chunk when a screen that uses it is opened (code_editor_impl.tsx).
// It is bundled from npm instead of a CDN so that it works self-hosted and in closed networks.

export type CodeEditorLanguage = "pgsql" | "json" | "json5" | "yaml" | "dart" | "tsx" | "cartocss" | "plaintext"

export interface CodeEditorMarker {
    /** Position in the value (1-based, counted in code points, the same as PG error positions). null means the start. */
    position: number | null
    message: string
}

/** Marker given by range (JSON positions). start / end are 0-based UTF-16 offsets in the value, that is, JS string positions. */
export interface CodeEditorRangeMarker {
    start: number
    end: number
    message: string
    severity?: "error" | "warning"
}

export interface CodeEditorProps {
    value: string
    onChange?: (value: string) => void
    language: CodeEditorLanguage
    readOnly?: boolean
    /** Ctrl / Cmd + Enter */
    onRun?: () => void
    /** Marker at an error position. */
    marker?: CodeEditorMarker | null
    /** Markers given by range, any number (validation results of the style JSON tab). */
    markers?: CodeEditorRangeMarker[]
    autoFocus?: boolean
    /** Select everything when opened (value dialog). */
    selectAll?: boolean
    /** Wrap long lines (long text). */
    wordWrap?: boolean
    /** Source of SQL completion (pgsql only, query tab). No completion is shown when absent. */
    sqlCompletion?: SqlCompletionSource | null
    /** Handle for controlling the editor from outside. Called with the api when ready and with null when removed. */
    onReady?: (api: CodeEditorApi | null) => void
}

/** Handle for controlling the editor from outside (the query toolbar's format button and "insert into query" from the result map). */
export interface CodeEditorApi {
    /** Inserts text at the cursor (replaces the selection). Undone with one undo. */
    insert: (text: string) => void
    /** Formats the SQL (pgsql only, sql-formatter, keeps letter case). Does nothing if the syntax cannot be parsed. */
    format: () => void
}

/**
 * MIME type of text that is inserted as it is where it is dropped on the editor (rows of the SQL table explorer tree).
 * Monaco's default drop treats text/plain as a snippet, so a literal $0 may be inserted; hence a separate type.
 */
export const CODE_EDITOR_DRAG_MIME = "application/x-kazamap-editor-text"

const Impl = lazy(() => import("./code_editor_impl"))

const loading = (
    <Box sx={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <CircularProgress size={20} />
    </Box>
)

/** Fills the parent, so the parent must have a height. */
export const CodeEditor = (props: CodeEditorProps) => (
    <Suspense fallback={loading}>
        <Impl {...props} />
    </Suspense>
)
