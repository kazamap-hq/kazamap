// Types for third_party_notices.mjs (imported from the web UI's vite.config.ts)
export declare const LICENSE_OVERRIDES: Record<string, string>
export declare const NormalizeLicense: (lic: unknown) => string | null
export declare const ThirdPartyNotices: (opts: {
    moduleIds: Iterable<string>
    packageDirs?: string[]
    target: "api" | "tile-server" | "webui"
    cwd?: string
    product?: string
}) => { text: string, count: number, missing: string[] }
