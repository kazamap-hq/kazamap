import type { TargetAccess } from "kazamap-shared/types/shares"

export type Scope = "all" | "mine" | "shared"

/** Whether a row (by access) belongs to the current toggle side. Shared = not owner. All = everything */
export const inScope = (scope: Scope, access: TargetAccess) => scope === "all" || (scope === "mine") === (access === "owner")
