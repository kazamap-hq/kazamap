import { getDialog } from "@_components/useDialog"
import { AppDataContext } from "@_data/index"
import { LoadAiUserKey } from "@_manager/ai_user_key"
import { CORE_GUIDE_LOCALE, LoadGuide } from "@_src/guides"
import { useAiChatLocale, useLocaleKey } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Alert, Autocomplete, Box, Button, CircularProgress, Collapse, Divider, IconButton, Link, MenuItem, Paper, Stack, TextField, Tooltip, Typography,
} from "@mui/material"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { AiMessage } from "kazamap-shared/ai"
import {
    AI_TOOL_CALLS_PER_TURN, AI_TOOL_USER_DECLINED, AI_TOOL_USER_WITHHELD, AppendUserParts, EmptyAiConversation, RunAiTurn,
    type AiConversation, type AiToolCallPart, type AiTurnEnd,
} from "kazamap-shared/ai/conversation"
import { AI_TOOLS, type AiTool, type AiToolContext, type AiToolOutcome } from "kazamap-shared/ai/tools"
import { AI_MODEL_CANDIDATES } from "kazamap-shared/setup/ai_models"
import type { AiAccessInfo, AiUserKeyProvider } from "kazamap-shared/types/ai"
import { Fragment, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, useContext, useEffect, useMemo, useRef, useState } from "react"
import {
    AI_ROLE_MARK, AI_SCREEN_MARK, AiChatSystem, AiChatTargetText, AiRoleChangeText, AiToolApi, ForgetRestoredAiChat, ParseAiRoleChange, RegisterAiChatStash, RelayChat,
    RenderAiMarkdown, RestoredAiChat, StoreAiChatModel, StoreAiChatTarget, StoredAiChatModel, StoredAiChatTarget, UserKeyChat,
    type AiChatPrompt, type AiChatTarget,
} from "./chat_api"
import { useAiChatTargets, useAiSecretLoader } from "./access"
import { AI_DRAFTS_KEY } from "./draft_api"
import { Paren } from "@_locales/punct"
import { useAuthRoles } from "../auth_roles"

// Conversation inside the screen: the content of the right side sheet.
// The conversation lives only in this component's memory (not on the server or in IndexedDB). It is not unmounted when the sheet closes, so it survives navigation and is lost on reload.
// The loop is shared/ai/conversation.ts. Tools just call the usual API with the usual permissions (AiToolApi).
// The destination is the organization key (relay) or the user's own key (direct from the browser). It can change only between the user's turns, never while running.
// open_url is never opened automatically: the user opens it with "Open" on the tool row.
// AI replies are rendered as sanitized Markdown (RenderAiMarkdown: no raw HTML, no images).
// Consent for what is sent: the destination is always shown at the top, and consent is asked at the start of a conversation and when the destination changes.
// Rows tools are asked about after they run and before the result is sent: Send / Don't send / Don't ask again in this conversation ("Send" covers that tool only; strict mode asks every time and does not offer the last).
// In strict mode the second call of a two_step tool (confirm: true) goes through only via the user's Run button (simple mode relies on the AI's own confirm).
// Tool calls and results are kept collapsed as "what was given to the AI" (open to see everything). When the role changes, a line is added before the next message and also given to the AI.

const styles = {
    root: {
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
    },
    head: {
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
        padding: "0.5rem 0.5rem 0.5rem 1rem",
    },
    log: {
        flex: 1,
        minHeight: 0,
        overflowY: "auto",
        padding: "0.75rem 1rem",
        display: "flex",
        flexDirection: "column",
        gap: "0.5rem",
    },
    bubble: {
        padding: "0.5rem 0.75rem",
        borderRadius: "12px",
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
        maxWidth: "100%",
    },
    tool: {
        display: "flex",
        alignItems: "center",
        gap: "0.5rem",
        flexWrap: "wrap",
        paddingInlineStart: "0.25rem",
    },
    sent: {
        margin: 0,
        maxHeight: "16rem",
        overflow: "auto",
        fontSize: "0.75rem",
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
    },
    foot: {
        display: "flex",
        gap: "0.5rem",
        alignItems: "flex-end",
        padding: "0.5rem",
    },
} satisfies StyleSet

/** Which of relay and own key can be used (own keys are only providers registered on this device) */
type ToolOutput = { ok?: boolean, open_url?: unknown, rows_sent?: unknown, value?: { dry_run?: unknown }, error?: { reason?: unknown } }

/** What the user is being asked (rows tools before sending, the second call of a two_step in strict mode, before inspect_source fetches) */
interface AiAsk {
    id: string
    kind: "send" | "run" | "fetch"
    tool: AiTool
    call: AiToolCallPart
    outcome?: AiToolOutcome
}

const json = (v: unknown) => JSON.stringify(v, null, 2)

/** Tool by which the kazamap server fetches an external URL (always asked before running) */
const FETCH_TOOLS = ["inspect_source"]

/**
 * Screen caches to reload after a two_step write (confirm: true) ran, so the lists do not stay stale when the AI creates or deletes maps, layers, etc.
 * ['maps'] covers both the list and the open map's contents (same as the reload on returning to the tab; unsaved changes are kept per map)
 */
const WRITE_REFRESH: Record<string, string[][]> = {
    edit_rows: [["rows"], ["table"]],
    update_table_meta: [["tables"], ["table"]],
    refresh_table: [["rows"], ["table"]],
    scan_tables: [["tables"]],
    cancel_import: [["imports"]],
    rename_layer: [["layers"], ["maps"]],
    save_query_layer: [["layers"]],
    create_layer: [["layers"]],
    update_layer_tags: [["layers"]],
    duplicate_layer: [["layers"]],
    delete_layer: [["layers"], ["maps"]],
    create_map: [["maps"]],
    update_map: [["maps"]],
    delete_map: [["maps"]],
}

/** Tool call id -> result (output of tool_result) */
const resultsOf = (messages: AiMessage[]) => {
    const map = new Map<string, ToolOutput>()
    for (const m of messages) {
        for (const p of m.parts) {
            if (p.type === "tool_result") { map.set(p.id, p.output as ToolOutput) }
        }
    }
    return map
}

/** Reads the path line from the screen state text */
const screenPathOf = (text: string) => text.split("\n").find(l => l.startsWith("path: "))?.slice("path: ".length) ?? ""

/**
 * When a link in a reply is pressed: if it is not the same origin, show the host and URL and ask before opening (stops a link that carries row values in
 * its URL from sending them outside). Middle click (auxclick) is handled the same way
 */
const confirmLink = async (e: ReactMouseEvent, L: ReturnType<typeof useAiChatLocale>) => {
    const a = (e.target as HTMLElement | null)?.closest?.("a")
    if (!a) { return }
    e.preventDefault()
    let url: URL
    try {
        url = new URL(a.href)
    } catch {
        return
    }
    if (url.origin !== window.location.origin
        && !await getDialog().confirm(L.link_confirm.text.replace("{host}", url.host).replace("{url}", url.href), { title: L.link_confirm.title, okLabel: L.link_confirm.open })) {
        return
    }
    window.open(url.href, "_blank", "noopener,noreferrer")
}

/** Markdown of the AI reply (plain text until it is loaded) */
const AiMarkdown = ({ text }: { text: string }) => {
    const L = useAiChatLocale()
    const html = useQuery({ queryKey: ["ai", "chat", "markdown", text], queryFn: () => RenderAiMarkdown(text), staleTime: Infinity, gcTime: 60_000 })
    if (!html.data) { return <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>{text}</Typography> }
    return (
        <Typography
            variant="body2"
            component="div"
            onClick={e => void confirmLink(e, L)}
            onAuxClick={e => { if (e.button === 1) { void confirmLink(e, L) } }}
            sx={{
                "& > :first-of-type": { mt: 0 }, "& > :last-child": { mb: 0 }, "& p, & ul, & ol, & pre, & blockquote, & table": { my: 0.75 },
                "& ul, & ol": { pl: 2.5 }, "& pre": { overflowX: "auto", p: 1, borderRadius: 1, bgcolor: "action.selected" },
                "& code": { fontFamily: "monospace", fontSize: "0.85em" }, "& a": { color: "primary.main" },
                "& table": { borderCollapse: "collapse", display: "block", overflowX: "auto" }, "& th, & td": { border: 1, borderColor: "divider", px: 0.75, py: 0.25 },
                "& h1, & h2, & h3, & h4, & h5, & h6": { fontSize: "1em", fontWeight: 700, my: 0.75 },
            }}
            // RenderAiMarkdown restricts output to fixed tags and attributes
            dangerouslySetInnerHTML={{ __html: html.data }}
        />
    )
}

export interface AiChatPanelProps {
    info: AiAccessInfo | null | undefined
    /** Text describing the current screen state (AiScreenText). Attached to the user's message when it differs from the last one sent */
    screen: string
    /** Current role (attached to tool results) */
    role: string | null | undefined
    onOpenUrl: (url: string) => void
    onClose: () => void
    /** Opens with a fixed text (when seq increases, text is sent) */
    prompt?: AiChatPrompt | null
}

export const AiChatPanel = ({ info, screen, role, onOpenUrl, onClose, prompt }: AiChatPanelProps) => {
    const L = useAiChatLocale()
    const locale = useLocaleKey()
    const { state } = useContext(AppDataContext)
    const uid = state.user?.uid
    const load = useAiSecretLoader()
    const queryClient = useQueryClient()
    const targets = useAiChatTargets(info)
    const roles = useAuthRoles().data
    const strict = !!roles?.strict
    // The role line is shown only to users who can switch roles (same condition as the switcher at the top of the screen)
    const roleSwitchable = !!roles && (roles.strict || roles.roles.length >= 2)

    // After a role switch reload, start from the stashed conversation
    const [stash] = useState(() => RestoredAiChat(uid))
    useEffect(() => ForgetRestoredAiChat(), [])
    const [conversation, setConversation] = useState<AiConversation>(() => stash?.conversation ?? EmptyAiConversation())
    const [running, setRunning] = useState(false)
    /** Running tool calls (reads run side by side, so there can be several) */
    const [runningCalls, setRunningCalls] = useState<ReadonlySet<string>>(() => new Set())
    const [end, setEnd] = useState<AiTurnEnd | { type: "key", reason: "key_missing" | "key_stale" } | null>(null)
    const [input, setInput] = useState("")
    const [chosen, setChosen] = useState<AiChatTarget | null>(StoredAiChatTarget)
    const [models, setModels] = useState<Partial<Record<AiUserKeyProvider, string>>>({})
    const [summaryOpen, setSummaryOpen] = useState(false)
    /** Destinations consented to (consentKeyOf; per conversation, asked again when the destination changes) */
    const [consented, setConsented] = useState<string | null>(stash?.consented ?? null)
    /** Rows tools that are not asked about (all = not asked again in this conversation, tools = tools for which "Send" was chosen). Simple mode only */
    const sendPolicy = useRef({ all: stash?.sendPolicy.all ?? false, tools: new Set(stash?.sendPolicy.tools ?? []) })
    const [asks, setAsks] = useState<AiAsk[]>([])
    const answers = useRef(new Map<string, (ok: boolean) => void>())
    /** Tool call whose "what was given to the AI" is open */
    const [openCalls, setOpenCalls] = useState<ReadonlySet<string>>(() => new Set())
    /** Role switches not yet given to the AI (attached before the next message) */
    const [roleChange, setRoleChange] = useState<{ from: string | null, to: string | null } | null>(null)
    const knownRole = useRef<string | null | undefined>(stash ? stash.role : undefined)
    /** Current run (detached by a new conversation or unmount; the result of a detached run is not put back on screen) */
    const abort = useRef<AbortController | null>(null)
    /** Promise of the current run (a role switch waits for the running tools to finish) */
    const runDone = useRef<Promise<void> | null>(null)
    /** From pressing Send until the run starts (pressing twice while the consent dialog is open runs once) */
    const busy = useRef(false)
    /** Screen state last sent to the AI (sent at the start of a conversation and after navigating) */
    const sentScreen = useRef<string | null>(stash?.sentScreen ?? null)
    const logRef = useRef<HTMLDivElement | null>(null)

    // Default is the organization key. If the last chosen one is usable, that is used
    const target: AiChatTarget | null = chosen && targets.includes(chosen) ? chosen : targets[0] ?? null
    const model = target === "org" ? info?.org.model ?? "" : target ? models[target] ?? StoredAiChatModel(target) : ""

    useEffect(() => {
        logRef.current?.scrollTo({ top: logRef.current.scrollHeight })
    }, [conversation, running, end, asks, roleChange])

    // The role changed (the reload from this tab's switch, or a switch in another tab). Cleared when it is switched back
    useEffect(() => {
        if (role === undefined) { return }
        const before = knownRole.current
        knownRole.current = role
        if (before === undefined || before === role) { return }
        setRoleChange(prev => {
            const from = prev ? prev.from : before
            return from === role ? null : { from, to: role }
        })
    }, [role])

    // Stash the conversation only while the role switch reloads the page (nothing to stash if there is no conversation)
    useEffect(() => RegisterAiChatStash({
        running: () => !!abort.current,
        stop: async () => {
            abort.current?.abort()
            await runDone.current
        },
        stash: () => {
            if (!conversation.messages.length || !uid) { return null }
            return {
                at: Date.now(),
                uid,
                // If the sheet is closed (display: none), restore it closed
                open: !!logRef.current?.offsetParent,
                conversation,
                consented,
                sendPolicy: { all: sendPolicy.current.all, tools: [...sendPolicy.current.tools] },
                sentScreen: sentScreen.current,
                role,
            }
        },
    }), [conversation, consented, role, uid])

    // Stop on sign-out etc. (a pending question also ends as "Stop")
    useEffect(() => () => abort.current?.abort(), [])

    const results = useMemo(() => resultsOf(conversation.messages), [conversation.messages])

    /** Asks the user and waits for the answer (cancelling counts as "Stop") */
    const ask = (a: AiAsk, signal: AbortSignal) => new Promise<boolean>(resolve => {
        if (signal.aborted) {
            resolve(false)
            return
        }
        const done = (ok: boolean) => {
            answers.current.delete(a.id)
            signal.removeEventListener("abort", onAbort)
            setAsks(prev => prev.filter(x => x.id !== a.id))
            resolve(ok)
        }
        const onAbort = () => done(false)
        signal.addEventListener("abort", onAbort)
        answers.current.set(a.id, done)
        setAsks(prev => [...prev, a])
    })

    /** Answer for rows tools ("Send" = that tool only, "Don't ask again" = all tools in this conversation; also resolves pending asks for the same tool) */
    const answerSend = (a: AiAsk, choice: "send" | "withhold" | "always") => {
        if (choice === "withhold") {
            answers.current.get(a.id)?.(false)
            return
        }
        if (!strict) {
            if (choice === "always") { sendPolicy.current.all = true }
            sendPolicy.current.tools.add(a.tool.name)
        }
        const pass = strict ? [a] : asks.filter(x => x.kind === "send" && (choice === "always" || x.tool.name === a.tool.name))
        for (const x of pass) { answers.current.get(x.id)?.(true) }
    }

    /**
     * Name of the consent record. For the organization key it goes down to the provider (asks again if the administrator changes it; a model-only change does not ask).
     * For the user's own key it is the provider (the user chooses the model)
     */
    const consentKeyOf = (t: AiChatTarget) => (t === "org" ? `org:${info?.org.provider ?? ""}` : t)

    /** Asks for consent to the destination before sending (at the start of a conversation and when the destination changes) */
    const ensureConsent = async (): Promise<boolean> => {
        if (!target) { return false }
        if (consented === consentKeyOf(target)) { return true }
        const ok = await getDialog().confirm(L.consent.replace("{target}", targetText(target)), { title: L.consent_title, okLabel: L.consent_ok })
        if (ok) { setConsented(consentKeyOf(target)) }
        return ok
    }

    /** Runs after consent (send, resume). A second press before the run starts is dropped */
    const start = async (make: () => AiConversation) => {
        if (busy.current || abort.current) { return }
        busy.current = true
        try {
            if (!await ensureConsent()) { return }
            const done = run(make())
            runDone.current = done
            await done
        } finally {
            busy.current = false
        }
    }

    const run = async (from: AiConversation) => {
        if (!target || !uid) { return }
        setRunning(true)
        setEnd(null)
        const controller = new AbortController()
        abort.current = controller
        // A run detached by a new conversation or unmount does not write screen state (so a discarded conversation does not come back)
        const live = () => abort.current === controller
        try {
            let chat = RelayChat
            if (target !== "org") {
                // The user's own key is decrypted just before the call. It is held only by chat inside this function
                const loaded = await LoadAiUserKey(uid, target, load)
                if (loaded.status !== "ok") {
                    if (live()) { setEnd({ type: "key", reason: loaded.status === "none" ? "key_missing" : "key_stale" }) }
                    return
                }
                chat = UserKeyChat(target, loaded.apiKey)
            }
            const ctx: AiToolContext = {
                api: AiToolApi,
                origin: window.location.origin,
                role,
                loadGuide: id => LoadGuide(id, CORE_GUIDE_LOCALE).then(g => g?.markdown ?? null),
            }
            const r = await RunAiTurn({
                chat, model, system: AiChatSystem(locale, L.open_link), tools: AI_TOOLS, ctx, conversation: from, signal: controller.signal,
                onChange: c => { if (live()) { setConversation(c) } },
                onToolStart: c => { if (live()) { setRunningCalls(prev => new Set(prev).add(c.id)) } },
                onToolEnd: c => live() && setRunningCalls(prev => {
                    const next = new Set(prev)
                    next.delete(c.id)
                    return next
                }),
                // In strict mode the second call of a two_step goes through via the user's button. inspect_source always shows the URL to fetch and asks, in both modes
                // (the kazamap server fetches the URL, so a value read earlier could be exfiltrated in the URL; asking before sending is too late)
                beforeRun: (call, tool) => {
                    if (FETCH_TOOLS.includes(tool.name)) { return ask({ id: `fetch:${call.id}`, kind: "fetch", tool, call }, controller.signal) }
                    const confirmed = tool.confirm === "two_step" && (call.input as Record<string, unknown> | null)?.confirm === true
                    return strict && confirmed ? ask({ id: `run:${call.id}`, kind: "run", tool, call }, controller.signal) : Promise.resolve(true)
                },
                // Called after a tool runs. When a two_step write is done, reload the lists on screen (WRITE_REFRESH).
                // Tools returning rows are asked about after they run and before the result is sent. Failed results have no row values, so they are not asked
                beforeSend: (call, tool, outcome) => {
                    if (tool.confirm === "two_step" && outcome.ok && (call.input as Record<string, unknown> | null)?.confirm === true) {
                        for (const queryKey of WRITE_REFRESH[tool.name] ?? []) { void queryClient.invalidateQueries({ queryKey }) }
                    }
                    // A new draft shows its notice on the layer and map screens
                    if (tool.confirm === "draft" && outcome.ok) { void queryClient.invalidateQueries({ queryKey: AI_DRAFTS_KEY }) }
                    if (tool.sends !== "rows" || !outcome.ok) { return Promise.resolve(true) }
                    if (!strict && (sendPolicy.current.all || sendPolicy.current.tools.has(tool.name))) { return Promise.resolve(true) }
                    return ask({ id: `send:${call.id}`, kind: "send", tool, call, outcome }, controller.signal)
                },
            })
            if (live()) { setEnd(r.end) }
        } catch (e) {
            console.error("[AiChat]", e)
            if (live()) { setEnd({ type: "error", reason: "ai_failed", status: 0, message: "" }) }
        } finally {
            if (live()) {
                abort.current = null
                setRunningCalls(new Set())
                setRunning(false)
            }
        }
    }

    /** Sends the user's message (from the input = send, fixed text = prompt) */
    const sendText = (text: string, clearInput: boolean) => {
        if (!text || !target) { return }
        void start(() => {
            const parts = [
                ...(roleChange && roleSwitchable && conversation.messages.length ? [{ type: "text" as const, text: AiRoleChangeText(roleChange.from, roleChange.to) }] : []),
                ...(sentScreen.current === screen ? [] : [{ type: "text" as const, text: screen }]),
                { type: "text" as const, text },
            ]
            sentScreen.current = screen
            setRoleChange(null)
            const next = AppendUserParts(conversation, parts)
            setConversation(next)
            if (clearInput) { setInput("") }
            return next
        })
    }
    const send = () => sendText(input.trim(), true)

    // Opened with a fixed text (e.g. "Ask AI" on an import failure): the same seq is handled once. With no destination, or while a reply is pending, the text goes to the input for the user to decide.
    // sendText is recreated on every render, so keep the latest in a ref (putting it in the effect deps would rerun the effect every time)
    const latestSend = useRef(sendText)
    useEffect(() => { latestSend.current = sendText })
    const promptSeq = useRef(0)
    useEffect(() => {
        if (!prompt || prompt.seq === promptSeq.current) { return }
        promptSeq.current = prompt.seq
        if (!target || abort.current) { setInput(prompt.text); return }
        latestSend.current(prompt.text, false)
    }, [prompt, target])

    /** Continue / retry (asks for consent again if the destination changed) */
    const resume = () => void start(() => conversation)

    const newChat = async () => {
        if (conversation.messages.length && !await getDialog().confirm(L.new_chat_confirm)) { return }
        // If running, cancel and detach it (tools run to the end, but their results go only to the discarded conversation)
        abort.current?.abort()
        abort.current = null
        runDone.current = null
        setRunning(false)
        setRunningCalls(new Set())
        setConversation(EmptyAiConversation())
        setEnd(null)
        setSummaryOpen(false)
        setConsented(null)
        setRoleChange(null)
        setOpenCalls(new Set())
        sendPolicy.current = { all: false, tools: new Set() }
        sentScreen.current = null
    }

    const chooseTarget = (t: AiChatTarget) => {
        setChosen(t)
        StoreAiChatTarget(t)
    }
    const chooseModel = (p: AiUserKeyProvider, m: string) => {
        setModels(prev => ({ ...prev, [p]: m }))
        if (m.trim()) { StoreAiChatModel(p, m.trim()) }
    }

    /** Destination name (organization key: provider and model; the user's own key model is a separate field next to it) */
    const targetLabel = (t: AiChatTarget) => AiChatTargetText(L, info, t)
    /** Destination shown in the consent text (includes the model for the user's own key) */
    const targetText = (t: AiChatTarget) => AiChatTargetText(L, info, t, t === "org" ? undefined : models[t] ?? StoredAiChatModel(t))

    const toggleCall = (id: string) => setOpenCalls(prev => {
        const next = new Set(prev)
        if (!next.delete(id)) { next.add(id) }
        return next
    })

    const askView = (a: AiAsk) => {
        if (a.kind === "fetch") {
            const raw = (a.call.input as { url?: unknown } | null)?.url
            const url = typeof raw === "string" ? raw : ""
            const host = (() => {
                try {
                    return new URL(url).host
                } catch {
                    return url
                }
            })()
            return (
                <Alert severity="warning">
                    <Typography variant="body2">{L.ask_fetch.text.replace("{name}", a.call.name).replace("{host}", host)}</Typography>
                    <Box component="pre" style={styles.sent}>{url}</Box>
                    <Stack direction="row" spacing={0.5} sx={{ mt: 0.5 }}>
                        <Button color="warning" variant="contained" size="small" onClick={() => answers.current.get(a.id)?.(true)}>{L.ask_fetch.run}</Button>
                        <Button color="inherit" size="small" onClick={() => answers.current.get(a.id)?.(false)}>{L.ask_fetch.cancel}</Button>
                    </Stack>
                </Alert>
            )
        }
        if (a.kind === "run") {
            return (
                <Alert severity="warning">
                    <Typography variant="body2">{L.ask_run.text.replace("{name}", a.call.name)}</Typography>
                    <Box component="pre" style={styles.sent}>{json(a.call.input)}</Box>
                    <Stack direction="row" spacing={0.5} sx={{ mt: 0.5 }}>
                        <Button color="warning" variant="contained" size="small" onClick={() => answers.current.get(a.id)?.(true)}>{L.ask_run.run}</Button>
                        <Button color="inherit" size="small" onClick={() => answers.current.get(a.id)?.(false)}>{L.ask_run.cancel}</Button>
                    </Stack>
                </Alert>
            )
        }
        const rows = a.outcome?.ok ? a.outcome.rows_sent : undefined
        return (
            <Alert severity="info">
                <Typography variant="body2">
                    {(rows === undefined ? L.ask_send.text : L.ask_send.text_rows.replace("{rows}", String(rows))).replace("{name}", a.call.name)}
                </Typography>
                <Box component="pre" style={styles.sent}>{json(a.outcome)}</Box>
                <Stack direction="row" spacing={0.5} sx={{ mt: 0.5, flexWrap: "wrap" }}>
                    <Button size="small" variant="contained" onClick={() => answerSend(a, "send")}>{L.ask_send.send}</Button>
                    <Button size="small" onClick={() => answerSend(a, "withhold")}>{L.ask_send.withhold}</Button>
                    {/* Not shown in strict mode (it always asks) */}
                    {!strict && <Button size="small" onClick={() => answerSend(a, "always")}>{L.ask_send.always}</Button>}
                </Stack>
            </Alert>
        )
    }

    const toolLine = (call: AiToolCallPart) => {
        const out = results.get(call.id)
        const reason = typeof out?.error?.reason === "string" ? out.error.reason : ""
        const waiting = asks.filter(a => a.call.id === call.id)
        // Calls the user stopped (not run, not sent) are not shown in the failure color
        const quiet = ["not_run", AI_TOOL_USER_DECLINED, AI_TOOL_USER_WITHHELD].includes(reason)
        const status = waiting.length ? L.tool_waiting
            : runningCalls.has(call.id)
                ? <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}><CircularProgress size={12} /><span>{L.tool_running}</span></Stack>
                : !out ? null
                    : out.ok ? (out.value?.dry_run === true ? L.tool_dry_run : L.tool_ok)
                        : reason === "not_run" ? L.tool_not_run
                            : reason === AI_TOOL_USER_DECLINED ? L.tool_declined
                                : reason === AI_TOOL_USER_WITHHELD ? L.tool_withheld : L.tool_error.replace("{reason}", reason)
        const url = typeof out?.open_url === "string" ? out.open_url : null
        const rows = typeof out?.rows_sent === "number" ? out.rows_sent : null
        const opened = openCalls.has(call.id)
        return (
            <Box key={call.id}>
                <Box style={styles.tool}>
                    <Typography variant="caption" color="text.secondary">{L.tool.replace("{name}", call.name)}</Typography>
                    {status && <Typography variant="caption" color={out && !out.ok && !quiet ? "error" : "text.secondary"} component="div">{status}</Typography>}
                    {url && (
                        <Link component="button" variant="caption" onClick={() => onOpenUrl(url)}>{L.open_link}</Link>
                    )}
                    {/* What was given to the AI (open to see everything; the heading shows the number of lines sent) */}
                    {out && (
                        <Link component="button" variant="caption" color="text.secondary" onClick={() => toggleCall(call.id)}>
                            {rows === null ? L.sent_content : L.sent_content_rows.replace("{rows}", String(rows))}{Paren(opened ? L.sent_hide : L.sent_show)}
                        </Link>
                    )}
                </Box>
                {out && (
                    <Collapse in={opened} unmountOnExit>
                        <Paper variant="outlined" sx={{ p: 1, mt: 0.5 }}>
                            <Typography variant="caption" color="text.secondary">{L.sent_input}</Typography>
                            <Box component="pre" style={styles.sent}>{json(call.input)}</Box>
                            <Typography variant="caption" color="text.secondary">{L.sent_output}</Typography>
                            <Box component="pre" style={styles.sent}>{json(out)}</Box>
                        </Paper>
                    </Collapse>
                )}
                {waiting.map(a => <Box key={a.id} sx={{ mt: 0.5 }}>{askView(a)}</Box>)}
            </Box>
        )
    }

    const roleLine = (key: string, from: string | null, to: string | null) => (
        <Stack key={key} direction="row" spacing={0.5} sx={{ alignItems: "center", alignSelf: "center" }}>
            <Icon.Swap fontSize="small" color="action" />
            <Typography variant="caption" color="text.secondary">
                {L.role_changed.replace("{from}", from ?? L.role_none).replace("{to}", to ?? L.role_none)}
            </Typography>
        </Stack>
    )

    const messageView = (m: AiMessage, i: number) => {
        if (m.role === "user") {
            return m.parts.map((p, j) => {
                if (p.type !== "text") { return null }
                if (p.text.startsWith(AI_ROLE_MARK)) {
                    const { from, to } = ParseAiRoleChange(p.text)
                    return roleLine(`${i}-${j}`, from, to)
                }
                if (p.text.startsWith(AI_SCREEN_MARK)) {
                    return <Typography key={`${i}-${j}`} variant="caption" color="text.secondary">{L.screen.replace("{path}", screenPathOf(p.text))}</Typography>
                }
                return (
                    <Box key={`${i}-${j}`} style={{ ...styles.bubble, alignSelf: "flex-end" }} sx={{ bgcolor: "secondary.container", color: "secondary.onContainer" }}>
                        <Typography variant="body2">{p.text}</Typography>
                    </Box>
                )
            })
        }
        return m.parts.map((p, j) => {
            if (p.type === "tool_call") { return toolLine(p) }
            if (p.type !== "text" || !p.text) { return null }
            return (
                <Box key={`${i}-${j}`} style={{ ...styles.bubble, alignSelf: "flex-start", whiteSpace: "normal" }} sx={{ bgcolor: "action.hover" }}>
                    <AiMarkdown text={p.text} />
                </Box>
            )
        })
    }

    const endView = () => {
        if (!end || running) { return null }
        if (end.type === "limit") {
            return (
                <Alert severity="info" action={<Button color="inherit" size="small" onClick={resume}>{L.continue}</Button>}>
                    {L.limit.replace("{count}", String(AI_TOOL_CALLS_PER_TURN))}
                </Alert>
            )
        }
        if (end.type === "aborted") { return <Typography variant="caption" color="text.secondary">{L.aborted}</Typography> }
        if (end.type === "end") {
            const text = end.stop === "max_tokens" ? L.stops.max_tokens : end.stop === "refused" ? L.stops.refused : end.stop === "other" ? L.stops.other : null
            return text ? <Alert severity="warning">{text}</Alert> : null
        }
        const errors = L.errors as Record<string, string>
        const text = end.type === "key" ? errors[end.reason]
            // The relay's reason (ai_disabled, invalid_request) ends up in message
            : errors[end.message] ?? errors[end.reason] ?? errors.ai_failed
        return (
            <Alert severity="error" action={end.type === "error" ? <Button color="inherit" size="small" onClick={resume}>{L.retry}</Button> : undefined}>
                {text}
            </Alert>
        )
    }

    return (
        <Box style={styles.root} data-tour="ai.chat">
            <Box style={styles.head}>
                <Stack direction="row" sx={{ alignItems: "center" }}>
                    <Typography variant="subtitle1" sx={{ fontWeight: 700, flex: 1 }}>{L.title}</Typography>
                    <Tooltip title={L.new_chat}>
                        <span><IconButton size="small" aria-label={L.new_chat} onClick={() => void newChat()} disabled={!conversation.messages.length}><Icon.NewChat fontSize="small" /></IconButton></span>
                    </Tooltip>
                    <Tooltip title={L.close}>
                        <IconButton size="small" aria-label={L.close} onClick={onClose}><Icon.Close fontSize="small" /></IconButton>
                    </Tooltip>
                </Stack>
                {targets.length > 0 && target && (
                    <Stack direction="row" spacing={1}>
                        <TextField
                            select size="small" label={L.target} value={target} disabled={running}
                            onChange={e => chooseTarget(e.target.value as AiChatTarget)}
                            sx={{ flex: 1, minWidth: 0 }}
                        >
                            {targets.map(t => <MenuItem key={t} value={t}>{targetLabel(t)}</MenuItem>)}
                        </TextField>
                        {target !== "org" && (
                            <Autocomplete
                                freeSolo size="small" disabled={running}
                                options={AI_MODEL_CANDIDATES[target].map(c => c.id)}
                                inputValue={model}
                                onInputChange={(_e, v) => chooseModel(target, v)}
                                renderInput={params => <TextField {...params} label={L.model} />}
                                sx={{ flex: 1, minWidth: 0 }}
                            />
                        )}
                    </Stack>
                )}
            </Box>
            <Divider />
            <Box ref={logRef} style={styles.log}>
                {!targets.length && <Alert severity="info">{L.no_target}</Alert>}
                {targets.length > 0 && !conversation.messages.length && <Typography variant="body2" color="text.secondary">{L.empty}</Typography>}
                {conversation.messages.map((m, i) => (
                    <Fragment key={i}>
                        {conversation.summary?.from === i && (
                            <Box>
                                <Divider textAlign="center">
                                    <Link component="button" variant="caption" onClick={() => setSummaryOpen(v => !v)}>
                                        {L.summary}{Paren(summaryOpen ? L.summary_hide : L.summary_show)}
                                    </Link>
                                </Divider>
                                <Collapse in={summaryOpen}>
                                    <Paper variant="outlined" sx={{ p: 1, mt: 0.5 }}>
                                        <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>{conversation.summary.text}</Typography>
                                    </Paper>
                                </Collapse>
                            </Box>
                        )}
                        {messageView(m, i)}
                    </Fragment>
                ))}
                {/* Role switches not yet given to the AI (attached before the next message) */}
                {roleChange && roleSwitchable && conversation.messages.length > 0 && roleLine("pending-role", roleChange.from, roleChange.to)}
                {running && !runningCalls.size && (
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                        <CircularProgress size={14} />
                        <Typography variant="caption" color="text.secondary">{L.thinking}</Typography>
                    </Stack>
                )}
                {endView()}
            </Box>
            <Divider />
            <Box style={styles.foot}>
                <TextField
                    multiline maxRows={8} size="small" fullWidth
                    placeholder={L.placeholder}
                    slotProps={{ htmlInput: { "data-tour": "ai.input" } }}
                    value={input}
                    disabled={!target}
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault()
                            send()
                        }
                    }}
                />
                {running
                    ? <Tooltip title={L.stop}><IconButton aria-label={L.stop} color="error" onClick={() => abort.current?.abort()}><Icon.Stop /></IconButton></Tooltip>
                    : <Tooltip title={L.send}><span><IconButton aria-label={L.send} color="primary" disabled={!input.trim() || !target} onClick={send}><Icon.Send /></IconButton></span></Tooltip>}
            </Box>
        </Box>
    )
}

/** Minimum width when docked, and maximum ratio to the window */
export const AI_CHAT_MIN_WIDTH = 320
export const AI_CHAT_MAX_RATIO = 0.6

export interface AiChatSheetProps extends AiChatPanelProps {
    open: boolean
    /** Overlay on a narrow window (docked on a wide one) */
    overlay: boolean
    /** Width when docked (px) */
    width: number
    /** Called while dragging the divider (px from the window's left edge). Docked mode only */
    onDragTo: (clientX: number) => void
}

/**
 * Right-edge side sheet (M3 side sheet). On a wide window it sits next to the main view (which shrinks); on a narrow window it overlays.
 * Not unmounted when closed (keeps the conversation). The caller does not render it until it has been opened once
 */
export const AiChatSheet = ({ open, overlay, width, onDragTo, ...panel }: AiChatSheetProps) => {
    const startDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
        e.preventDefault()
        const target = e.currentTarget
        target.setPointerCapture(e.pointerId)
        const move = (ev: PointerEvent) => onDragTo(ev.clientX)
        const up = () => {
            target.removeEventListener("pointermove", move)
            target.removeEventListener("pointerup", up)
            target.removeEventListener("pointercancel", up)
        }
        target.addEventListener("pointermove", move)
        target.addEventListener("pointerup", up)
        target.addEventListener("pointercancel", up)
    }
    // Same tree whether docked or overlaid (swapping the container would recreate AiChatPanel and lose the conversation)
    return (
        <Box
            role="complementary"
            sx={overlay
                ? {
                    display: open ? "flex" : "none", position: "fixed", top: 48, right: 0, bottom: 0, width: "min(100vw, 26rem)", zIndex: 1200,
                    borderRadius: "16px 0 0 16px", overflow: "hidden", bgcolor: "background.paper", boxShadow: 8,
                }
                : { display: open ? "flex" : "none", position: "relative", flexShrink: 0, width, borderRadius: "16px", overflow: "hidden", bgcolor: "background.paper" }}
        >
            {!overlay && (
                <Box
                    onPointerDown={startDrag}
                    sx={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 6, cursor: "col-resize", zIndex: 1, "&:hover": { bgcolor: "action.hover" } }}
                />
            )}
            <Box sx={{ flex: 1, minWidth: 0 }}>
                <AiChatPanel {...panel} />
            </Box>
        </Box>
    )
}
