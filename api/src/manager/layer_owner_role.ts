import { EffectiveRole, LoadUserRole, UserRoleRow } from "@src/gateway/auth"
import { RoleUnchosen } from "@src/manager/role_conn"

// Decides which database role reads a saved layer's data, based on its owner.

/**
 * SECURITY (role switching): the role that reads a saved layer's data, decided from its owner (who may be someone else).
 * Shared by asOwner in service/layers.ts and the startup resend in tile_role_resend.ts.
 * The role recorded on the layer if the owner may still use it; for older versions without a record, the owner's default role
 * (null = no role if none). undefined (do not read, do not send) when the owner is gone (deleted), the recorded role was taken away,
 * or the role no longer exists in PG (dropped). Also undefined for a regular user with usable roles but no default and no record
 * (RoleUnchosen), so nothing is read as the connection role.
 * When changing: never fall back to the connection role when undefined.
 */
export const OwnerLayerRole = async (ownerUid: string, recorded: string | null): Promise<{ owner: UserRoleRow, pgRole: string | null } | undefined> => {
    const owner = await LoadUserRole(ownerUid)
    if (!owner) { return undefined }
    const fallback = EffectiveRole(owner, null)
    const pgRole = recorded ? (owner.pg_roles.includes(recorded) ? recorded : undefined)
        : RoleUnchosen(owner.role, fallback, owner.pg_roles) ? undefined : fallback
    if (pgRole === undefined || (pgRole && owner.missing_roles.includes(pgRole))) { return undefined }
    return { owner, pgRole }
}
