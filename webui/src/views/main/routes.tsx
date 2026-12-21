import { ADMIN_LOGIN_PATH } from "@_views/login"
import { StartPath } from "@_src/manager/start_view"
import { SetErrorReportRoute } from "@_manager/error_report"
import { RethrowRouteError } from "@_components/errorBoundary"
import { createRootRoute, createRoute, createRouter, redirect, stripSearchParams, type RouteIds } from "@tanstack/react-router"
import { VIEW_ROUTE_PATHS, type VIEW_ROUTES_PENDING } from "kazamap-shared/helpers/view_url"
import MainView from "."
import type { ImportStep } from "./import/steps"
import type { ImportEntry } from "./import/use_import_state"
import { TABLE_GEOM_EDIT_COLUMN_MAX, TABLE_GEOM_EDIT_KEY_MAX, TABLE_HISTORY_KEY_MAX, TABLE_TABS, type TableTab } from "./table/tabs"
import { SECTION_IDS, type SectionId } from "@_views/setup_wizard/sections/types"

/**
 * Routes. Only the inside of MainView, after the gateway (setup, DB version, sign-in), is routed.
 * Child routes have no component: MainView only decides what to show from the current route, so how things are mounted does not change.
 * Do not create routes starting with the paths reserved by nginx (/api, /tiles, /cogs, /fonts, /assets, /duckdb-extensions).
 */
const rootRoute = createRootRoute({ component: MainView })

// `/` is replaced with the start view (default `/tables`; can be `/map` in My account)
const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    beforeLoad: () => { throw redirect({ to: StartPath(), replace: true }) },
})

// The admin sign-in is shown inside the gateway. Once signed in the URL enters main as it is, so it is replaced with the start view
const adminLoginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: ADMIN_LOGIN_PATH,
    beforeLoad: () => { throw redirect({ to: StartPath(), replace: true }) },
})

// /login (the return target after sign-out, or a bookmark) is also drawn by the gateway, so once signed in it is replaced with the start view.
// Single sign-on uses the current path as the return target, so entering from /login used to end at "Page not found".
const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    beforeLoad: () => { throw redirect({ to: StartPath(), replace: true }) },
})

const tablesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/tables" })
// Table view. The tab below is ?tab= (the default data is not written; unknown values are dropped).
// ?key= is the entity opened in the history tab (kz_uid); dropped outside the history tab.
// ?edit= (row key) and ?col= (geometry column) are for the geometry editing screen; dropped unless both are present.
// Whether that row and column can be edited is unknown here (needs the table detail and the pending buffer), so TableView checks and removes them.
const tableRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/table/$uid",
    // It is merged over the parent's search (raw values), so dropping also overwrites with tab: undefined
    validateSearch: (search: Record<string, unknown>): { tab?: TableTab; key?: string; edit?: string; col?: string } => {
        const tab = (TABLE_TABS as readonly unknown[]).includes(search.tab) ? search.tab as TableTab : undefined
        const key = tab === "history" && typeof search.key === "string" && search.key && search.key.length <= TABLE_HISTORY_KEY_MAX ? search.key : undefined
        const edit = typeof search.edit === "string" && search.edit && search.edit.length <= TABLE_GEOM_EDIT_KEY_MAX ? search.edit : undefined
        const col = typeof search.col === "string" && search.col && search.col.length <= TABLE_GEOM_EDIT_COLUMN_MAX ? search.col : undefined
        const editing = edit !== undefined && col !== undefined
        return { tab, key, edit: editing ? edit : undefined, col: editing ? col : undefined }
    },
    search: { middlewares: [stripSearchParams({ tab: "data" })] },
    // A ?tab= (unknown value, or the default data), ?key= (outside the history tab, unknown form) or ?edit=/?col= (only one of them, unknown form) that was written but dropped is also removed from the URL (replace)
    beforeLoad: ({ location, params, search }) => {
        const raw = location.search as { tab?: unknown; key?: unknown; edit?: unknown; col?: unknown }
        const staleTab = raw.tab !== undefined && [undefined, "data"].includes(search.tab)
        const staleKey = raw.key !== undefined && search.key === undefined
        const staleEdit = (raw.edit !== undefined && search.edit === undefined) || (raw.col !== undefined && search.col === undefined)
        if (staleTab || staleKey || staleEdit) {
            throw redirect({
                to: "/table/$uid", params, replace: true,
                search: prev => ({
                    ...prev, ...(staleTab ? { tab: undefined } : {}), ...(staleKey ? { key: undefined } : {}),
                    ...(staleEdit ? { edit: undefined, col: undefined } : {}),
                }),
            })
        }
    },
})
/** ?step= of the import steps (the first step, preread, is not written) */
const IMPORT_STEP_SEARCH = ["files", "dest", "done"] as const satisfies readonly ImportStep[]
/** Entry that can be opened directly by URL (the "Open data" banner on the data screen is public; ImportView removes it once opened) */
const IMPORT_ENTRY_SEARCH = ["public", "url", "scenario"] as const satisfies readonly ImportEntry[]
// Data import and its job (GET /imports/:id). ?step= is the step (unknown values are dropped; ImportView removes it if no file is open)
const importRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/import",
    // detail: the detail panel of step 3 is open (pushed when opened, closed by going back)
    // entry: the entry to open (the "Open data" banner on the data screen)
    validateSearch: (search: Record<string, unknown>): { step?: typeof IMPORT_STEP_SEARCH[number], detail?: 1, entry?: ImportEntry } => ({
        step: (IMPORT_STEP_SEARCH as readonly unknown[]).includes(search.step) ? search.step as typeof IMPORT_STEP_SEARCH[number] : undefined,
        detail: search.detail === 1 || search.detail === "1" ? 1 : undefined,
        entry: (IMPORT_ENTRY_SEARCH as readonly unknown[]).includes(search.entry) ? search.entry as ImportEntry : undefined,
    }),
})
const importJobRoute = createRoute({ getParentRoute: () => rootRoute, path: "/import/$id" })
const layersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/layers" })
// Open a layer (the right map shows just that layer and the style drawer; it is not added to the open map's item list)
const layerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/layer/$uid" })
// Map section. /map is the map list; the contents (the item list in the left pane, the map on the right) of a saved map are at /map/:uid.
// The open map is in localStorage; when the URL changes (opened directly, back/forward) it switches to that map.
// The former /map/draft (untitled map; removed) is replaced with the list (the fixed path is matched before /map/$uid).
const mapRoute = createRoute({ getParentRoute: () => rootRoute, path: "/map" })
const savedMapRoute = createRoute({ getParentRoute: () => rootRoute, path: "/map/$uid" })
const draftMapRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/map/draft",
    beforeLoad: () => { throw redirect({ to: "/map", replace: true }) },
})
// ?layer= comes from "Edit SQL" in the layer list. The SQL text is not put in the URL
const sqlRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/sql",
    validateSearch: (search: Record<string, unknown>): { layer?: string } =>
        ({ layer: typeof search.layer === "string" && search.layer ? search.layer : undefined }),
})
// A draft made by AI. When opened, it is replaced with the screen for its kind (the kind is not kept in the URL)
const draftRoute = createRoute({ getParentRoute: () => rootRoute, path: "/draft/$uid" })
// Admin screens are under /admin/ (/settings and /me are kept free for personal settings)
// User management (admin only)
const usersRoute = createRoute({ getParentRoute: () => rootRoute, path: "/admin/users" })
// The former URL (/users) is replaced with /admin/users
const legacyUsersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/users",
    beforeLoad: () => { throw redirect({ to: "/admin/users", replace: true }) },
})
// System settings (admin only). ?section= is the section to open (the header job tray jumps to the section that shows the progress)
const systemSettingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/admin/settings",
    validateSearch: (search: Record<string, unknown>): { section?: SectionId } =>
        ({ section: (SECTION_IDS as readonly unknown[]).includes(search.section) ? search.section as SectionId : undefined }),
})

// Everything else is "not found"
const notFoundRoute = createRoute({ getParentRoute: () => rootRoute, path: "$" })

const routeTree = rootRoute.addChildren([indexRoute, adminLoginRoute, loginRoute, tablesRoute, tableRoute, importRoute, importJobRoute, layersRoute, layerRoute, mapRoute, savedMapRoute, draftMapRoute, sqlRoute, draftRoute, usersRoute, legacyUsersRoute, systemSettingsRoute, notFoundRoute])

// Exceptions thrown in route components reach RootErrorBoundary (per-route boundaries rethrow; the outermost one is turned off)
export const router = createRouter({ routeTree, defaultErrorComponent: RethrowRouteError, disableGlobalCatchBoundary: true })

// Put the URL pattern of the current screen into error reports (the route id; actual uids and queries are not included)
SetErrorReportRoute(router.state.matches.at(-1)?.routeId)
router.subscribe("onResolved", () => SetErrorReportRoute(router.state.matches.at(-1)?.routeId))

// Checks that the URLs made by AI tools (ViewUrl in shared) exist among these routes. If the routes change and disagree, typecheck fails on this line
// (the id of a route written in code is the full path). Kinds without a route yet (VIEW_ROUTES_PENDING) are removed from it when the route is added.
VIEW_ROUTE_PATHS satisfies Record<Exclude<keyof typeof VIEW_ROUTE_PATHS, (typeof VIEW_ROUTES_PENDING)[number]>, RouteIds<typeof routeTree>> & Record<string, string>

declare module "@tanstack/react-router" {
    interface Register {
        router: typeof router
    }
}
