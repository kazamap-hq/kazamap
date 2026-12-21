import type { AiProvider } from "../types/import_assist"

// Model candidates and per-provider defaults for the AI settings form. Candidates only assist free input (freeSolo);
// the model list fetched by the connection test is not used as candidates (only to check that the entered model is available to the key).
// Models change quickly: when a new generation ships, replace the top entries; when a retirement is announced, remove the model.

/** Model used when anthropic's model is omitted (default of the API's ResolveAiConfig, the import AI assist and the relay) */
export const AI_DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5"

/** Destination when ollama's base_url is omitted (localhost as seen from the API container; with compose e.g. http://ollama:11434/v1) */
export const AI_DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434/v1"

/** Providers that need api_key (ollama does not). The list may grow, so check with includes */
export const AI_KEY_REQUIRED_PROVIDERS: AiProvider[] = ["anthropic", "openai", "gemini"]

/** Examples of api_key (`${KZ_ENV_...}` points to an environment variable) */
export const AI_KEY_ENV_EXAMPLES: Partial<Record<AiProvider, string>> = {
    anthropic: "${KZ_ENV_ANTHROPIC_API_KEY}",
    openai: "${KZ_ENV_OPENAI_API_KEY}",
    gemini: "${KZ_ENV_GEMINI_API_KEY}",
}

export interface AiModelCandidate {
    id: string
    /** ollama only: rough memory / VRAM needed (GB; file size + 1-2 GB). Without max it means "min or more" */
    memory?: { min: number, max?: number }
    /** ollama only: large enough that other processes stop working on a 32 GB machine */
    heavy?: boolean
}

/** Known models, in recommended order (checked against each vendor's official documentation) */
export const AI_MODEL_CANDIDATES: Record<AiProvider, AiModelCandidate[]> = {
    // Fable is heavy and expensive, so it comes last
    anthropic: [
        { id: "claude-opus-5-5" },
        { id: "claude-sonnet-5-5" },
        { id: "claude-haiku-5-5" },
        { id: "claude-fable-5-1" },
    ],
    openai: [
        { id: "gpt-6.1-sol" },
        { id: "gpt-6-astra" },
        { id: "gpt-6-luna" },
        { id: "gpt-6-sol" },
    ],
    gemini: [
        { id: "gemini-3.8-flash" },
        { id: "gemini-4-argon" },
        { id: "gemini-3.5-flash-lite" },
    ],
    // Default 4-bit quantized tags (ollama.com library)
    ollama: [
        { id: "qwen3:8b", memory: { min: 6, max: 8 } },
        { id: "qwen2.5:7b", memory: { min: 6, max: 8 } },
        { id: "qwen3:14b", memory: { min: 11, max: 12 } },
        { id: "qwen2.5:14b", memory: { min: 11, max: 12 } },
        { id: "llama3.2:3b", memory: { min: 4, max: 4 } },
        { id: "qwen3:32b", memory: { min: 21 }, heavy: true },
    ],
}
