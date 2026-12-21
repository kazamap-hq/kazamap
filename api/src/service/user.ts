import _ from "ansuko"
import { type RequestEvent, type RequestParams } from "../app"
import { ServiceType } from "@src/router"
import { ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { One } from "kazamap-shared/helpers/db"
import { PublicUser } from "@src/service/auth"


const UserService = ():ServiceType => {

    const get_index = (async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
        if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
        if (!event.userInfo?.user?.provider || !event.userInfo?.user?.subject) { return ResponseStatusCode(401) }

        // Gets the user; creates it (as role user) if it is not in the database
        const cnt = await One(`SELECT COUNT(1) FROM $T{users_live}`)
        // Right after installation with no users, setup takes priority, so this returns 404 (this should never be reached)
        if (cnt === 0) { return ResponseStatusCode(404) }

        if (!event.userInfo.user.uid) {
            // Same columns as the INSERT in AuthGateway and the OIDC callback (users has no name column)
            const uid = await One(`
            INSERT INTO $T{users} (provider, subject, email, display_name, role)
            VALUES ($1, $2, $3, $4, 'user')
            RETURNING uid
            `, [
                event.userInfo.user.provider,
                event.userInfo.user.subject,
                event.userInfo.user.email ?? null,
                event.userInfo.user.displayName ?? null,
            ])

            event.userInfo.user.uid = uid
        }

        // Redacted like GET /auth/me (pg_role and IdP identifiers are not returned)
        return ResponseJson(PublicUser(event.userInfo.user))
    })

    return {
        get_index,
    }

}

export default UserService