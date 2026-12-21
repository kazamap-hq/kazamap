// Web UI URLs (the routes). Used by AI tools to build the URL "for the user to open when done".
// API responses do not include URLs (route knowledge stays out of the API); the tool adds the origin.
// Only uids and ids go in the URL (never SQL text etc.).
// The web UI's views/main/routes.tsx checks VIEW_ROUTE_PATHS against the route types (change a route here too; a mismatch fails the web UI typecheck)

/** Kind -> route path (TanStack Router syntax; $uid and $id are the values) */
export const VIEW_ROUTE_PATHS = {
    tables: "/tables",
    table: "/table/$uid",
    import: "/import",
    import_job: "/import/$id",
    layers: "/layers",
    layer: "/layer/$uid",
    /** The map list in the map section */
    map: "/map",
    /** Opens a saved map in the map section */
    saved_map: "/map/$uid",
    sql: "/sql",
    /** A draft. Opening it replaces the view according to kind */
    draft: "/draft/$uid",
} as const

export type ViewKind = keyof typeof VIEW_ROUTE_PATHS

/** Kinds that have no web UI route yet (excluded from the routes.tsx type check; remove when the route is added) */
export const VIEW_ROUTES_PENDING = [] as const satisfies readonly ViewKind[]

export interface ViewUrlOptions {
    /** ?layer= on /sql (the layer's "edit SQL") */
    layer?: string
}

/** Kinds that need a value */
type WithId = { [K in ViewKind]: (typeof VIEW_ROUTE_PATHS)[K] extends `${string}$${string}` ? K : never }[ViewKind]

/**
 * The screen path (without origin). Examples: ViewUrl("table", uid) -> "/table/<uid>", ViewUrl("sql", null, { layer }) -> "/sql?layer=<uid>";
 * to open a saved map: ViewUrl("saved_map", uid)
 */
export function ViewUrl(kind: WithId, id: string, options?: ViewUrlOptions): string
export function ViewUrl(kind: Exclude<ViewKind, WithId>, id?: null, options?: ViewUrlOptions): string
export function ViewUrl(kind: ViewKind, id?: string | null, options: ViewUrlOptions = {}): string {
    const path = VIEW_ROUTE_PATHS[kind].replace(/\$(uid|id)/, () => encodeURIComponent(id ?? ""))
    const search = new URLSearchParams()
    if (kind === "sql" && options.layer) { search.set("layer", options.layer) }
    const qs = search.toString()
    return qs ? `${path}?${qs}` : path
}

/** URL with origin ("https://kazamap.example.jp"; a trailing / is optional) */
export const AbsoluteViewUrl = (origin: string, path: string) => `${origin.replace(/\/+$/, "")}${path}`
