import _ from "ansuko"
import { AI_DEFAULT_OLLAMA_BASE_URL } from "kazamap-shared/setup/ai_models"
import { IsEnvRefOnly } from "kazamap-shared/setup/env"
import type { AnyObject } from "kazamap-shared/types"
import type { AiProvider } from "kazamap-shared/types/import_assist"

// Checks shared by the AI settings (ai) form and the section definition. ai.tsx exports only the component (react-refresh).

/**
 * Providers shown in the toggle. gemini can only be used for conversations inside the screen (it gets a "Chat only" chip).
 * A provider written in YAML that is not here is not removed; it is shown as "(set in YAML)"
 */
export const AI_FORM_PROVIDERS: AiProvider[] = ["anthropic", "openai", "gemini", "ollama"]

/** Providers that can only be used for conversations inside the screen (relay); they cannot be used for the import AI assist */
export const AI_CHAT_ONLY_PROVIDERS: AiProvider[] = ["gemini"]

/** Organization key fields (removed by "Do not use"). auto_translate is sent by the organization key's import AI assist, so it is here */
export const AI_ORG_KEYS = ["provider", "model", "api_key", "base_url", "effort", "timeout_sec", "access", "auto_translate"]

/** api_key is not entirely `${KZ_ENV_...}` (so it stays in the YAML in plaintext). The marker ("Set" on the settings screen) is not hidden when the whole value is `${KZ_ENV_...}`, so that case is plaintext */
export const IsAiKeyPlaintext = (v: AnyObject) =>
    !_.isNil(v.api_key) && v.api_key !== "" && !IsEnvRefOnly(v.api_key)

/**
 * Whether this is a configuration that writes settings secrets encrypted (the saved db has sql_mode: strict or encrypt_secrets: true; same check as ConfigSecretEncryptionOf of the API).
 * A key in plaintext is also written as ciphertext in app.yaml, so the plaintext warning is not shown
 */
export const IsSecretEncryption = (values: AnyObject) => values.db?.sql_mode === "strict" || values.db?.encrypt_secrets === true

/** The ollama destination is the API container itself (it cannot reach ollama inside compose) */
export const IsAiOllamaLocalhost = (v: AnyObject) => {
    if (v.provider !== "ollama") { return false }
    try {
        return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(String(v.base_url || AI_DEFAULT_OLLAMA_BASE_URL)).hostname)
    } catch {
        return false
    }
}
