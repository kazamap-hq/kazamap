import { AnyObject } from "kazamap-shared/types"
import _ from "ansuko"
import { ERROR_REPORT_SEND_MODES } from "kazamap-shared/types/error_report"
import { ParseErrorReportPublicKey } from "kazamap-shared/helpers/error_seal"
import { IsErrorReportEndpoint } from "@src/manager/error_report"
import { CheckConfigFunc, SetupFunc } from "./type"

// Error report settings (error_report in app.yaml). The POST /setup and PUT /setup bodies have it as top-level error_report;
// it is written to error_report in app.yaml (FoldErrorReportIntoApp, built like ai and mail).
// There is no default value (the setup screen always makes the user choose). When not written, the API treats it as off (ErrorReportSendModeOf).

/**
 * Check (POST /setup/check, the first step of InitialSetup, PUT /setup). send is off or users, endpoint is https:// only (http is rejected),
 * public_key is a PEM RSA 3072-bit public key, retention_days is a positive number. Empty is not checked (not written = off).
 */
export const CheckErrorReportConfig: CheckConfigFunc = async (config) => {
    if (!_.isPlainObject(config) || _.isEmpty(config)) { return true }
    if (!_.isNil(config.send) && !ERROR_REPORT_SEND_MODES.includes(config.send)) { return "invalid_parameter" }
    if (!_.isNil(config.endpoint) && config.endpoint !== "" && !IsErrorReportEndpoint(config.endpoint)) { return "ERROR_REPORT_ENDPOINT_INVALID" }
    if (!_.isNil(config.public_key) && config.public_key !== "" && !ParseErrorReportPublicKey(config.public_key)) { return "ERROR_REPORT_PUBLIC_KEY_INVALID" }
    const days = config.retention_days
    if (!_.isNil(days) && !(typeof days === "number" && Number.isFinite(days) && days > 0)) { return "invalid_parameter" }
    return true
}

/** error_report is written into app.yaml, so this does nothing. It exists only to show a progress line (the processes of InitialSetup and UpdateSetup). */
export const NoopErrorReport: SetupFunc = async () => true

/** Puts the body's error_report into app's error_report (one place in app.yaml). If empty, app is returned as is. The body is not modified (returns a copy). */
export const FoldErrorReportIntoApp = (app: AnyObject | undefined, errorReport: AnyObject | undefined): AnyObject | undefined => {
    if (_.isNil(app)) { return app }
    const copied = _.cloneDeep(app)
    return _.isPlainObject(errorReport) && !_.isEmpty(errorReport) ? { ...copied, error_report: _.cloneDeep(errorReport) } : copied
}
