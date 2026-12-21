// Builds kazamap's MCP server, used by the API's /mcp (Streamable HTTP). mcp/ (@kazamap/mcp-server) is only a bridge between
// stdio and /mcp and does not include this.
//
// A thin server that exposes the tool definitions of shared/ai/tools as MCP tools.
// SECURITY (authorization): it talks only to the API (never to tile-server) and calls the usual API endpoints with the usual
// permissions (the user's API key, i.e. the key's use_role). When changing: never add MCP-only endpoints or extra privileges.
// - tools: AI_TOOLS (names, descriptions and input JSON Schemas are the same as the in-app chat). Run with RunAiTool
//   (input validation, two_step's preview_token, attaching role). two_step runs on the AI's confirm: true alone; MCP has no
//   in-app [Run] button from the user, so approval is up to the MCP client.
// - annotations are derived from confirm
// - resources: the fixed resources plus the guides. Contents go through the same tools' run (same row filtering and permissions)
// - No prompts in the first version
//
// SDK v2 (@modelcontextprotocol/server). The SDK is a dependency of shared only (if the API installed its own copy there would be two
// Server classes). The HTTP handler is in http.ts.

import { ProtocolErrorCode, Server, type CallToolResult, type Tool, type ToolAnnotations } from "@modelcontextprotocol/server"
import { AI_TOOLS, AiToolByName, RunAiTool, type AiTool, type AiToolContext, type AiToolOutcome } from "../tools"
import { GUIDE_IDS, GUIDE_REFS, UPGRADE_GUIDE_REFS, type GuideId } from "../../helpers/guide_refs"

/** Instructions for AI clients (in English; per-tool explanations are in each tool's description) */
const INSTRUCTIONS = [
    "kazamap is a PostGIS map server. These tools call the kazamap API with the user's API key, with exactly the permissions of that key",
    "(its database role is the one chosen when the key was created, or the owner's default role for keys without one).",
    "Read tools (list_tables, describe_table, get_rows, run_query, ...) change nothing; get_rows and run_query send row values of the user's database to you.",
    "Small, reversible changes (edit_rows, update_table_meta, rename_layer, ...) take two calls: first without confirm (a dry run that changes nothing",
    "and returns a preview_token), show the dry run to the user, and only if they agree call again with the same input, that preview_token and confirm: true.",
    "Heavy changes (imports, scheduled imports, SQL that writes) are never run here: the draft_* tools save a draft and return open_url;",
    "give that URL to the user, who checks and runs it in kazamap (`role` is the database role the draft was made with).",
    "Results with open_url can be opened by the user in kazamap.",
].join(" ")

/** Derives MCP annotations from confirm */
const annotationsOf = (tool: AiTool): ToolAnnotations => {
    const openWorldHint = ["inspect_source"].includes(tool.name)
    if (tool.confirm === "none") { return { readOnlyHint: true, openWorldHint } }
    // two_step's first call is a dry run, but the tool does modify data (e.g. deletes in edit_rows). draft only saves a draft and does not change the user's data
    return { readOnlyHint: false, destructiveHint: tool.confirm === "two_step", idempotentHint: false, openWorldHint }
}

export const McpToolOf = (tool: AiTool): Tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as unknown as Tool["inputSchema"],
    annotations: annotationsOf(tool),
})

/** Text of a tool result for the AI (JSON without ok; failures set isError) */
const toolResultOf = (outcome: AiToolOutcome): CallToolResult => {
    const { ok, ...rest } = outcome
    return { content: [{ type: "text", text: JSON.stringify(rest) }], ...(ok ? {} : { isError: true }) }
}

// ------------------------------------------------------------------ resource

interface StaticResource { uri: string, name: string, description: string, tool: string }
interface TemplateResource { uriTemplate: string, name: string, description: string, pattern: RegExp, read: (m: RegExpMatchArray) => { tool: string, input: Record<string, unknown> } | "guide" }

const STATIC_RESOURCES: StaticResource[] = [
    { uri: "kazamap://tables", name: "tables", description: "Tables visible with the current role (list_tables).", tool: "list_tables" },
    { uri: "kazamap://layers", name: "layers", description: "Saved query layers (list_layers).", tool: "list_layers" },
    { uri: "kazamap://rasters", name: "rasters", description: "Imported rasters (list_rasters).", tool: "list_rasters" },
    { uri: "kazamap://import/targets", name: "import targets", description: "Schemas, reference data and limits for imports (list_import_targets).", tool: "list_import_targets" },
    { uri: "kazamap://import/plan-schema", name: "import plan schema", description: "JSON Schema of an ImportPlan (get_import_plan_schema).", tool: "get_import_plan_schema" },
]

const GUIDE_REFS_URI = "kazamap://guides"

const TEMPLATE_RESOURCES: TemplateResource[] = [
    {
        uriTemplate: "kazamap://tables/{uid}", name: "table", description: "Columns, types, permissions and keys of a table (describe_table).",
        pattern: /^kazamap:\/\/tables\/([^/]+)$/, read: m => ({ tool: "describe_table", input: { uid: decodeURIComponent(m[1]) } }),
    },
    {
        uriTemplate: "kazamap://tables/{uid}/sample", name: "table sample", description: "The first rows of a table (get_rows; row values of the user's database).",
        pattern: /^kazamap:\/\/tables\/([^/]+)\/sample$/, read: m => ({ tool: "get_rows", input: { uid: decodeURIComponent(m[1]) } }),
    },
    {
        uriTemplate: "kazamap://guides/{guide}", name: "guide", description: `Guide text in English (Markdown). Guides: ${GUIDE_IDS.join(", ")}.`,
        pattern: /^kazamap:\/\/guides\/([^/]+)$/, read: () => "guide",
    },
]

const jsonContents = (uri: string, value: unknown) => ({ contents: [{ uri, mimeType: "application/json", text: JSON.stringify(value) }] })

/**
 * Resource not found. The 2026-07-28 spec version requires -32602 (Invalid Params); SDK v2 replaces the old -32002 with -32602 before
 * sending. An Error with only code is thrown instead of ResourceNotFoundError so the message can be our own, clearer text.
 */
const RESOURCE_NOT_FOUND = ProtocolErrorCode.InvalidParams

/** Error of a resource read (the SDK turns the thrown code and message into the JSON-RPC error as is) */
const resourceError = (code: number, message: string) => Object.assign(new Error(message), { code })

/** Turns a tool failure into a resource read error (404 means the resource does not exist) */
const toolResourceError = (outcome: Extract<AiToolOutcome, { ok: false }>) =>
    resourceError(outcome.error.status === 404 ? RESOURCE_NOT_FOUND : ProtocolErrorCode.InternalError, `${outcome.error.reason}: ${outcome.error.message}`)

// ------------------------------------------------------------------ server

export interface KazamapMcpServerOptions {
    /** Tool context (api, origin). role is read by the server from GET /auth/roles on the first call */
    ctx: Omit<AiToolContext, "role" | "confirmed" | "loadGuide">
    loadGuide: (id: GuideId) => Promise<string | null>
    /** version of serverInfo (the API's version) */
    version: string
}

/**
 * Creates one server. Over HTTP (stateless) one is created per request (SDK v2's McpServerFactory).
 * The role cache below lives only as long as one server, so /auth/roles is read per request.
 */
export const CreateKazamapMcpServer = ({ ctx, loadGuide, version }: KazamapMcpServerOptions): Server => {
    const server = new Server(
        { name: "kazamap", version },
        { capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
    )
    const baseCtx: AiToolContext = { ...ctx, loadGuide }
    /**
     * The key's role (attached as role to results). Cached only when the key has use_role (fixed). Keys without one run with the
     * owner's default role, which an admin can change, so it is read every time. undefined if it cannot be read (unreachable, or 403
     * from an older API). A read in flight is shared (parallel calls do not each read /auth/roles).
     */
    let fixedRole: string | null | undefined
    let reading: Promise<string | null | undefined> | null = null
    /**
     * Whether the key may not write in strict mode (read_only of /auth/roles). If so, two_step tools are left out of the list
     * (calling them would get 403 api_key_write_not_allowed from the API; clearer than the AI trying and failing). Updated on every read.
     * This only hides tools: the API still enforces the restriction.
     */
    let readOnly = false
    const readRole = async (): Promise<string | null | undefined> => {
        const o = await RunAiTool(AiToolByName("get_current_role")!, baseCtx, {})
        const v = (o.ok ? o.value : null) as { readable?: boolean, active?: string | null, fixed?: boolean, read_only?: boolean } | null
        if (!v?.readable) { return undefined }
        readOnly = v.read_only === true
        if (v.fixed) { fixedRole = v.active ?? null }
        return v.active ?? null
    }
    const toolCtx = async (): Promise<AiToolContext> => {
        if (fixedRole !== undefined) { return { ...baseCtx, role: fixedRole } }
        reading ??= readRole().finally(() => { reading = null })
        return { ...baseCtx, role: await reading }
    }

    // Re-read /auth/roles before listing (read_only can change with a mode switch even when the key's role is fixed)
    server.setRequestHandler("tools/list", async () => {
        reading ??= readRole().finally(() => { reading = null })
        await reading
        return { tools: AI_TOOLS.filter(t => !(readOnly && t.confirm === "two_step")).map(McpToolOf) }
    })

    server.setRequestHandler("tools/call", async req => {
        const tool = AiToolByName(req.params.name)
        if (!tool) {
            return toolResultOf({ ok: false, error: { status: 404, reason: "unknown_tool", message: `No tool named ${req.params.name}.` } })
        }
        return toolResultOf(await RunAiTool(tool, await toolCtx(), req.params.arguments ?? {}))
    })

    server.setRequestHandler("resources/list", async () => ({
        resources: [
            ...STATIC_RESOURCES.map(({ uri, name, description }) => ({ uri, name, description, mimeType: "application/json" })),
            { uri: GUIDE_REFS_URI, name: "guide index", description: "Error codes and the guide section that explains each (\"<guide>#<section>\").", mimeType: "application/json" },
        ],
    }))

    server.setRequestHandler("resources/templates/list", async () => ({
        resourceTemplates: TEMPLATE_RESOURCES.map(({ uriTemplate, name, description }) => ({
            uriTemplate, name, description, mimeType: uriTemplate.startsWith("kazamap://guides/") ? "text/markdown" : "application/json",
        })),
    }))

    server.setRequestHandler("resources/read", async req => {
        const uri = req.params.uri
        const run = async (name: string, input: Record<string, unknown> = {}) => {
            const outcome = await RunAiTool(AiToolByName(name)!, await toolCtx(), input)
            if (!outcome.ok) { throw toolResourceError(outcome) }
            const { ok: _ok, ...rest } = outcome
            return jsonContents(uri, rest)
        }
        if (uri === GUIDE_REFS_URI) { return jsonContents(uri, { guides: GUIDE_IDS, refs: GUIDE_REFS, upgrade_refs: UPGRADE_GUIDE_REFS }) }
        const fixed = STATIC_RESOURCES.find(r => r.uri === uri)
        if (fixed) { return run(fixed.tool) }
        for (const t of TEMPLATE_RESOURCES) {
            const m = uri.match(t.pattern)
            if (!m) { continue }
            const target = t.read(m)
            if (target !== "guide") { return run(target.tool, target.input) }
            const id = decodeURIComponent(m[1]) as GuideId
            const text = GUIDE_IDS.includes(id) ? await loadGuide(id) : null
            if (text === null) { throw resourceError(RESOURCE_NOT_FOUND, `No guide named ${id}.`) }
            return { contents: [{ uri, mimeType: "text/markdown", text }] }
        }
        throw resourceError(RESOURCE_NOT_FOUND, `Unknown resource: ${uri}`)
    })

    return server
}
