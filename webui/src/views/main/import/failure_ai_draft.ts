import type { ErrorReportAiDrafter } from "@_components/error_report"
import { getDialog } from "@_components/useDialog"
import { AppDataContext } from "@_data/index"
import { LoadAiUserKey } from "@_manager/ai_user_key"
import { useAiChatLocale, useLocale } from "@_src/locales/helper"
import { AiChatError } from "kazamap-shared/ai"
import {
    ERROR_REPORT_AI_MAX_TOKENS, ErrorReportAiCommentOf, ErrorReportAiDraftInput, ErrorReportAiDraftSystem, ParseErrorReportAiDraft,
} from "kazamap-shared/helpers/error_report_ai"
import type { ImportRecord } from "kazamap-shared/types/import"
import { useContext } from "react"
import { AiChatTargetText, RelayChat, StoredAiChatModel, StoredAiChatTarget, UserKeyChat, type AiChatTarget } from "../ai/chat_api"
import { useAiChatTargets, useAiInfo, useAiSecretLoader } from "../ai/access"

// One-line draft by AI for a failed import report.
// Called from "Let AI write a draft" in the send dialog (components/error_report.tsx). The destination is chosen the same way as the chat (ai_chat.tsx): the last chosen one ->
// the organization key (relay of POST /messages in /ai; whether it can be used is the API's ai.access) -> the user's own key (browser straight to the provider; decrypted just before the call).
// What is given to the AI is the content the API built to send (after masking; the preview payload as is) and the failure text (ImportError.message, not masked).
// The text is not given if the dialog's "Also give the failure text (with column names and values) to the AI" (on by default) is turned off (raw_message in the payload is dropped too).
// No tools are passed, nothing is kept in the conversation, and consent is asked every time (showing what goes where). The reply is checked for shape
// in shared/helpers/error_report_ai.ts, URLs and mentions are dropped, and it is cut at 500 characters and put in the one-line field.
// The user reads and fixes it before sending (no masking is applied, same as the user's own one-liner)

/**
  * Function that has the AI write a draft (undefined when there is no AI destination = the button is not shown). record is the failed import (the failure text is taken from it).
  * message null in the result means the user cancelled (nothing is shown)
 */
export const useImportFailureAiDrafter = (record: ImportRecord): ErrorReportAiDrafter | undefined => {
    const { state } = useContext(AppDataContext)
    const uid = state.user?.uid
    const role = state.user?.role
        // Guests do not read it because GET /ai/info returns 401 (same condition as main/index.tsx)
    const info = useAiInfo(!!role && role !== "guest").data
    const targets = useAiChatTargets(info)
    const load = useAiSecretLoader()
    const L = useAiChatLocale()
    const LE = useLocale().errorReport
    if (!uid || !targets.length) { return undefined }
    const chosen = StoredAiChatTarget()
    const target: AiChatTarget = chosen && targets.includes(chosen) ? chosen : targets[0]
    const model = target === "org" ? info?.org.model ?? "" : StoredAiChatModel(target)
    const errors = L.errors as Record<string, string>
    return async (payload, rawMessage, signal) => {
        const targetText = AiChatTargetText(L, info, target, target === "org" ? undefined : model)
        const consent = (rawMessage ? LE.ai_draft_consent : LE.ai_draft_consent_masked).replace("{target}", targetText)
        if (!await getDialog().confirm(consent, { title: LE.ai_draft_consent_title, okLabel: LE.ai_draft_consent_ok })) {
            return { ok: false, message: null }
        }
                // When the text is not given, also drop raw_message that the check for the receiving endpoint put into the payload (only the masked text goes to the AI)
        const forAi = rawMessage || !payload.import?.raw_message ? payload : { ...payload, import: { ...payload.import, raw_message: undefined } }
        try {
            let chat = RelayChat
            if (target !== "org") {
                                // The user's own key is decrypted just before the call. The key is held only by chat inside this function
                const loaded = await LoadAiUserKey(uid, target, load)
                if (loaded.status !== "ok") { return { ok: false, message: errors[loaded.status === "none" ? "key_missing" : "key_stale"] } }
                chat = UserKeyChat(target, loaded.apiKey)
            }
            const r = await chat({
                system: ErrorReportAiDraftSystem(),
                messages: [{ role: "user", parts: [{ type: "text", text: ErrorReportAiDraftInput(forAi, rawMessage ? record.error?.message : undefined) }] }],
                tools: [],
                model,
                maxTokens: ERROR_REPORT_AI_MAX_TOKENS,
            }, signal)
            const text = r.message.parts.flatMap(p => (p.type === "text" ? [p.text] : [])).join("\n")
            const draft = ParseErrorReportAiDraft(text)
            if (!draft) { return { ok: false, message: errors.ai_invalid_output } }
            return { ok: true, text: ErrorReportAiCommentOf(draft) }
        } catch (e) {
            if (e instanceof AiChatError) {
                    // The relay's reasons (ai_disabled, invalid_request) go into message (same as endView in ai_chat.tsx)
                return { ok: false, message: e.reason === "ai_aborted" ? null : errors[e.message] ?? errors[e.reason] ?? errors.ai_failed }
            }
            console.error("[ImportFailureAiDraft]", e)
            return { ok: false, message: errors.ai_failed }
        }
    }
}
