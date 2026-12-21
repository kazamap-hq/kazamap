// Types for guard_keys.mjs (read by check_code.ts, guarded_import.ts and the web UI's vite.config.ts)
/** The TypeScript compiler API from the caller's node_modules. Both the web UI and the api load it, so its type is not fixed here */
type TypeScript = any

export declare const DENY_PROPS: readonly string[]
export declare const RESERVED_PREFIX: string
export declare const GUARD_FN: string
export declare const GUARD_MARKER: string
export declare const GUARD_ERROR: string
export declare const GUARDED_DIR: string
export declare const GUARDED_SOURCES: string
export declare const GUARDED_CHECK_CACHE: string
export declare const WriteIfChanged: (file: string, data: string | Uint8Array) => boolean
export declare const LoadTypeScript: (pluginApiDir: string) => TypeScript | null
export declare const GuardSource: (ts: TypeScript, text: string, fileName: string, options?: { marker?: boolean }) => { code: string, count: number }
export declare const GuardFile: (ts: TypeScript, srcShared: string, outShared: string, src: string) => void
export declare const GuardPackShared: (ts: TypeScript, srcShared: string, outShared: string, cache?: Map<string, string>) => void
export declare const PruneGuarded: (guardedRoot: string, keep: string[]) => void
