import { ImportErrorReason } from "kazamap-shared/types/import"

/**
 * An import failure. reason is an ImportErrorReason, used as is in API responses and the web UI.
 * sqlstate is the SQLSTATE of a failed write to PG (kept in imports.error and included in the error report)
 */
export class IngestError extends Error {
    constructor(public reason: ImportErrorReason, message?: string, public sqlstate?: string) {
        super(message ?? reason)
    }
}
