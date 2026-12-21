import {
    FetchJson as SharedFetchJson,
    ReadBody as SharedReadBody,
    SafeFetch as SharedSafeFetch,
    SafeFetchError,
    WriteBodyToFile as SharedWriteBodyToFile,
    type FetchPolicy,
    type SafeResponse,
} from "kazamap-shared/helpers/safe_fetch"
import { IngestError } from "./error"

// Outbound HTTP for imports (URL imports and the automatic fetch of open data scenarios).
// The SSRF protection itself lives in shared/helpers/safe_fetch.ts (it is also used by tile-server to fetch fonts and sprites).
// This is a thin wrapper for imports: it only rewraps shared's SafeFetchError into the import's IngestError (reason is an ImportErrorReason).
//
// SECURITY (SSRF): the checks, the block list, DNS pinning and redirect following are all on the shared side; review them there.
// When changing: do not add a path that fetches without going through the shared functions.

// The pre-fetch check, policy building, address check and the test-time swap are shared's as they are
export {
    CheckFetchUrl,
    ContentLengthOf,
    FetchPolicyOf,
    IsAllowedAddress,
    SetFetchTransport,
    type FetchPolicy,
    type FetchTransport,
    type SafeResponse,
} from "kazamap-shared/helpers/safe_fetch"

/** Rewraps shared's SafeFetchError into the import's IngestError (anything else, such as a cancel, is rethrown as is) */
const asIngestError = (e: unknown): never => {
    if (e instanceof SafeFetchError) { throw new IngestError(e.code, e.message) }
    throw e
}

/** Fetches a URL (follows redirects itself and checks every destination). Not 2xx gives fetch_failed; a refused URL gives url_not_allowed */
export const SafeFetch = (url: string, options: { policy: FetchPolicy, signal: AbortSignal, accept?: string, range?: { start: number, validator: string } }): Promise<SafeResponse> =>
    SharedSafeFetch(url, options).catch(asIngestError)

/** Reads the body up to maxBytes. Past the limit it stops and reports truncated if truncate is set; otherwise fetch_failed (too large) */
export const ReadBody = (res: Response, maxBytes: number, signal: AbortSignal, truncate = false): Promise<{ data: Buffer, truncated: boolean }> =>
    SharedReadBody(res, maxBytes, signal, truncate).catch(asIngestError)

/** Fetches a JSON response (service info, one page of features) */
export const FetchJson = <T = unknown>(url: string, options: { policy: FetchPolicy, signal: AbortSignal, maxBytes: number, accept?: string }): Promise<{ json: T, url: string, bytes: number }> =>
    SharedFetchJson<T>(url, options).catch(asIngestError)

/** Writes the body to a file (the whole body is not held in memory). fetch_failed when the total exceeds counter.maxBytes */
export const WriteBodyToFile = (
    res: Response,
    dest: string,
    counter: { received: number, maxBytes: number, onBytes?: () => void },
    signal: AbortSignal,
    append = false,
): Promise<void> =>
    SharedWriteBodyToFile(res, dest, counter, signal, append).catch(asIngestError)
