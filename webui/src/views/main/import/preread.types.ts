// Types of the messages exchanged with the preread Worker (preread.worker.ts). The types of reading are in preread_task.ts of shared (shared with the API's server-side preread)
import type { PrereadTask, PrereadTaskResult } from "kazamap-shared/ingest/preread_task"

export type { PrereadEntry, PrereadShpResult, PrereadTask, PrereadTaskResult, PrereadTextResult } from "kazamap-shared/ingest/preread_task"

export type PrereadRequest = { id: number, file: File, task: PrereadTask }
export type PrereadResponse = { id: number, result: PrereadTaskResult } | { id: number, error: string }
