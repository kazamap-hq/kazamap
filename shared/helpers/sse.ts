/** One SSE event (name defaults to "message" when `event:` is omitted) */
export interface SSEEvent {
    event: string
    data: string
}

/**
 * Reads a fetch response body (text/event-stream) incrementally and calls onEvent per event.
 * A minimal implementation for kazamap's internal server-to-server traffic (e.g. POST /setup from the API to tile-server);
 * `id:`, `retry:` and comment lines are not handled (our own servers do not send them).
 * The web UI's setup_wizard/progress.tsx has an equivalent parser.
 */
export const ReadSSE = async (body: ReadableStream<Uint8Array>, onEvent: (event: SSEEvent) => void): Promise<void> => {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""

    const dispatch = (block: string): void => {
        let event = "message"
        const dataLines: string[] = []
        for (const line of block.split("\n")) {
            if (line.startsWith("event:")) { event = line.slice(6).trim() }
            else if (line.startsWith("data:")) { dataLines.push(line.slice(5).replace(/^ /, "")) }
        }
        if (dataLines.length === 0) { return }
        onEvent({ event, data: dataLines.join("\n") })
    }

    for (;;) {
        const { done, value } = await reader.read()
        if (done) { break }
        buffer += decoder.decode(value, { stream: true })
        // SSE separates events with a blank line (\n\n)
        let sep: number
        while ((sep = buffer.indexOf("\n\n")) >= 0) {
            dispatch(buffer.slice(0, sep))
            buffer = buffer.slice(sep + 2)
        }
    }
    if (buffer.trim()) { dispatch(buffer) }
}
