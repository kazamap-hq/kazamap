// Preread Worker: reads a file's header and its first part without DuckDB. The way of reading is in preread_task.ts of shared (shared with the API's server-side preread).
// One Worker handles one read, and preread.ts runs several side by side. It does not touch the region pack registry (the encoding candidates are received)

import { Inflate, unzipSync } from "fflate"
import { RunPrereadTask, type PrereadRunOptions } from "kazamap-shared/ingest/preread_task"
import type { PrereadRequest, PrereadResponse } from "./preread.types"

const options: PrereadRunOptions = {
    inflate: onChunk => {
        const inflate = new Inflate(chunk => onChunk(chunk))
        return { push: (data, final) => inflate.push(data, final) }
    },
    unzipKml: (kmz, filter) => unzipSync(kmz, { filter: f => filter(f.name, f.originalSize) }),
}

self.onmessage = async (e: MessageEvent<PrereadRequest>) => {
    const { id, file, task } = e.data
    let response: PrereadResponse
    try {
        const source = { size: file.size, readAt: async (position: number, length: number) => new Uint8Array(await file.slice(position, position + length).arrayBuffer()) }
        response = { id, result: await RunPrereadTask(source, task, options) }
    } catch (err) {
        response = { id, error: (err as Error)?.message ?? String(err) }
    }
    self.postMessage(response)
}
