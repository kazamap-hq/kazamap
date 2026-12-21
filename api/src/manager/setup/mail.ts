import { AnyObject } from "kazamap-shared/types"
import _ from "ansuko"
import { CheckConfigFunc, SetupFunc } from "./type"
import { VerifyMail } from "@src/manager/mail"

// How mail is sent. The POST /setup body has it as top-level mail; it is written to mail in app.yaml (the app section writes it; FoldMailIntoApp).
// Empty means mail is not used (no mail is sent).

/** Check (POST /setup/check, the first step of InitialSetup). Empty is not used, so true. Otherwise verifies without sending (VerifyMail). */
export const CheckMailConfig: CheckConfigFunc = async (config) => {
    if (!_.isPlainObject(config) || _.isEmpty(config)) { return true }
    return (await VerifyMail(config)).status
}

/** mail is written into app.yaml, so this does nothing. It exists only to show a progress line (the processes of InitialSetup). */
export const NoopMail: SetupFunc = async () => true

/**
 * Puts the body's mail into app's mail (one place in app.yaml). If mail is empty, app is returned as is
 * (mail written directly in app's YAML is kept). The body is not modified (returns a copy).
 */
export const FoldMailIntoApp = (app: AnyObject | undefined, mail: AnyObject | undefined): AnyObject | undefined => {
    if (_.isNil(app)) { return app }
    const copied = _.cloneDeep(app)
    return _.isPlainObject(mail) && !_.isEmpty(mail) ? { ...copied, mail: _.cloneDeep(mail) } : copied
}
