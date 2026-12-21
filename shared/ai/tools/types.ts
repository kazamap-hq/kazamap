// Types of the AI tool definitions.
//
// Tools are used both from MCP (external AIs) and the in-app chat. Both read the same definitions and only call the usual API with
// the usual permissions. SECURITY (authorization): no special endpoints or privileges for tools.
// Must run in browsers and Node, so it must not depend on Node APIs or web UI components.
// The `confirm` and `sends` flags are defined only here (both MCP and the in-app chat read them).

import type { GuideId } from "../../helpers/guide_refs"

/** What is confirmed before running */
export type AiToolConfirm = "none" | "two_step" | "draft"
/** What reaches the AI. rows: tools that pass row values of the user's database (or contents of external data); the in-app chat asks the first time */
export type AiToolSends = "meta" | "rows"

/**
 * JSON Schema of tool input (the form passed to the three vendors and MCP). Only the allowed syntax for tool definitions:
 * no types including null, nullable, oneOf, anyOf, allOf, const, $ref, recursion, default, format (except date-time), ranges or lengths.
 * Ranges and lengths go in description and are validated by the tool. This type allows only that syntax (golden's ai_tools sweeps all tools).
 */
export type AiSchemaValue =
    | { type: "string", description?: string, enum?: string[], format?: "date-time" }
    | { type: "number" | "integer" | "boolean", description?: string }
    | { type: "array", description?: string, items: AiSchemaValue }
    | AiSchemaObject

export interface AiSchemaObject {
    type: "object"
    description?: string
    properties: Record<string, AiSchemaValue>
    /** Optional properties are omitted (never written as null) */
    required?: string[]
}

/** API response (the envelope `{ result, rows, position, reason }` as is; status is the HTTP status) */
export interface KazamapApiReply {
    status: number
    body: unknown
}

/**
 * Calls the kazamap API (a thin interface). Does not throw on HTTP status; returns the response as is.
 * The browser uses the cookie session (same origin; passes CSRF via Sec-Fetch-Site), MCP the user's API key (`kz_`). Implemented in api_caller.ts.
 */
export interface KazamapApiCaller {
    request(method: "GET" | "POST" | "PUT" | "DELETE", path: string, options?: { query?: Record<string, string>, body?: unknown }): Promise<KazamapApiReply>
}

export interface AiToolContext {
    api: KazamapApiCaller
    /** Prefixed to ViewUrl (MCP: from config; browser: location.origin). No trailing / */
    origin: string
    /**
     * Name of the current role (attached as role to results). null: no role; undefined: unknown (GET /auth/roles may not be readable with an API key).
     * The in-app chat uses the screen's value; MCP the value read with get_current_role.
     */
    role?: string | null
    /** Second call of two_step (input confirm: true). RunAiTool sets it from the input; callers do not pass it */
    confirmed?: boolean
    /** Reads a guide's text (Markdown). Without it get_guide returns only the location (the web UI reads the bundled guides, Node reads docs/guide) */
    loadGuide?: (id: GuideId) => Promise<string | null>
}

export interface AiToolResult<O> {
    value: O
    /** URL of the screen for the user to open (ViewUrl with the origin) */
    open_url?: string
    /** The role at the time of the operation (AiToolContext.role, or the tool's own value when it determines it) */
    role?: string | null
    /** Number of rows passed to the AI (sends: rows tools) */
    rows_sent?: number
}

/** Tool failure (returned to the AI as an error result; status is the API's HTTP status, 400 for invalid input) */
export interface AiToolErrorValue {
    status: number
    reason: string
    position?: string
    /** Short explanation for the AI (English) */
    message: string
}

export type AiToolOutcome<O = unknown> =
    | ({ ok: true } & AiToolResult<O>)
    | { ok: false, error: AiToolErrorValue, role?: string | null }

export interface AiTool<I = any, O = unknown> {
    /** snake_case. Same as the MCP tool name */
    name: string
    /** When to use it, constraints, meaning of the result (English) */
    description: string
    inputSchema: AiSchemaObject
    confirm: AiToolConfirm
    sends: AiToolSends
    /** Input is validated by RunAiTool against inputSchema before being passed. Failures throw AiToolFailure */
    run: (ctx: AiToolContext, input: I) => Promise<AiToolResult<O>>
    /**
     * The part that must be the same between two_step's dry run and run (the source of preview_token), excluding fields filled in after
     * seeing the dry run (base_updated_at, edit_rows' old). When omitted, the input without base_updated_at.
     */
    previewKey?: (input: I) => unknown
}

/** Failure inside a tool (RunAiTool turns it into an error result) */
export class AiToolFailure extends Error {
    readonly status: number
    readonly reason: string
    readonly position?: string
    // Fields are not parameter properties (the web UI's erasableSyntaxOnly rejects them)
    constructor(status: number, reason: string, message: string, position?: string, options?: ErrorOptions) {
        super(message, options)
        this.status = status
        this.reason = reason
        this.position = position
    }
}
