import type { DataExportErrorReason } from "kazamap-shared/types/data_export"

/** A data export failure with a reason code (recorded in exports.error). */
export class DataExportFailure extends Error {
    constructor(public reason: DataExportErrorReason, message?: string) {
        super(message ?? reason)
    }
}
