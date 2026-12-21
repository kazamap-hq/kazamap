// Types for gate.mjs (read by harness/ci_cases.ts and sign_gate.mjs)
export declare const STATUS_CONTEXT: string
export declare const JUDGE_WORKFLOW_FILE: string
export declare const JUDGE_ARTIFACT: string
export declare const PING_ARTIFACT: string

export type GateState = "success" | "failure" | "pending"
export type GateDecision = { level: number, state: GateState, description: string }
export type GateReview = { user?: { login?: string } | null, state: string, commit_id?: string }

export declare const IsPrivilegedPath: (p: string) => boolean
export declare const DecideGate: (input: {
    judgePassed: boolean,
    level: number | null | undefined,
    privileged: boolean,
    truncated: boolean,
    approvedBy: string[],
}) => GateDecision
export declare const ApprovedBy: (reviews: GateReview[], coreReviewers: string[], headSha: string) => string[]
export declare const CheckRunBody: (decision: GateDecision, headSha: string, detailsUrl: string) => {
    name: string,
    head_sha: string,
    details_url: string,
    status: "in_progress" | "completed",
    conclusion?: "success" | "failure",
    output: { title: string, summary: string },
}
