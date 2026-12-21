// Entry point of the AI tools (MCP and the in-app chat import from here).
// RunAiTool validates input, runs the tool, and checks two_step's preview_token.

import { AI_DRAFT_TOOLS } from "./draft"
import { AI_READ_TOOLS } from "./read"
import { DropNullFields, ValidateToolInput } from "./schema"
import { StableJson } from "./stable_json"
import { AiToolFailure, type AiTool, type AiToolContext, type AiToolOutcome } from "./types"
import { AI_WRITE_TOOLS } from "./write"

export * from "./types"
export { FetchApiCaller, type FetchApiCallerOptions } from "./api_caller"
export { AI_CELL_MAX_CHARS, AI_COLUMNS_MAX, AI_ROWS_MAX } from "./limit"
export { AI_READ_TOOLS, AI_LIST_MAX, GuideSection } from "./read"
export { CheckToolSchema, ValidateToolInput } from "./schema"
export { AI_EDIT_ROWS_MAX, AI_WRITE_TOOLS, CONFIRM_PROPERTY } from "./write"
export { AI_DRAFT_TOOLS } from "./draft"

/** Available tools (the read set and the write set) */
export const AI_TOOLS: AiTool[] = [...AI_READ_TOOLS, ...AI_WRITE_TOOLS, ...AI_DRAFT_TOOLS]

export const AiToolByName = (name: string): AiTool | undefined => AI_TOOLS.find(t => t.name === name)

/** Token returned by the dry run and required by the second call of two_step */
export const AI_PREVIEW_TOKEN = "preview_token"

/**
 * Random seed of the preview token (per page or process). Not a security boundary: it detects an AI skipping the dry run or running with
 * input different from the dry run. crypto.subtle is not used because it is missing on http pages (the organization key relay works over http).
 */
const PREVIEW_SALT = Array.from({ length: 4 }, () => Math.floor(Math.random() * 0x100000000).toString(16)).join("")

/** 64-bit hash of a string (hex; two cyrb53 runs) */
const hash64 = (s: string) => {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        h1 = Math.imul(h1 ^ c, 2654435761)
        h2 = Math.imul(h2 ^ c, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0")
}

/** How long a preview token is valid (ms), so a dry run from hours ago cannot be used to run */
export const AI_PREVIEW_TOKEN_TTL_MS = 10 * 60 * 1000

/** Issue time at the end of the token (ms in hex, 12 digits). No state is kept; the time is hashed in so tampering is detected */
const ISSUED_HEX = 12

/**
 * The token is built from the input (without base_updated_at) and the base_updated_at shown in the dry run. The second call recomputes it
 * with the input's base_updated_at, so if data changed after the dry run, the AI cannot just reread and swap the base (the dry run must be shown again).
 */
const previewTokenOf = (tool: AiTool, input: Record<string, unknown>, base: unknown, issuedAt: number) => {
    const { base_updated_at: _base, ...rest } = input
    const issued = issuedAt.toString(16).padStart(ISSUED_HEX, "0")
    const key = StableJson(tool.previewKey ? tool.previewKey(input) : rest)
    return hash64(`${PREVIEW_SALT}\n${tool.name}\n${issued}\n${typeof base === "string" ? base : ""}\n${key}`) + issued
}

/** Checks the token of the second call. null if it matches, otherwise the reason (mismatch: differs from or lacks a dry run; expired: too old) */
const checkPreviewToken = (tool: AiTool, input: Record<string, unknown>, token: unknown, now: number): "mismatch" | "expired" | null => {
    if (typeof token !== "string" || !/^[0-9a-f]+$/.test(token) || token.length <= ISSUED_HEX) { return "mismatch" }
    const issuedAt = parseInt(token.slice(-ISSUED_HEX), 16)
    if (previewTokenOf(tool, input, input.base_updated_at, issuedAt) !== token) { return "mismatch" }
    // A time in the future is allowed by the amount clocks can step back (colima etc.)
    return now - issuedAt > AI_PREVIEW_TOKEN_TTL_MS || issuedAt - now > 60_000 ? "expired" : null
}

/** SECURITY (AI keys): how unexpected exceptions are logged (name and code only; the message can contain URLs and header values, i.e. keys) */
const errorSummary = (e: unknown): string => {
    const name = e instanceof Error ? e.name : typeof e
    const codeOf = (v: unknown) => {
        const c = (v as { code?: unknown } | null | undefined)?.code
        return typeof c === "string" || typeof c === "number" ? String(c) : null
    }
    const code = codeOf(e) ?? codeOf((e as { cause?: unknown } | null)?.cause)
    return code ? `${name} (${code})` : name
}

/**
 * Runs a tool once. Validates the input against inputSchema (400 invalid_input if it does not match) and attaches ctx.role to the result.
 * For two_step tools the input's confirm becomes ctx.confirmed (true runs, absent is a dry run; the AI's confirm alone runs it).
 * The two_step dry run returns preview_token, which the second call needs: skipping the dry run or running with different input gives
 * 409 preview_mismatch. No state is kept; the token is recomputed from the same input and its issue time. Tokens older than 10 minutes
 * also give 409.
 * Failures are returned as { ok: false, error }, not thrown (an error result for the AI: the chat loop, MCP's isError).
 * SECURITY (information leak): messages of unexpected exceptions (unreachable, ...) are not returned, so URLs and internals do not
 * reach the AI vendor; only name and code are logged.
 */
export const RunAiTool = async (tool: AiTool, ctx: AiToolContext, input: unknown): Promise<AiToolOutcome> => {
    const role = ctx.role
    const withRole = <T extends object>(o: T) => (role === undefined ? o : { role, ...o })
    const invalid = ValidateToolInput(tool.inputSchema, input)
    if (invalid) {
        return withRole({ ok: false as const, error: { status: 400, reason: "invalid_input", message: invalid } })
    }
    try {
        const fields = DropNullFields((input ?? {}) as Record<string, unknown>)
        if (tool.confirm !== "two_step") { return { ok: true, ...withRole({}), ...await tool.run(ctx, fields) } }
        const { confirm, [AI_PREVIEW_TOKEN]: previewToken, ...rest } = fields
        const now = Date.now()
        const bad = confirm === true ? checkPreviewToken(tool, rest, previewToken, now) : null
        if (bad === "mismatch") {
            throw new AiToolFailure(409, "preview_mismatch", "Run the dry run first (without confirm) with this exact input and show it to the user; "
                + "then call again with the same input, the base_updated_at (when the dry run returns one) and preview_token from that dry run, and confirm: true. "
                + "If something changed after the dry run, run the dry run again instead of only replacing base_updated_at.")
        }
        if (bad === "expired") {
            throw new AiToolFailure(409, "preview_mismatch", `The dry run is older than ${AI_PREVIEW_TOKEN_TTL_MS / 60_000} minutes. `
                + "Run the dry run again (without confirm), show it to the user, and then call with its new preview_token and confirm: true.")
        }
        const result = await tool.run({ ...ctx, confirmed: confirm === true }, rest)
        const value = result.value as Record<string, unknown> | undefined
        // Add the token to the dry-run result (to be passed back in the second call)
        const withToken = confirm !== true && value?.dry_run === true
            ? { ...result, value: { ...value, [AI_PREVIEW_TOKEN]: previewTokenOf(tool, rest, value.base_updated_at, now) } } : result
        return { ok: true, ...withRole({}), ...withToken }
    } catch (e) {
        if (e instanceof AiToolFailure) {
            if (e.cause !== undefined) { console.warn("[AI_TOOL]", tool.name, "failed", errorSummary(e.cause)) }
            return withRole({ ok: false as const, error: { status: e.status, reason: e.reason, message: e.message, ...(e.position ? { position: e.position } : {}) } })
        }
        console.warn("[AI_TOOL]", tool.name, "failed", errorSummary(e))
        return withRole({ ok: false as const, error: { status: 0, reason: "call_failed", message: "Could not reach the kazamap API." } })
    }
}
