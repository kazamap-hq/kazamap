// Mock AI for trying the in-app conversation in dev. It calls no real provider and runs no heavy local LLM.
//
// Answers with a fixed script in the shape of the Anthropic Messages API (POST /v1/messages). Set ai in the dev app.yaml to
//   provider: anthropic, api_key: anything (not checked), base_url: http://localhost:11500
// and the flow goes screen -> organization key relay (POST /ai/messages) -> real adapter -> here. Run it inside the api container
// (the dev api does not bind-mount api/tools, so copy it in; the port is env AI_MOCK_PORT, default 11500):
//   docker cp api/tools/ai_mock_server.ts kazamap-dev-api-1:/app/ && docker exec -d kazamap-dev-api-1 sh -c 'cd /app && npx tsx ai_mock_server.ts > /tmp/ai_mock.log 2>&1'
// The user's own key path (browser straight to each provider) cannot be pointed here, because the CSP connect-src allows only 3 providers.
//
// Script (chosen by words in the user's message; the trigger words are Japanese or English as noted):
//   demo            list_tables -> describe_table of the first table -> get_rows -> ends with a sentence (the "open" action opens it)
//   /tool name {..} calls that tool once with that input (JSON; {} when omitted)
//   (Japanese word for "side by side")  calls list_tables and list_layers in one reply
//   (Japanese word for "repeat")        keeps calling list_tables until stopped (to try the "continue?" limit)
//   (Japanese word for "slow")          answers after waiting 10 seconds (to try cancel)
//   (Japanese word for "markdown")      a reply mixing headings, bullets, code, tables and links with images and raw HTML that must not be shown (to try sanitizing)
//   anything else   returns the usage and the screen state sentence it received as it is
// A summary request (no tools, system starting with "You summarize") gets a mock summary marker and the head of the old messages.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

type Block = { type: string, [k: string]: any }
type Message = { role: "user" | "assistant", content: string | Block[] }

const PORT = Number(process.env.AI_MOCK_PORT ?? 11500)
const SLOW_MS = 10_000

let seq = 0
const id = (prefix: string) => `${prefix}${Date.now().toString(36)}_${seq++}`

const blocksOf = (m: Message): Block[] => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content)
const textOf = (m: Message) => blocksOf(m).filter(b => b.type === "text").map(b => String(b.text)).join("\n")

/** Whether the message contains the user's own words (a message after stopping at the limit holds them together with the "not executed" results). */
const hasText = (m: Message) => blocksOf(m).some(b => b.type === "text")

/** The current request (the last user message; messages with only tool results are skipped). */
const utteranceOf = (messages: Message[]): string => {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]
        if (m.role === "user" && hasText(m)) { return textOf(m) }
    }
    return ""
}

/** Tool results of the last message (names come from tool_use of the previous reply). */
const lastResults = (messages: Message[]): { name: string, output: any }[] => {
    const last = messages.at(-1)
    if (!last || last.role !== "user" || hasText(last)) { return [] }
    const calls = new Map(blocksOf(messages.at(-2) ?? { role: "assistant", content: [] }).filter(b => b.type === "tool_use").map(b => [b.id, b.name]))
    return blocksOf(last).filter(b => b.type === "tool_result").map(b => {
        let output: any = null
        try {
            output = JSON.parse(typeof b.content === "string" ? b.content : JSON.stringify(b.content))
        } catch {
            output = b.content
        }
        return { name: calls.get(b.tool_use_id) ?? "?", output }
    })
}

const text = (t: string) => ({ content: [{ type: "text", text: t }], stop_reason: "end_turn" })
const call = (...calls: [string, Record<string, unknown>][]) => ({
    content: calls.map(([name, input]) => ({ type: "tool_use", id: id("toolu_mock_"), name, input })),
    stop_reason: "tool_use",
})

const HELP = [
    "(A mock AI. It answers from a fixed script.)",
    "- \"demo\": calls tools in a row: the list of tables, then the first table's details, then rows",
    "- \"/tool <name> {JSON}\": calls that tool once",
    "- \"parallel\": calls two tools in one reply",
    "- \"repeat\": keeps calling tools (tests the limit)",
    "- \"slow\": waits 10 seconds before answering (tests cancelling)",
    "- \"markdown\": a Markdown reply (images and raw HTML should not be shown)",
].join("\n")

const MARKDOWN = [
    "## Heading",
    "**Bold** and *italic* and `code`.",
    "",
    "- Item 1",
    "- Item 2",
    "",
    "| Column | Value |",
    "|---|---|",
    "| a | 1 |",
    "",
    "```sql",
    "SELECT * FROM towns;",
    "```",
    "",
    "[A link outside kazamap](https://example.com/) and [a javascript link](javascript:alert(1))",
    "",
    "![image](https://example.com/leak.png?data=secret)",
    "",
    "<img src=x onerror=alert(1)> <script>alert(2)</script> <b>raw b</b>",
].join("\n")

const answer = (body: { system?: string, messages: Message[], tools?: { name: string }[] }) => {
    const messages = body.messages
    // Summary
    if (String(body.system ?? "").startsWith("You summarize")) {
        const t = textOf(messages.at(-1)!).replace(/^Summarize this conversation:\s*/, "")
        return text(`(mock summary) ${t.slice(0, 200).replace(/\s+/g, " ")}…`)
    }
    const said = utteranceOf(messages)
    const results = lastResults(messages)
    if (results.length) {
        const [r] = results.slice(-1)
        if (/repeat|繰り返し/i.test(said)) { return call(["list_tables", {}]) }
        if (/demo|デモ/i.test(said)) {
            if (r.name === "list_tables") {
                const first = r.output?.value?.tables?.[0]
                return first ? call(["describe_table", { uid: first.uid }]) : text("There are no tables.")
            }
            if (r.name === "describe_table" && r.output?.ok) {
                return call(["get_rows", { uid: r.output.value.uid }])
            }
            if (r.name === "get_rows" && r.output?.ok) {
                const n = r.output.rows_sent ?? r.output.value?.rows?.length ?? 0
                return text(`Read ${n} rows. "Open" in the tool result opens the table.`)
            }
        }
        const summary = results.map(x => `${x.name}：${JSON.stringify(x.output).slice(0, 300)}`).join("\n")
        return text(`Received the tool results.\n${summary}`)
    }
    const tool = said.match(/\/tool\s+([a-z_]+)\s*(\{[\s\S]*\})?/)
    if (tool) {
        let input: Record<string, unknown> = {}
        try {
            input = tool[2] ? JSON.parse(tool[2]) : {}
        } catch {
            return text("The input is not valid JSON.")
        }
        return call([tool[1], input])
    }
    if (/markdown|マークダウン/i.test(said)) { return text(MARKDOWN) }
    if (/demo|デモ/i.test(said)) { return call(["list_tables", {}]) }
    if (/parallel|並べて/i.test(said)) { return call(["list_tables", {}], ["list_layers", {}]) }
    if (/repeat|繰り返し/i.test(said)) { return call(["list_tables", {}]) }
    return text(`${HELP}\n\nReceived:\n${said}\n\nNumber of tools: ${body.tools?.length ?? 0}`)
}

const readBody = (req: IncomingMessage) => new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", c => chunks.push(c))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
})

const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
}

createServer(async (req, res) => {
    try {
        if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
            return send(res, 200, { data: [{ id: "mock" }] })
        }
        if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) { return send(res, 404, { error: { message: "not found" } }) }
        const body = JSON.parse(await readBody(req))
        if (/slow|遅く/i.test(utteranceOf(body.messages)) && !lastResults(body.messages).length) {
            await new Promise(r => setTimeout(r, SLOW_MS))
            if (res.destroyed) { return }
        }
        const reply = answer(body)
        console.log("[ai_mock]", body.messages.length, "messages →", reply.content.map((b: Block) => b.type === "tool_use" ? `tool_use ${b.name}` : "text").join(", "))
        send(res, 200, {
            id: id("msg_mock_"), type: "message", role: "assistant", model: body.model ?? "mock",
            ...reply,
            usage: { input_tokens: JSON.stringify(body).length >> 2, output_tokens: 10 },
        })
    } catch (e) {
        console.error("[ai_mock]", e)
        send(res, 500, { error: { message: "mock failed" } })
    }
}).listen(PORT, () => console.log(`[ai_mock] listening on ${PORT}`))
