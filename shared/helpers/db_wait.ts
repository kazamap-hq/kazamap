// Waiting for a database that is still starting. When the whole stack starts at once (docker compose down, then up), the api and
// the tile-server come up before PostgreSQL accepts connections. The migrate at startup would fail then, and nothing runs it again.

/**
 * Codes that mean "not accepting connections yet": the port is closed, the container's name is not registered yet, or PostgreSQL is
 * starting up (57P03). Anything else (wrong password, unknown database, timeout) does not get better by waiting.
 */
const STARTING_CODES = ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "57P03"]

export const DB_WAIT_SEC = 30

export type WaitForDbOptions = {
    /** Opens a connection and closes it. Throws an error with a code when it cannot connect */
    connect: () => Promise<void>
    /** Called once, when the first attempt finds the database not ready */
    onWait?: (code: string) => void
    timeoutMs?: number
    intervalMs?: number
}

/**
 * Waits until the database accepts connections, at most timeoutMs. Never throws: returns false when it gave up (time ran out, or an
 * error that waiting does not fix), and the caller goes on and reports the real error from its own connection.
 */
export const WaitForDb = async ({ connect, onWait, timeoutMs = DB_WAIT_SEC * 1000, intervalMs = 1000 }: WaitForDbOptions): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs
    let waiting = false
    while (true) {
        try {
            await connect()
            return true
        } catch (e) {
            const code = (e as { code?: string } | undefined)?.code ?? ""
            if (!STARTING_CODES.includes(code)) { return false }
            if (!waiting) {
                waiting = true
                onWait?.(code)
            }
            if (Date.now() + intervalMs > deadline) { return false }
            await new Promise(resolve => setTimeout(resolve, intervalMs))
        }
    }
}
