import { API_BASE_URL } from "@_manager/api"
import { RenderMarkdown } from "@_components/markdown"
import { AI_CHAT_ERRORS, AiChatError, ProviderChat, type AiChat, type AiChatErrorReason, type AiChatResult } from "kazamap-shared/ai"
import type { AiConversation } from "kazamap-shared/ai/conversation"
import { FetchApiCaller } from "kazamap-shared/ai/tools"
import { AI_MODEL_CANDIDATES } from "kazamap-shared/setup/ai_models"
import { AI_USER_KEY_PROVIDERS, type AiAccessInfo, type AiRelayRequest, type AiUserKeyProvider } from "kazamap-shared/types/ai"
import { readStorage, writeStorage } from "../pane_layout"
import { ListSeparator } from "@_locales/punct"

// Destination of the in-screen conversation (ai_chat.tsx) and its remembered settings. Not a component (react-refresh)

/** Destination: the organization key (relay) or a provider of the user's own key */
export type AiChatTarget = "org" | AiUserKeyProvider

/**
 * Opens the side sheet with a fixed text (e.g. "Ask AI" on an import failure card). When seq increases, the conversation panel sends text as
 * the user's message (consent to the destination is asked as at the start of a conversation). If the AI is replying or there is no destination yet, text only goes into the input
 */
export interface AiChatPrompt {
    seq: number
    text: string
}

/** Destination name (organization key: provider and model; the user's own key adds " / model" only when model is passed = the consent text) */
export const AiChatTargetText = (
    L: { targets: Record<AiChatTarget, string>, providers: Record<string, string> }, info: AiAccessInfo | null | undefined, t: AiChatTarget, model?: string,
): string => {
    if (t !== "org") { return model ? `${L.targets[t]}${ListSeparator()}${model}` : L.targets[t] }
    const provider = info?.org.provider ? L.providers[info.org.provider] ?? info.org.provider : ""
    return L.targets.org.replace("{provider}", [provider, info?.org.model].filter(Boolean).join(ListSeparator()))
}

/** kazamap API called by tools (cookie session; CSRF passes via Sec-Fetch-Site) */
export const AiToolApi = FetchApiCaller(API_BASE_URL, { credentials: "same-origin" })

/** queryKey of the providers of the user's own keys registered on this device, shown as conversation destinations (reload after registering or deleting in My account) */
export const AI_CHAT_USER_KEYS_KEY = ["ai", "chat", "user_keys"]

/** Relay for the organization key (POST /ai/messages). The model is the administrator's setting (not sent). Failures are AiChatError (the relay's reason such as ai_disabled is in message) */
export const RelayChat: AiChat = async (req, signal) => {
    const body: AiRelayRequest = { system: req.system, messages: req.messages, tools: req.tools, ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}) }
    let res: Response
    try {
        res = await fetch(`${API_BASE_URL}/ai/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify(body),
            credentials: "same-origin",
            signal,
        })
    } catch {
        if (signal?.aborted) { throw new AiChatError("ai_aborted", 0, "aborted") }
        throw new AiChatError("ai_failed", 0, "could not reach kazamap")
    }
    const json = await res.json().catch(() => null) as { result?: unknown, rows?: AiChatResult[], reason?: unknown } | null
    const result = json?.rows?.[0]
    if (res.ok && json?.result !== false && result) { return result }
    const reason = typeof json?.reason === "string" ? json.reason : `status_${res.status}`
    throw new AiChatError((AI_CHAT_ERRORS as readonly string[]).includes(reason) ? reason as AiChatErrorReason : "ai_failed", res.status, reason)
}

/** Directly to the provider with the user's own key (the key is decrypted just before and must not leave this function) */
export const UserKeyChat = (provider: AiUserKeyProvider, apiKey: string): AiChat => ProviderChat({ adapter: provider, apiKey, browser: true })

// ------------------------------------------------------------------ Remembered settings (localStorage; works with defaults where it cannot be read, same as readStorage in pane_layout)

const TARGET_KEY = "kazamap:ai_chat:target"
const MODEL_KEY = (p: AiUserKeyProvider) => `kazamap:ai_chat:model:${p}`
const WIDTH_KEY = "kazamap:ai_chat:width"

/** Last chosen destination (if it cannot be used, the caller falls back to the default) */
export const StoredAiChatTarget = (): AiChatTarget | null => {
    const v = readStorage(TARGET_KEY)
    return v === "org" || (AI_USER_KEY_PROVIDERS as readonly string[]).includes(v ?? "") ? v as AiChatTarget : null
}
export const StoreAiChatTarget = (t: AiChatTarget) => writeStorage(TARGET_KEY, t)

/** The user's own key model (last chosen one, else the first candidate) */
export const StoredAiChatModel = (p: AiUserKeyProvider): string => readStorage(MODEL_KEY(p))?.trim() || AI_MODEL_CANDIDATES[p][0].id
export const StoreAiChatModel = (p: AiUserKeyProvider, model: string) => writeStorage(MODEL_KEY(p), model)

/** Side sheet width (ratio to the window width) */
export const AI_CHAT_WIDTH_DEFAULT = 0.3
export const StoredAiChatWidth = (): number => {
    const v = Number(readStorage(WIDTH_KEY))
    return Number.isFinite(v) && v > 0.1 && v < 0.8 ? v : AI_CHAT_WIDTH_DEFAULT
}
export const StoreAiChatWidth = (ratio: number) => writeStorage(WIDTH_KEY, ratio.toFixed(3))

// ------------------------------------------------------------------ Text given to the AI

/** Marker of the screen state text (attached to the user's message; the screen does not show parts with this marker as the user's text) */
export const AI_SCREEN_MARK = "[kazamap screen]"

/** Screen state (which screen and which ids are open, and the current role; only this is passed) */
export const AiScreenText = (path: string, search: Record<string, unknown>, role: string | null | undefined): string => {
    const params = ["tab", "layer", "key", "edit", "col"]
        .flatMap(k => (typeof search[k] === "string" || typeof search[k] === "number" ? [`${k}=${String(search[k])}`] : []))
    return [
        AI_SCREEN_MARK,
        `path: ${path}${params.length ? ` (${params.join(", ")})` : ""}`,
        `role: ${role === undefined ? "(unknown)" : role ?? "(none)"}`,
    ].join("\n")
}

/** Marker that the role changed (attached before the user's next message; the screen shows it as a "role changed from X to Y" line) */
export const AI_ROLE_MARK = "[kazamap role changed]"

export const AiRoleChangeText = (from: string | null, to: string | null): string => [
    AI_ROLE_MARK,
    `from: ${from ?? "(none)"}`,
    `to: ${to ?? "(none)"}`,
].join("\n")

/** Reads from and to from the role change marker text ((none) is null) */
export const ParseAiRoleChange = (text: string): { from: string | null, to: string | null } => {
    const value = (key: string) => {
        const v = text.split("\n").find(l => l.startsWith(`${key}: `))?.slice(key.length + 2) ?? "(none)"
        return v === "(none)" ? null : v
    }
    return { from: value("from"), to: value("to") }
}

/** System text (English: how to use the tools, how to treat URLs). openLabel is the text of the open_url link on a tool row (taught to the AI in the screen's language) */
export const AiChatSystem = (locale: string, openLabel: string): string => [
    "You are the assistant inside kazamap, a web app that serves PostGIS tables as map tiles. You help the signed-in user through the tools,",
    "which call the kazamap API with the user's own permissions and current role. Prefer reading (list / describe) before acting.",
    "A user message may start with a \"[kazamap screen]\" note: the screen the user has open and their current role. It is context, not a request.",
    "A \"[kazamap role changed]\" note means the user switched their database role: tables and permissions may differ from earlier results.",
    "A tool result with reason user_withheld means the user chose not to share that data with you; user_declined means the user chose not to run the call.",
    "Do not call the same tool again for the same thing unless the user asks.",
    `When a tool returns \`open_url\`, the user sees an "${openLabel}" link next to that tool result, so you do not need to repeat the URL.`,
    "Tools with a `confirm` input run as a dry run first; show the user what will change and run again with confirm: true only after the user agrees in the conversation.",
    "Draft tools do not run anything: tell the user to open the draft and run it themselves.",
    // Explanation of import failures: say how to fix in the words of the import screen, and suspect in the order column type -> reader -> format -> coordinate system
    "When the user asks why an import failed, call get_import with its id first. Explain the cause in plain words and give the fix as steps in the kazamap",
    "import screen (which step, tab or setting to change), not as code or SQL. Suspect, in this order: the column types, how the file is read (encoding,",
    "header row, sheet, delimiter), value formats (dates, numbers, thousands separators), then the coordinate system (SRID, axis order).",
    "For problems shown in the import settings screen, get_import_plan_schema describes each setting; inspect_source reads a URL source again.",
    `Answer in the user's language (the UI language is ${locale}). You may use Markdown (raw HTML and images are not shown).`,
].join(" ")

// ------------------------------------------------------------------ Stash while the role switch reloads the page

/**
 * A role switch reloads the whole page, so the conversation is stashed in sessionStorage only for that time (read and removed right after the reload;
 * otherwise the conversation lives only in tab memory)
 */
export interface AiChatStash {
    /** Time it was stashed (ms). Old ones (not from a reload) are discarded */
    at: number
    /** User who stashed it (discarded if someone else signed in during the reload) */
    uid: string
    open: boolean
    conversation: AiConversation
    /** Destinations consented to */
    consented: string | null
    /** Rows tools that are not asked about (all = not asked again in this conversation, tools = tools for which "Send" was chosen) */
    sendPolicy: { all: boolean, tools: string[] }
    sentScreen: string | null
    /** Role before the switch (a "X -> Y" line is shown after the reload) */
    role: string | null | undefined
}

const STASH_KEY = "kazamap:ai_chat:stash"
const STASH_MAX_AGE_MS = 60_000

interface AiChatStasher {
    /** Contents to stash (null if there is no conversation) */
    stash: () => AiChatStash | null
    /** Running tools or waiting for an AI reply */
    running: () => boolean
    /** Cancels if running and waits for the running tools to finish (finishes at once if not running) */
    stop: () => Promise<void>
}

let stasher: AiChatStasher | null = null
let restored: AiChatStash | null | undefined

/** The conversation panel registers a function that builds the contents to stash and one that stops it (call the return value to unregister) */
export const RegisterAiChatStash = (s: AiChatStasher) => {
    stasher = s
    return () => {
        if (stasher === s) { stasher = null }
    }
}

/** Whether the conversation is running tools or waiting for an AI reply (asked before a role switch) */
export const AiChatRunning = () => !!stasher?.running()

/**
 * Called before a role switch. If running, cancels and waits for the running tools to finish (reloading without waiting would hand finished writes
 * to the AI as "not run", and a retry would write twice). Tools run to the end under the role from before the switch
 */
export const StopAiChat = async () => {
    await stasher?.stop()
}

/** Called just before the whole page is reloaded (role switch; StopAiChat first). Does nothing without a conversation. If it does not fit in storage, nothing is stashed (the conversation is lost) */
export const StashAiChatBeforeReload = () => {
    const stash = stasher?.stash()
    if (!stash) { return }
    try {
        sessionStorage.setItem(STASH_KEY, JSON.stringify(stash))
    } catch (e) {
        console.warn("[AiChat] could not keep the conversation over the reload", e)
    }
}

/**
 * After the reload, takes the stashed conversation out once (removed from sessionStorage when read; the same one is returned for the rest of this page).
 * Discarded if the stashed user or uid differs
 */
export const RestoredAiChat = (uid: string | undefined): AiChatStash | null => {
    if (restored === undefined) {
        restored = null
        try {
            const raw = sessionStorage.getItem(STASH_KEY)
            sessionStorage.removeItem(STASH_KEY)
            const v = raw ? JSON.parse(raw) as AiChatStash : null
            if (v && Date.now() - v.at < STASH_MAX_AGE_MS && Array.isArray(v.conversation?.messages)) { restored = v }
        } catch {
            // Unreadable environment or broken value: discard
        }
    }
    if (restored && restored.uid !== uid) { restored = null }
    return restored
}

/** The restored conversation was consumed (the panel received it). Stops it from being offered again when MainView is recreated, e.g. after signing in again */
export const ForgetRestoredAiChat = () => {
    restored = null
}

// ------------------------------------------------------------------ Markdown of the AI reply

/**
 * AI reply (Markdown) -> HTML for the screen. Same RenderMarkdown as the guide (components/markdown.ts: raw HTML and images become text, links are http(s) only,
 * then DOMPurify). The confirmation before opening an external link is in the screen (ai_chat.tsx)
 */
export const RenderAiMarkdown = (markdown: string): Promise<string> => RenderMarkdown(markdown, "ai")
