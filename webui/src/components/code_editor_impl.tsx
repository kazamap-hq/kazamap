import Editor, { type OnMount, loader } from "@monaco-editor/react"
import { useTheme } from "@mui/material"
import * as monaco from "monaco-editor"
import EditorWorker from "monaco-editor/editor/editor.worker?worker"
import { conf as jsConf, language as jsLanguage } from "monaco-editor/languages/definitions/javascript/javascript.js"
import { conf as scssConf, language as scssLanguage } from "monaco-editor/languages/definitions/scss/scss.js"
import { conf as tsConf, language as tsLanguage } from "monaco-editor/languages/definitions/typescript/typescript.js"
import JsonWorker from "monaco-editor/language/json/json.worker?worker"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { CODE_EDITOR_DRAG_MIME, type CodeEditorProps } from "./code_editor"
import { SetSqlCompletionSource } from "./sql_completion"

// Implementation of CodeEditor (code_editor.tsx). The whole file is loaded lazily.
// - @monaco-editor/react loads Monaco from a CDN (jsDelivr) by default, so loader.config passes the npm monaco instead.
// - Workers are bundled with Vite's ?worker. YAML needs no language worker (syntax coloring only). JSON uses json.worker for validation.
// - SQL (pgsql) is colored by Monaco's own Monarch. Completion comes from sql_completion.ts (its own worker, not routed through MonacoEnvironment.getWorker)
//   and is offered only to editors that are given a sqlCompletion source. Syntax diagnostics (red squiggles) are not shown.
// - JSON5 (style JSON tab) is not in Monaco, so it is colored with the JS Monarch definition only (no TS worker). The caller shows validation as markers.
// - Dart keeps Monaco's Monarch. TSX (export code samples) is colored with the TS Monarch definition only, so the TS worker is not used (same as json5).
// - CartoCSS (.mss of the export) is not in Monaco, so it is colored with the SCSS Monarch definition only (no CSS worker).

self.MonacoEnvironment = {
    getWorker: (_id: string, label: string) => label === "json" ? new JsonWorker() : new EditorWorker(),
}
loader.config({ monaco })
monaco.languages.register({ id: "json5", extensions: [".json5"] })
monaco.languages.setMonarchTokensProvider("json5", jsLanguage)
monaco.languages.setLanguageConfiguration("json5", jsConf)
monaco.languages.register({ id: "tsx", extensions: [".tsx"] })
monaco.languages.setMonarchTokensProvider("tsx", tsLanguage)
monaco.languages.setLanguageConfiguration("tsx", tsConf)
monaco.languages.register({ id: "cartocss", extensions: [".mss"] })
monaco.languages.setMonarchTokensProvider("cartocss", scssLanguage)
monaco.languages.setLanguageConfiguration("cartocss", scssConf)

// SQL formatting with the sql-formatter postgresql dialect, keeping letter case (keywordCase: preserve).
// Runs from the context menu's Format Document, Shift+Alt+F and the query toolbar's format button. sql-formatter is loaded when first used.
// SQL that cannot be parsed (half-written or outside the dialect) throws, and then nothing is changed.
monaco.languages.registerDocumentFormattingEditProvider("pgsql", {
    provideDocumentFormattingEdits: async (model, options) => {
        const { formatDialect, postgresql } = await import("sql-formatter")
        try {
            const text = formatDialect(model.getValue(), { dialect: postgresql, keywordCase: "preserve", tabWidth: options.tabSize, useTabs: !options.insertSpaces })
            return text === model.getValue() ? [] : [{ range: model.getFullModelRange(), text }]
        } catch {
            return []
        }
    },
})

const MARKER_OWNER = "kazamap"
const RANGE_MARKER_OWNER = "kazamap:ranges"

/** Code point position (1-based) to Monaco offset (UTF-16, 0-based). */
const toOffset = (value: string, position: number) => Array.from(value).slice(0, Math.max(0, position - 1)).join("").length

const CodeEditorImpl = ({ value, onChange, language, readOnly, onRun, marker, markers, autoFocus, selectAll, wordWrap, sqlCompletion, onReady }: CodeEditorProps) => {
    const theme = useTheme()
    const [editor, setEditor] = useState<monaco.editor.IStandaloneCodeEditor | null>(null)
    // addCommand is registered once at mount, so the latest onRun is read through a ref.
    const runRef = useRef(onRun)
    useEffect(() => { runRef.current = onRun }, [onRun])

    const mount: OnMount = e => {
        e.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => runRef.current?.())
        if (selectAll) {
            const model = e.getModel()
            if (model) { e.setSelection(model.getFullModelRange()) }
        }
        if (autoFocus) { e.focus() }
        // Text of CODE_EDITOR_DRAG_MIME is inserted as it is where it is dropped (taken before Monaco's default drop).
        // drop only arrives when dragenter / dragover were preventDefault-ed, so this type is accepted here while it is dragged (leaving it to Monaco did not allow dropping).
        const accept = (ev: DragEvent) => {
            if (!ev.dataTransfer?.types.includes(CODE_EDITOR_DRAG_MIME) || e.getOption(monaco.editor.EditorOption.readOnly)) { return }
            ev.preventDefault()
            ev.dataTransfer.dropEffect = "copy"
        }
        e.getDomNode()?.addEventListener("dragenter", accept, true)
        e.getDomNode()?.addEventListener("dragover", accept, true)
        e.getDomNode()?.addEventListener("drop", ev => {
            const text = ev.dataTransfer?.getData(CODE_EDITOR_DRAG_MIME)
            if (!text || e.getOption(monaco.editor.EditorOption.readOnly)) { return }
            ev.preventDefault()
            ev.stopPropagation()
            const pos = e.getTargetAtClientPoint(ev.clientX, ev.clientY)?.position ?? e.getPosition()
            if (!pos) { return }
            e.pushUndoStop()
            e.executeEdits("kazamap-drop", [{ range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column), text, forceMoveMarkers: true }])
            e.pushUndoStop()
            e.focus()
        }, true)
        setEditor(e)
    }

    // Handle for controlling from outside (format, insert at the cursor)
    useEffect(() => {
        if (!editor || !onReady) { return }
        onReady({
            insert: text => {
                if (editor.getOption(monaco.editor.EditorOption.readOnly)) { return }
                const sel = editor.getSelection()
                const model = editor.getModel()
                const range = sel ?? (model ? model.getFullModelRange().collapseToEnd() : null)
                if (!range) { return }
                editor.pushUndoStop()
                editor.executeEdits("kazamap-insert", [{ range, text, forceMoveMarkers: true }])
                editor.pushUndoStop()
                editor.focus()
            },
            format: () => {
                editor.focus()
                void editor.getAction("editor.action.formatDocument")?.run()
            },
        })
        return () => onReady(null)
    }, [editor, onReady])

    // When the value is replaced from outside (such as the query's reset), @monaco-editor/react calls pushUndoStop only after executeEdits,
    // so it would merge with the previous typing into one undo step. A useLayoutEffect, which runs before the wrapper's useEffect, adds the boundary.
    useLayoutEffect(() => {
        if (editor && value !== editor.getValue()) { editor.pushUndoStop() }
    }, [editor, value])

    // Marks the error position (the word there, or one character if there is none)
    useEffect(() => {
        const model = editor?.getModel()
        if (!model) { return }
        if (!marker) {
            monaco.editor.setModelMarkers(model, MARKER_OWNER, [])
            return
        }
        const start = model.getPositionAt(toOffset(model.getValue(), marker.position ?? 1))
        const word = model.getWordAtPosition(start)
        monaco.editor.setModelMarkers(model, MARKER_OWNER, [{
            severity: monaco.MarkerSeverity.Error,
            message: marker.message,
            startLineNumber: start.lineNumber,
            startColumn: start.column,
            endLineNumber: start.lineNumber,
            endColumn: word && word.startColumn === start.column ? word.endColumn : start.column + 1,
        }])
        if (marker.position !== null) { editor!.revealPositionInCenterIfOutsideViewport(start) }
    }, [editor, marker])

    // Markers given by range (rebuilt by the caller whenever the value changes; offsets are counted the same way as the model's positions)
    useEffect(() => {
        const model = editor?.getModel()
        if (!model) { return }
        monaco.editor.setModelMarkers(model, RANGE_MARKER_OWNER, (markers ?? []).map(m => {
            const start = model.getPositionAt(m.start)
            const end = model.getPositionAt(Math.max(m.end, m.start + 1))
            return {
                severity: m.severity === "warning" ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
                message: m.message,
                startLineNumber: start.lineNumber,
                startColumn: start.column,
                endLineNumber: end.lineNumber,
                endColumn: end.column,
            }
        }))
    }, [editor, markers])

    // Source of SQL completion (per model; replaced when the catalog or search_path changes)
    useEffect(() => {
        const model = editor?.getModel()
        if (!model || language !== "pgsql" || !sqlCompletion) { return }
        SetSqlCompletionSource(model, sqlCompletion)
        return () => SetSqlCompletionSource(model, null)
    }, [editor, language, sqlCompletion])

    return (
        <Editor
            // The context menu (shadow DOM context view) is created directly under this container and inherits color variables (--vscode-menu-* etc.) from ancestors.
            // The variables are only set on .monaco-editor / .monaco-component, so the container gets monaco-component (otherwise the background is transparent and the text black).
            className="monaco-component"
            value={value}
            language={language}
            theme={theme.palette.mode === "dark" ? "vs-dark" : "light"}
            onChange={v => onChange?.(v ?? "")}
            onMount={mount}
            options={{
                readOnly,
                minimap: { enabled: false },
                fontSize: 13,
                scrollBeyondLastLine: false,
                automaticLayout: true,
                wordWrap: wordWrap ? "on" : "off",
                tabSize: 2,
                renderLineHighlight: "line",
                fixedOverflowWidgets: true,
                // With SQL completion, word suggestions from the document are off (they could insert "name" without quotes, and candidates would be doubled)
                wordBasedSuggestions: sqlCompletion ? "off" : "matchingDocuments",
            }}
        />
    )
}

export default CodeEditorImpl
