// Types for ai_review.mjs (read by harness/ci_cases.ts)
export declare const COMMENT_MARKER: string
export declare const BuildUserContent: (input: {
    check: { level?: number | null, errors?: unknown[], warnings?: unknown[], changes?: { level: number, kind: string, item: string, detail?: unknown }[] } | null | undefined,
    diff: string | null | undefined,
    design: string,
    boundary: string,
}) => string
export declare const SanitizeReview: (text: unknown) => string
export declare const SanitizeError: (text: unknown) => string
