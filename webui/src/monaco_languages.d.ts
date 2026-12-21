// Declares only the monaco-editor modules without types that are used. The language definitions (Monarch) are for json5, tsx and cartocss in code_editor_impl.tsx.
declare module "monaco-editor/languages/definitions/javascript/javascript.js" {
    export const conf: import("monaco-editor").languages.LanguageConfiguration
    export const language: import("monaco-editor").languages.IMonarchLanguage
}
declare module "monaco-editor/languages/definitions/typescript/typescript.js" {
    export const conf: import("monaco-editor").languages.LanguageConfiguration
    export const language: import("monaco-editor").languages.IMonarchLanguage
}
declare module "monaco-editor/languages/definitions/scss/scss.js" {
    export const conf: import("monaco-editor").languages.LanguageConfiguration
    export const language: import("monaco-editor").languages.IMonarchLanguage
}

// Entry point for the app's own worker (sql_completion.worker.ts): the editor.worker wiring (Monaco's json.worker and others use the same one).
declare module "monaco-editor/editor/editor.worker" {
    export function initialize(callback: (ctx: import("monaco-editor").worker.IWorkerContext, createData: unknown) => object): void
}
