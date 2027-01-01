import { getDialog } from "@_components/useDialog"
import _ from "ansuko"
import { KazamapLogo } from "@_components/logo"
import { usePluginCheck } from "./plugin_check"
import { AppDataContext } from "@_data/index"
import UseApiManager from "@_manager/api"
import { ForgetAiSecretCache } from "@_manager/ai_user_key"
import { FirebaseSignOut } from "@_manager/firebase"
import { GuideDialog } from "@_components/guide"
import { GuideOfRoute, type GuideId } from "@_src/guides"
import { useAiChatLocale, useAiDraftLocale, useGuideLocale, useLoginLocale, useMainLocale, useMyPageLocale, useSetupLocale, useStyleEditorLocale, useTutorialLocale, useUsersLocale } from "@_src/locales/helper"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import {
    Box,
    Button,
    Chip,
    Divider,
    IconButton,
    LinearProgress,
    Menu,
    MenuItem,
    Snackbar,
    type Theme,
    Tooltip,
    Typography,
    useMediaQuery,
} from "@mui/material"
import { useQueryClient } from "@tanstack/react-query"
import { type ShouldBlockFn, createLink, useBlocker, useCanGoBack, useMatch, useNavigate, useRouter, useRouterState, useSearch } from "@tanstack/react-router"
import type { AiDraft, AiDraftSqlResult, AiDraftStyleResult, AiDraftSummary } from "kazamap-shared/types/ai"
import type { KazaLayer } from "kazamap-shared/style"
import type { Layer } from "kazamap-shared/types/layers"
import { DEFAULT_MAP_COLORS, type MapColors } from "kazamap-shared/types/map"
import type { MapViewState } from "kazamap-shared/types/maps"
import type { TableListItem } from "kazamap-shared/types/tables"
import { type ComponentPropsWithRef, createElement, Suspense, lazy, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { Group, type Layout, type LayoutChangedMeta, Panel, useDefaultLayout, useGroupRef, usePanelRef } from "react-resizable-panels"
import { ImportSendingDock } from "./import/sending_dock"
import { HasPackScenarios } from "./import/pack_list"
import { layoutStorage, readStorage, writeStorage } from "./pane_layout"
import { PaneSeparator } from "@_src/components/pane_separator"
import { LayerOpenContext } from "./layer/open"
import { type StyleProposal, StyleProposalContext } from "./style_editor/proposal"
import { LayerDataActionsContext } from "./layer/actions"
import { LayerPanel } from "./layer/panel"
import type { SeedBbox } from "./layer/seed/api"
import type * as maplibregl from "maplibre-gl"
import { NotFoundView } from "./not_found"
import { AiDraftBand, AiDraftView } from "./ai/draft"
import { StyleDraftNotice } from "./ai/draft_notice"
import { SqlDraftBody, StyleDraftBody, useMarkAiDraftExecuted } from "./ai/draft_api"
import { MapBundle } from "./map/bundle"
import { type DataPreview, MapPreview } from "./map/preview"
import { SELECTION_LIMIT, useAnchor, useDataSelection } from "./data/selection"
import LanguageSelector from "@_components/languageSelector"
import { useSaveUserLocale, useUserLocaleOnFirstVisit } from "@_manager/user_locale"
import { FitMapTo, PREVIEW_FIT, type StyleDraft, useLayers } from "./map/utils"
import { DataPanel } from "./panels"
import { LayerSqlDialog } from "./layer/sql_dialog"
import { loadQueryState, SQL_PANEL_KEY, useQueryResultState, useQuerySettings } from "./query/state"
import { SqlPanel, type SqlPanelEdit } from "./sql"
import { useTablePreview } from "./table/preview"
import { usePeekHold } from "./common/peek"
import { useTableLayerStatus } from "./table/layer_status"
import { STYLE_EDITOR_WIDTH, readStyleEditorWidth } from "./style_editor/properties"
import type { TableTab } from "./table/tabs"
import { TableView } from "./table"
import { type MapAddItem, type MapView, type OpenMapTableItem, ReadMapView, WriteMapView, tableItemsOf, useMakeTableLayer, useMapDoc, useMaps, useOpenedOtherLayer, useSwitchMap, useOpenMap } from "./map/open_map"
import { MapList } from "./map/list"
import { useMapWrites } from "./map/actions"
import { MapAddDialog, type MapAddTab } from "./map/add"
import { previewGeomColumn } from "./table/preview"
import type { MapAddTarget } from "./add_to_map_menu"
import { UsersView } from "./users"
import { SystemSettingsView } from "./system_settings"
import { RoleRequiredBanner, RoleSwitcher } from "./role_switcher"
import { AI_CHAT_MAX_RATIO, AI_CHAT_MIN_WIDTH, AiChatSheet } from "./ai/chat"
import { AiScreenText, RestoredAiChat, StoreAiChatWidth, StoredAiChatWidth, type AiChatPrompt } from "./ai/chat_api"
import { useAiInfo } from "./ai/access"
import { MyPageDialog, type MyPageSection } from "./my_page"
import { MainTutorial } from "./tutorial"
import { useStartTutorial } from "./tutorial/start"
import { DataExportMapContext, MapBoundsToBoxes } from "./data/export/api"
import { DataExportTray } from "./data/export/my_exports"
import { SystemJobsTray } from "./system_jobs_tray"
import { StartPath } from "@_src/manager/start_view"
import { AreaErrorBoundary } from "@_components/error_report"
import StartupView from "@_views/startup"
import { useAuthRoles } from "./auth_roles"
import { PaneMinWidthContext } from "./pane_min_width"

// MainView: the main screen after sign-in. It holds the header, the left rail, the left pane (data / layer / map / SQL panels), the right map preview,
// the full-screen views (table view, import, user management, system settings) and the dialogs, and keeps their state in sync with the URL (routes.tsx).
// The state of selection, the open map and drafts lives here and is passed down to the panels.

// Data import uses DuckDB-WASM, so it is loaded when opened (not included in the bundle of the first screen)
const ImportView = lazy(() => import("./import").then(m => ({ default: m.ImportView })))

// Sections of the left rail (like the Material 3 Navigation Rail). Order: material (data), then layers, then maps; SQL is last since it is shown conditionally.
// The map section is "item list on the left, map on the right"; the others are "panel on the left, preview map on the right".
// path is the route of the panel (list routes are plural); sub is a route that opens while keeping that panel shown. key is separate from the URL.
const RAIL = [
    { key: "data", path: "/tables", sub: [], icon: Icon.Table },
    { key: "layer", path: "/layers", sub: ["/layer/$uid"], icon: Icon.Layer },
    { key: "map", path: "/map", sub: ["/map/$uid"], icon: Icon.Map },
    { key: "sql", path: "/sql", sub: [], icon: Icon.Code },
] as const

type RailKey = (typeof RAIL)[number]["key"]

// Content routes of the map section (a saved map; /map is the map list)
const MAP_CONTENT_ROUTES: readonly (string | undefined)[] = ["/map/$uid"]

// One item of the rail (M3 Navigation Rail: a label under a stadium-shaped indicator).
// It is an a element, so it can be opened in another tab; pressing pushes history. MainContent decides whether it is selected, including sub routes (/layer/:uid).
const RailItem = ({ icon, label, active, ref, ...rest }: ComponentPropsWithRef<"a"> & { icon: Icon.IconComponent, label: string, active: boolean }) => (
    <Box
        component="a"
        ref={ref}
        aria-current={active ? "page" : undefined}
        {...rest}
        sx={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 0.5,
            py: 0.75,
            color: active ? "text.primary" : "text.secondary",
            textDecoration: "none",
            outline: "none",
            "& .rail-indicator": {
                width: 56,
                height: 32,
                borderRadius: 999,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                bgcolor: active ? "secondary.container" : "transparent",
                color: active ? "secondary.onContainer" : "inherit",
                transition: "background-color .2s cubic-bezier(0.2, 0, 0, 1)",
            },
            "&:hover .rail-indicator": { bgcolor: active ? "secondary.container" : "action.hover" },
            "&:focus-visible .rail-indicator": { outline: 2, outlineColor: "primary.main", outlineStyle: "solid" },
        }}
    >
        <span className="rail-indicator">{createElement(icon, { filled: active })}</span>
        <Typography variant="caption" sx={{ fontWeight: active ? 700 : 500, lineHeight: 1.2 }}>{label}</Typography>
    </Box>
)
const RailLink = createLink(RailItem)

// Logo in the header. Pressing it returns home (the start view: /tables by default, or /map as set in My account). It is an a element, so it can be opened in another tab.
// If there are unsaved changes, useBlocker of the open screen (table, style, system settings) asks before leaving.
const HomeAnchor = ({ ref, ...rest }: ComponentPropsWithRef<"a">) => (
    <Box
        component="a"
        ref={ref}
        {...rest}
        sx={{
            display: "inline-flex",
            alignItems: "center",
            lineHeight: 0,
            borderRadius: 1,
            outline: "none",
            "&:focus-visible": { outline: 2, outlineColor: "primary.main", outlineStyle: "solid" },
        }}
    />
)
const HomeLink = createLink(HomeAnchor)

// Widths of the left panel and the right map (remembered by useDefaultLayout in localStorage). Remembered separately for the map section (narrow left, an item list) and the others
const MAIN_LAYOUT_ID = "kazamap:main"
const MAP_LAYOUT_ID = "kazamap:main:map"
const PREVIEW_DEFAULT_PERCENT = 42
const MAP_DEFAULT_PERCENT = 72
// Minimum widths of the left panel and the right map, and the width of the separator between them
const PANE_MIN_WIDTH = 320
const PANE_SEPARATOR_WIDTH = 8
// Width needed for the left panel, the map and the drawer to sit side by side at their minimum widths when the style drawer is open. If not enough, the left panel is collapsed
// (if the width at which the top buttons do not wrap is larger, that is used: authoringMinWidth)
const EDITING_MIN_WIDTH = PANE_SEPARATOR_WIDTH + PANE_MIN_WIDTH + STYLE_EDITOR_WIDTH
// Left pane of the map section: maximum width, width while the drawer is open (also the minimum), and the narrow strip used when even that does not fit (marks for visibility and color; the strip of the item list)
const MAP_PANE_MAX_WIDTH = 480
const MAP_PANE_EDITING_WIDTH = 300
const MAP_PANE_STRIP_WIDTH = 64
// Width at which, with the drawer open, the left at 300px and the map at its minimum fit / with the strip (no separator) they fit. If the strip does not fit either, the left is collapsed
const MAP_EDITING_MIN_WIDTH = MAP_PANE_EDITING_WIDTH + PANE_SEPARATOR_WIDTH + PANE_MIN_WIDTH + STYLE_EDITOR_WIDTH
const MAP_STRIP_MIN_WIDTH = MAP_PANE_STRIP_WIDTH + PANE_MIN_WIDTH + STYLE_EDITOR_WIDTH
// Whether the right map is hidden ("1"; when hidden with the hide / show button or by collapsing the separator)
const PREVIEW_HIDDEN_KEY = "kazamap:main:preview_hidden"
/** How long a map fetched for the list preview is kept (it is not fetched again when moving between rows) */
const PEEK_STALE_MS = 5 * 60_000

const styles = {
    root: {
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        width: "100vw",
        overflow: "hidden",
    },
    header: {
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: "0.75rem",
        padding: "0 0.5rem 0 1rem",
        minHeight: "48px",
    },
        // Panels and the map sit as rounded surfaces (paper) on the ground (background.default). They are separated by the brightness of surfaces, not by lines
    body: {
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "row",
        gap: "8px",
        paddingInlineEnd: "8px",
        paddingBottom: "8px",
    },
        // While the rail is collapsed (table view, etc.), the rail side keeps a margin too
    bodyFull: {
        paddingInlineStart: "8px",
    },
    rail: {
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: "4px",
        paddingTop: "4px",
        width: "80px",
        flexShrink: 0,
    },
    pane: {
        borderRadius: "16px",
        overflow: "hidden",
    },
        // The left panel and the right map (the width is changed by dragging; the map can collapse. react-resizable-panels)
    split: {
        flex: 1,
        minWidth: 0,
        display: "flex",
    },
    splitPanel: {
        display: "flex",
        flexDirection: "column",
    },
    paneFill: {
        flex: 1,
        minHeight: 0,
    },
        // Table view. While it is open, the left side (rail and authoring) and the preview are collapsed
    tableView: {
        flex: 1,
        minWidth: 0,
    },
        // Collapsing does not unmount (so the search and filter of the list are kept when coming back)
    collapsed: {
        display: "none",
    },
} satisfies StyleSet

/**
 * Shows the contents after the active regions (usePluginCheck) are decided. Until then the startup screen stays
 * (drawing nothing would leave a blank moment between the startup screen and the main screen).
 */
const MainView = () => usePluginCheck() ? <MainContent /> : <StartupView phase="env" />

const MainContent = () => {
    const LE = useStyleEditorLocale()
    const { layer_panel: LL, maps: LM, shell: LShell, data: LData, working_map: LWM, not_found: LNF } = useMainLocale()
    const { state: appState, setUser, updateUser } = useContext(AppDataContext)
    const { PostFirst } = UseApiManager()
    const [menuAnchorEl, setMenuAnchorEl] = useState<HTMLElement | null>(null)
    const LTotp = useLoginLocale().admin.totp
        // My account (display settings, API keys, password change, two-factor authentication)
    const LMy = useMyPageLocale()
    const [myPageOpen, setMyPageOpen] = useState(false)
        // Section to open ("See in My account" of the export icon in the header)
    const [myPageSection, setMyPageSection] = useState<MyPageSection | undefined>(undefined)
    const LTutorial = useTutorialLocale()
    const startTutorial = useStartTutorial()
        // The chapter open from "Guide" of the account menu
    const LGuide = useGuideLocale()
    const [guideOpen, setGuideOpen] = useState<GuideId | null>(null)
        // The left rail panel is derived from the URL. For a URL that is not a panel (not found), the last panel is kept collapsed (so the list filters are kept)
    const navigate = useNavigate()
    const routeId = useRouterState({ select: s => s.matches.at(-1)?.routeId })
    const search = useSearch({ strict: false })
    const pathname = useRouterState({ select: s => s.location.pathname })
    const routePanel = RAIL.find(r => r.path === routeId || (r.sub as readonly string[]).includes(routeId ?? ""))?.key
    const [active, setActive] = useState<RailKey>(routePanel ?? "data")
    if (routePanel && routePanel !== active) { setActive(routePanel) }
        // The list of the map section (/map). Switches between the contents (/map/:uid) and the left pane
    const mapListRoute = routeId === "/map"
        // On a narrow width (the left and the map do not fit at their minimum widths), only one of them is shown full width. Whether the map is shown (the map contents show the map; the map list and the others show the left).
        // Decided again when moving between panels and between the map list and the contents.
    const narrowFirst = routePanel === "map" && !mapListRoute
    const [narrowMap, setNarrowMap] = useState(narrowFirst)
    const narrowKey = routePanel ? `${routePanel}${mapListRoute ? ":list" : ""}` : null
    const [narrowFor, setNarrowFor] = useState(narrowKey)
    if (narrowKey && narrowKey !== narrowFor) {
        setNarrowFor(narrowKey)
        setNarrowMap(narrowFirst)
    }
        // Map section: the right map is not hidden (no hide / show button, and whether to show is not remembered). The left is the map list or the item list (MapBundle)
    const mapSection = active === "map"
    const mapList = mapSection && mapListRoute
    const mapContent = mapSection && MAP_CONTENT_ROUTES.includes(routeId)
        // What the map section showed last (where "Map" of the rail goes)
    const [mapView, setMapView] = useState(ReadMapView)
    const routeMapView: MapView | null = mapList ? "list" : mapContent ? "content" : null
    if (routeMapView && routeMapView !== mapView) { setMapView(routeMapView) }
    useEffect(() => WriteMapView(mapView), [mapView])
        // Row preview of the list: stops when leaving the list. A map fetched is kept long so the same map is not fetched again however often it is shown.
        // While the cursor moves from the list to the right map (across the separator), the preview stays (peek.ts)
    const { uid: peekUid, set: setPeekUid, hold: holdPeek, release: releasePeek } = usePeekHold(mapList)
    const peekDoc = useMapDoc(peekUid, PEEK_STALE_MS)
    const peek = peekUid && peekDoc.data?.uid === peekUid ? peekDoc.data : null
        // The right map. "Wanted" (previewWanted: hidden by the hide / show button or by collapsing the separator; remembered in localStorage) is separate from
        // "currently shown" (previewOpen: the size of the Panel). When the window is narrow the library collapses it because both minimum widths do not fit, but that is not intended,
        // so it is not remembered, and it is shown again when the window widens
    const [previewWanted, setPreviewWantedState] = useState(() => readStorage(PREVIEW_HIDDEN_KEY) !== "1")
    const setPreviewWanted = useCallback((wanted: boolean) => {
        setPreviewWantedState(wanted)
        writeStorage(PREVIEW_HIDDEN_KEY, wanted ? "0" : "1")
    }, [])
    const [previewOpen, setPreviewOpen] = useState(true)
    const previewRef = usePanelRef()
        // "Show" shows it again even if it is still wanted (collapsed only by narrowness), so each press changes a number (watched by the effect for the pane sizes below; also used from focusLayer, which is called while rendering)
    const [previewNonce, setPreviewNonce] = useState(0)
    const showPreview = useCallback(() => {
        setPreviewWanted(true)
        setNarrowMap(true)
        setPreviewNonce(n => n + 1)
    }, [setPreviewWanted])
        // While the separator is held or moved with the keyboard (if it was collapsed or expanded by holding or Enter, that is remembered as intent)
    const separatorDragging = useRef(false)
        // Width of the map (onPreviewResize). Even if it becomes 0 while held, previewOpen is not changed; it is matched on release (up below)
    const previewWidth = useRef(-1)
        // The same as separatorDragging, for render: on release the left panel's width constraint, held back while holding, is brought to the current
        // value (authoringConstraints)
    const [dragging, setDragging] = useState(false)
    useEffect(() => {
                // If the separator is removed at once when the map was made 0 while held, the library re-registers the old Group of the held separator on release,
                // and two Groups with the same id remain (after that, no separator could be dragged). So the separator (shown by previewOpen)
                // is removed after release.
        const up = () => {
            if (!separatorDragging.current) { return }
            separatorDragging.current = false
            setDragging(false)
            if (previewWidth.current >= 0) { setPreviewOpen(previewWidth.current > 0) }
        }
        window.addEventListener("pointerup", up)
        window.addEventListener("keyup", up)
        return () => {
            window.removeEventListener("pointerup", up)
            window.removeEventListener("keyup", up)
        }
    }, [])
    const onPreviewResize = useCallback((size: { inPixels: number }) => {
        previewWidth.current = size.inPixels
        if (!separatorDragging.current || size.inPixels > 0) { setPreviewOpen(size.inPixels > 0) }
        if (separatorDragging.current && !mapSection) { setPreviewWanted(size.inPixels > 0) }
    }, [setPreviewWanted, mapSection])
    const previewShown = previewWanted || mapSection
        // Entry for the seed dialog (when the user may export) to take an extent from the right map: the current view, and having the user draw a rectangle
    const canExport = appState.user?.canExport === true
    const previewMap = useRef<maplibregl.Map | null>(null)
    const getPreviewMap = useCallback(() => previewMap.current, [])
    const onPreviewMap = useCallback((m: maplibregl.Map | null) => { previewMap.current = m }, [])
    const [rectPick, setRectPick] = useState<((bbox: SeedBbox | null) => void) | null>(null)
    const seedRange = useMemo(() => canExport ? {
        getBounds: (): SeedBbox | null => {
            const b = previewMap.current?.getBounds()
            return b ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : null
        },
        pickRect: () => new Promise<SeedBbox | null>(resolve => {
            showPreview()
            setRectPick(() => (bbox: SeedBbox | null) => {
                setRectPick(null)
                resolve(bbox)
            })
        }),
    } : undefined, [canExport, showPreview])
        // "Current extent of the map" of the data export dialog: the view extent of the right map (null if there is no map)
    const dataExportBounds = useCallback(() => {
        const b = previewMap.current?.getBounds()
        return b ? MapBoundsToBoxes([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]) : null
    }, [])
        // The open table (/table/:uid). The tab below is ?tab=
    const tableMatch = useMatch({ from: "/table/$uid", shouldThrow: false })
    const openTable = tableMatch?.params.uid
        // Data import (/import, /import/:id). While open, like the table view, the left side and the preview are collapsed
    const importJobMatch = useMatch({ from: "/import/$id", shouldThrow: false })
    const importMatch = useMatch({ from: "/import", shouldThrow: false })
    const importing = routeId === "/import" || !!importJobMatch
        // User management (admin only; route /admin/users) and system settings (admin only; /admin/settings).
        // Like import, the left side and the preview are collapsed
    const LU = useUsersLocale()
    const LSys = useSetupLocale().settings
    const isAdmin = appState.user?.role === "admin"
        // Marker shown while signed in with the server administration account. Not shown with no authentication (type: none), where everyone is this account
    const localAdminMark = appState.user?.localAdmin === true && !appState.user?.noAuth
    const managingUsers = routeId === "/admin/users" && isAdmin
        // A draft made by AI (/draft/:uid). When read, it is replaced with the screen of its kind (AiDraftView)
    const draftMatch = useMatch({ from: "/draft/$uid", shouldThrow: false })
    const openingDraft = draftMatch?.params.uid ?? null
    const editingSystem = routeId === "/admin/settings" && isAdmin
        // On close: go back if the user came from inside the app, go to the list if the URL was opened directly (going back from a directly opened URL would leave the app)
    const router = useRouter()
    const canGoBack = useCanGoBack()
    const closeToList = useCallback(() => {
        if (canGoBack) { router.history.back() } else { void navigate({ to: "/tables" }) }
    }, [canGoBack, router, navigate])
        // /sql for users who cannot use SQL and /admin/ for non-admins are also made "not found"
    const querySettings = useQuerySettings()
    const sqlEnabled = querySettings.data?.enabled === true

        // If a URL that also ends the IdP sign-in is returned, go to the IdP (returning to the top). Otherwise only the kazamap session is discarded and the sign-in screen is shown
    const onLogout = useCallback(async () => {
        setMenuAnchorEl(null)
                // Drop the key that decrypts the user's own AI key from the tab's memory (the server's key is not removed by sign-out)
        ForgetAiSecretCache()
                // Also end the Firebase SDK sign-in (it was already ended right after the exchange, so normally nothing happens)
        await FirebaseSignOut()
        try {
            const res = await PostFirst<{ logout_url?: string | null }>("auth/logout")
            if (res?.logout_url) {
                window.location.assign(res.logout_url)
                return
            }
        } catch (e) {
            console.warn("[MainView]", "logout failed", e)
        }
        setUser(null)
    }, [PostFirst, setUser])

        // Open map state: the list of layers checked in the layer list (localStorage) and the open layer (its style is edited next to the right map)
    const layers = useLayers()
        // Not removed while reloading (a layer added right after saving is not in the old list until it is reloaded)
    const openMap = useOpenMap(layers.isSuccess && !layers.isFetching ? layers.data : undefined)
    const switchMap = useSwitchMap(openMap)
        // URL of the contents of the open map: /map/:uid. If there is no open map, the map list
    const openMapUid = openMap.current.kind === "saved" ? openMap.current.uid : null
    const mapPath = useMemo(() => openMapUid ? { to: "/map/$uid" as const, params: { uid: openMapUid } } : { to: "/map" as const }, [openMapUid])
        // "Map" of the rail: inside the map section it goes to the list; from other sections it goes to what was shown last (the open map if it was the contents)
    const railMapPath = !mapSection && mapView === "content" ? mapPath : { to: "/map" as const }
        // Layers added together by "Overlay" of the map of the table view (the layers shown on the right map)
    const openMapShown = useMemo(() => openMap.items.filter(i => i.visible).map(i => i.uid), [openMap.items])
        // The open layer is /layer/:uid. Either the user's own layer, another user's layer placed in a saved map (admin),
        // or another user's layer opened from "All" of the list (admin; fetched one at a time). Otherwise "not found"
    const layerMatch = useMatch({ from: "/layer/$uid", shouldThrow: false })
    const selectedLayer = layerMatch?.params.uid ?? null
    const openedOther = useOpenedOtherLayer(selectedLayer, layers.data, openMap.extraLayers)
        // Items selected in the layer list (in the order selected: later = in front). Memory only (like data, kept when moving between sections, lost on reload).
        // If the open layer (URL) is not included, just that one (opened from elsewhere, back / forward). If nothing is open, empty
    const [layerPicked, setLayerPicked] = useState<readonly string[]>([])
    const layerSelection = useMemo<readonly string[]>(
        () => !selectedLayer ? [] : layerPicked.includes(selectedLayer) ? layerPicked : [selectedLayer],
        [selectedLayer, layerPicked],
    )
        // Whether selecting has started with a long press, the mark at the left or Cmd/Ctrl + click (then numbers are shown even for one). Reset by open / clear all.
        // When opened from elsewhere (the open layer is not in layerPicked) it was just opened, so it does not count
    const [layerPickStarted, setLayerPickStarted] = useState(false)
    const layerPicking = layerPickStarted && !!selectedLayer && layerPicked.includes(selectedLayer)
        // Layers passed to the right map (including an opened layer of another user)
    const previewLayers = useMemo(() => openedOther ? [...(layers.data ?? []), openedOther] : layers.data, [layers.data, openedOther])
        // Row preview of the layer list: only while nothing is open, the hovered layer is shown alone on the right map (like the map list, it stops when the cursor leaves the list and the right map).
        // While one is open, it is not shown (so the layer being edited in the drawer and the map do not disagree). The right map can only fetch what is in previewLayers (others' layers of "All" for admin are not shown)
    const layerPeek = usePeekHold(active === "layer" && !selectedLayer)
    const setLayerPeek = layerPeek.set
    const peekLayer = useCallback((uid: string | null) => {
        setLayerPeek(uid && layers.data?.some(l => l.uid === uid) ? uid : null)
    }, [setLayerPeek, layers.data])
        // Layers overlaid on the right map (in the order selected; if nothing is open, the one hovered row)
    const layerShown = useMemo<readonly string[]>(
        () => layerSelection.length ? layerSelection : layerPeek.uid ? [layerPeek.uid] : [],
        [layerSelection, layerPeek.uid],
    )
    const [styleDraft, setStyleDraft] = useState<StyleDraft | null>(null)
        // The layer opened from "Style" of a row of the open map's item list in the map section (the URL stays the map contents; closed when leaving the map contents)
    const [mapStyleUid, setMapStyleUid] = useState<string | null>(null)
    if (!mapContent && mapStyleUid) { setMapStyleUid(null) }
        // The drawer of a layer that is no longer in the item list (the map was changed, or it was removed with x) is closed too. If it stayed open, "this map only" would not work and the layer would be overwritten silently.
        // Not decided while a saved map is being read, since the list is empty then
    const openMapPending = openMap.current.kind === "saved" && !openMap.current.doc
    if (mapContent && mapStyleUid && !openMapPending && !openMap.has(mapStyleUid)) { setMapStyleUid(null) }
        // Draft of a map-only style made by AI: once that map is opened and read, the drawer of that layer is opened (only once).
        // If the layer is not in the map (it was removed after the draft), it becomes missing and the notice below (setNotice) tells it
    const [mapStyleOpen, setMapStyleOpen] = useState<{ mapUid: string, layerUid: string, missing?: true } | null>(null)
    if (mapStyleOpen && !mapStyleOpen.missing && mapContent && openMapUid === mapStyleOpen.mapUid && !openMapPending) {
        if (openMap.has(mapStyleOpen.layerUid)) {
            setMapStyleOpen(null)
            setMapStyleUid(mapStyleOpen.layerUid)
        } else {
            setMapStyleOpen({ ...mapStyleOpen, missing: true })
        }
    }
    const [splitWidth, setSplitWidth] = useState(0)
    const [splitEl, setSplitEl] = useState<HTMLDivElement | null>(null)
    useEffect(() => {
        if (!splitEl) { return }
        const observer = new ResizeObserver(([entry]) => setSplitWidth(entry.contentRect.width))
        observer.observe(splitEl)
        return () => observer.disconnect()
    }, [splitEl])
        // Minimum width of the left panel: the width at which the top buttons (reload DB, import, new table, etc.) do not wrap (measured, since it changes with the language).
        // The map section keeps its fixed widths
    const [toolbarMinWidth, setToolbarMinWidth] = useState(0)
    const authoringMinWidth = Math.max(PANE_MIN_WIDTH, toolbarMinWidth)
        // While layers are being selected at a width where the list, the map and the drawer do not fit side by side, the drawer stays closed, because it would hide the list
        // and no second layer could be selected (the selected layers are still overlaid on the map). Unsaved style changes keep the drawer open
    const pickingWithoutDrawer = !mapSection && layerPicking && !styleDraft?.dirty && splitWidth > 0 && splitWidth < authoringMinWidth + EDITING_MIN_WIDTH
        // The layer whose style is being edited (the layer section: /layer/:uid; the map section: the one opened from the item list; also a table row of the item list)
    const styleUid = mapSection ? mapStyleUid : pickingWithoutDrawer ? null : selectedLayer
    const editing = !!styleUid && (!!layers.data?.some(l => l.uid === styleUid) || openMap.extraLayers.some(l => l.uid === styleUid)
        || (!mapSection && openedOther?.uid === styleUid)
        || (mapSection && openMap.items.some(i => i.kind === "table" && i.uid === styleUid)))
        // Not decided while a saved map is being read, or a layer of another user placed in it or opened by an admin is being fetched
    const selectedPending = !!selectedLayer && (openedOther === undefined
        || (openMap.current.kind === "saved" && !openMap.current.doc) || (openMap.has(selectedLayer) && !openMap.missing.has(selectedLayer)))
    const layerNotFound = !!selectedLayer && layers.isSuccess && !editing && !pickingWithoutDrawer && !selectedPending
        // The pair of the left panel and the right map. The pair to apply is decided in one place, the effect below, and only the pair in % (savedLayout; savedMapLayout for the map section) is remembered:
        // - Hidden (previewShown is false; the map section never hides) -> the map is collapsed.
        // - While the style drawer is open -> the map is widened to "the remembered ratio's width + the drawer" (the map is not narrowed; the left goes down to its minimum).
        //   Below the width where the left, the map and the drawer do not fit at their minimum (EDITING_MIN_WIDTH), the left is collapsed and the map and the drawer use the full width. Widened or collapsed pairs are not remembered.
        //   In the map section the left is 300px; where that does not fit it shrinks to a narrow strip (64px) of visibility and color marks, and where even the strip does not fit it is collapsed.
        // - Otherwise -> the remembered pair. It is reapplied only on close, on pressing "Show", on entering / leaving the map section, and when the map or the left is collapsed (by the library because of narrowness, or by editing)
        //   (dragging the separator or resizing the window keeps the ratio in the library). Where both minimum widths do not fit (phones), the left is shown and the map is collapsed (shown with "Show map").
        // The minimum widths are not changed during editing (if changed, the library would first widen to that width)
    const mainLayout = useDefaultLayout({ id: MAIN_LAYOUT_ID, storage: layoutStorage })
    const mapLayout = useDefaultLayout({ id: MAP_LAYOUT_ID, storage: layoutStorage })
    const { onLayoutChanged: saveMainLayout } = mainLayout
    const { onLayoutChanged: saveMapLayout } = mapLayout
    const savedLayout = useRef<Layout | undefined>(mainLayout.defaultLayout)
    const savedMapLayout = useRef<Layout | undefined>(mapLayout.defaultLayout)
        // The initial pair of the Group (used only at mount; when the section changes, the effect below reapplies it)
    const [initialLayout] = useState(() => mapSection ? mapLayout.defaultLayout : mainLayout.defaultLayout)
        // Whether editing and whether the map section: set before applying the pair, so that the pair widened by onMainLayoutChanged is not remembered and is remembered in the section's pair
    const editingRef = useRef(false)
    const mapSectionRef = useRef(mapSection)
    const groupRef = useGroupRef()
    const hideAuthoring = editing && previewShown && splitWidth > 0 && splitWidth < (mapSection ? MAP_STRIP_MIN_WIDTH : authoringMinWidth + EDITING_MIN_WIDTH)
        // Map section with the drawer open, at a width (such as 1024) where the map does not fit with the left at 300px: the left becomes a narrow strip
    const mapStrip = editing && mapSection && !hideAuthoring && splitWidth > 0 && splitWidth < MAP_EDITING_MIN_WIDTH
        // With the drawer open at a width where even the strip does not fit, either the map or the style editing is shown full width, switched with a header button (style editing when just opened)
    const editorSwitch = hideAuthoring && splitWidth < MAP_STRIP_MIN_WIDTH
    const [editorShown, setEditorShown] = useState(true)
    const [editorFor, setEditorFor] = useState(styleUid)
    if (styleUid !== editorFor) {
        setEditorFor(styleUid)
        setEditorShown(true)
    }
    const narrow = splitWidth > 0 && splitWidth < (mapSection ? PANE_MIN_WIDTH : authoringMinWidth) + PANE_MIN_WIDTH + PANE_SEPARATOR_WIDTH
    const authoringRef = usePanelRef()
        // Whether the left panel is collapsed (collapsible is kept until it is restored; without collapsible it cannot be made 0)
    const [authoringHidden, setAuthoringHidden] = useState(false)
        // Width constraint of the left panel. When this changes the library re-registers the Panel, and while the separator is held, as with removing the separator,
        // two Groups with the same id remain (up above). While held it stays at the previous value, and on release (dragEnd) it takes the current one
    const nextAuthoringConstraints = {
        minSize: `${mapSection ? MAP_PANE_EDITING_WIDTH : authoringMinWidth}px`,
                // The map section has a maximum of 480px (except in the narrow width where only the left is shown)
        maxSize: mapSection && !narrow ? `${MAP_PANE_MAX_WIDTH}px` : undefined,
                // The strip is held as the collapsed width (to make it narrower than the minimum width)
        collapsible: hideAuthoring || authoringHidden || (narrow && narrowMap) || mapStrip,
        collapsedSize: mapStrip ? `${MAP_PANE_STRIP_WIDTH}px` : "0px",
    }
    const [heldAuthoringConstraints, setHeldAuthoringConstraints] = useState(nextAuthoringConstraints)
    if (!dragging && !_.isEqual(heldAuthoringConstraints, nextAuthoringConstraints)) { setHeldAuthoringConstraints(nextAuthoringConstraints) }
    const authoringConstraints = dragging ? heldAuthoringConstraints : nextAuthoringConstraints
        // On close (restore) or "Show" (reveal), reapply the remembered pair. Kept until applied (even if a frame is cancelled, it is applied in the next frame)
    const pendingLayout = useRef({ restore: false, reveal: false })
    const lastEditing = useRef(false)
    const lastNonce = useRef(previewNonce)
        // Also applied at mount (when opened in the map section, the Group's default may not be that section's pair)
    const lastMapSection = useRef<boolean | null>(null)
    useEffect(() => {
        editingRef.current = editing
        mapSectionRef.current = mapSection
        if (lastEditing.current && !editing) { pendingLayout.current.restore = true }
        if (lastNonce.current !== previewNonce) { pendingLayout.current.reveal = true }
        if (lastMapSection.current !== mapSection) { pendingLayout.current.restore = true }
        lastEditing.current = editing
        lastNonce.current = previewNonce
        lastMapSection.current = mapSection
                // While a full-screen view is shown, the split box is display: none (width 0), so it is not touched
        if (splitWidth === 0) { return }
                // A change of collapsible (hideAuthoring) takes effect after the library re-registers, so it is done in the next frame
        const frame = requestAnimationFrame(() => {
            const group = groupRef.current
            const preview = previewRef.current
            const authoring = authoringRef.current
            if (!group || !preview || !authoring) { return }
            const { restore, reveal } = pendingLayout.current
            pendingLayout.current = { restore: false, reveal: false }
            const saved = mapSection ? savedMapLayout.current?.preview ?? MAP_DEFAULT_PERCENT : savedLayout.current?.preview ?? PREVIEW_DEFAULT_PERCENT
            const both = (previewPercent: number) => group.setLayout({ authoring: 100 - previewPercent, preview: previewPercent })
            if (!previewShown) {
                if (!preview.isCollapsed() || authoring.isCollapsed()) { both(0) }
                return
            }
            if (editing) {
                if (hideAuthoring) {
                    both(100)
                    return
                }
                                // While the strip is shown there is no separator, so the base is the width of the split as it is
                if (mapStrip) {
                    both(100 - MAP_PANE_STRIP_WIDTH / splitWidth * 100)
                    return
                }
                                // The library's % is based on the total width of the panes (excluding the separator). The drawer's width is the remembered one (changeable by dragging its left edge).
                                // In the map section the left is 300px
                const base = splitWidth - PANE_SEPARATOR_WIDTH
                const drawer = readStyleEditorWidth()
                const map = mapSection ? base - MAP_PANE_EDITING_WIDTH
                    : Math.min(Math.max(base * saved / 100 + drawer, PANE_MIN_WIDTH + drawer), base - authoringMinWidth)
                both(map / base * 100)
                return
            }
            if (narrow) {
                both(narrowMap ? 100 : 0)
                return
            }
            if (restore || reveal || preview.isCollapsed() || authoring.isCollapsed()) { both(saved) }
        })
        return () => cancelAnimationFrame(frame)
    }, [editing, mapSection, previewShown, previewNonce, hideAuthoring, mapStrip, narrow, narrowMap, splitWidth, authoringMinWidth, groupRef, previewRef, authoringRef])
        // Collapsed widths (0, for the map or the left) are not remembered (whether to show is previewWanted).
        // A pair whose total exceeds 100% because both minimum widths (320px) do not fit on a narrow screen is not remembered either (it would return to 50:50 on reload and the ratio chosen on a wide screen would be lost)
        // Only what the user did with the separator (pointer, keyboard, double click) is remembered. The library also reports the pairs it adjusts by itself
        // (the minimum / maximum widths change with the section) and the ones applied by the effect above, and those would replace the width the user chose
    const onMainLayoutChanged = useCallback((layout: Layout, meta: LayoutChangedMeta) => {
        if (!meta.isUserInteraction) { return }
        if (!editingRef.current && layout.preview > 0 && layout.authoring > 0 && layout.authoring + layout.preview <= 100.5) {
            if (mapSectionRef.current) {
                savedMapLayout.current = layout
                saveMapLayout(layout, meta)
            } else {
                savedLayout.current = layout
                saveMainLayout(layout, meta)
            }
        }
    }, [saveMainLayout, saveMapLayout])
        // Leaving the open layer (to another layer, or a URL that is not a layer; back / forward too) closes the drawer and loses unsaved style changes, so confirm.
        // Staying on the same layer does not ask. Closing the tab or reloading is handled by beforeunload
    const styleDirty = !!styleDraft?.dirty
        // The button states the result of pressing it
    const confirmDiscardStyle = useCallback(() => getDialog().confirm(LE.discard_confirm, { okLabel: LM.leave.ok, cancelLabel: LM.leave.cancel }), [LE.discard_confirm, LM.leave])
    const confirmLeaveLayer = useCallback(async (next: string | null) =>
        next === selectedLayer || !styleDirty || await confirmDiscardStyle(), [selectedLayer, styleDirty, confirmDiscardStyle])
        // The drawer of the map section puts changes into the map's items at once (a draft does not become unsaved), so there is no confirmation
    const shouldBlockLayer = useCallback<ShouldBlockFn>(async ({ next }) =>
        !await confirmLeaveLayer(next.routeId === "/layer/$uid" ? next.params.uid : null), [confirmLeaveLayer])
        // Opens / closes the drawer of the map section
    const selectMapStyle = useCallback((uid: string | null) => setMapStyleUid(uid), [])
    useBlocker({ shouldBlockFn: shouldBlockLayer, disabled: !styleDirty })
        // Switches the open layer or closes it (closing pushes the layer list; the list is shown beside, so it moves to the list instead of going back). Returns true if switched.
        // It moves after opening, so it confirms here and then moves without the blocker (a transition stopped by the blocker never resolves the navigate Promise)
    const selectLayer = useCallback(async (uid: string | null) => {
        if (uid === selectedLayer) { return true }
        if (!await confirmLeaveLayer(uid)) { return false }
        void navigate({ ...(uid ? { to: "/layer/$uid", params: { uid } } : { to: "/layers" }), ignoreBlocker: true })
        return true
    }, [selectedLayer, confirmLeaveLayer, navigate])
        // Hover preview of the data list
    const tablePreview = useTablePreview()
        // A table row that is not a layer of the item list: its in-place layer
    const openMapTables = useMemo(() => tableItemsOf(openMap.items).map(t => ({ uid: t.uid, geomColumn: t.geom })), [openMap.items])
    const tableStatus = useTableLayerStatus(openMapTables)
        // "Make a layer" of a table row of the item list (the ... menu and the drawer of a table row). If it was open in the drawer, switch to the drawer of the layer made
    const tableLayer = useMakeTableLayer(openMap, tableStatus)
    const makeTableLayer = (item: OpenMapTableItem) => void tableLayer.makeLayer(item, uid => setMapStyleUid(cur => cur === item.uid ? uid : cur))

        // ---- Data section: selection, the item being looked at, and the anchor ----
    const queryClient = useQueryClient()
        // Colors of stripes, tags and the map (colors of the basemap now shown; reported by the right map)
    const [dataColors, setDataColors] = useState<MapColors>(DEFAULT_MAP_COLORS.dark)
    const selection = useDataSelection(Math.min(SELECTION_LIMIT, dataColors.palette.length))
    const selectedLayerItems = useMemo(
        () => selection.items.map(s => ({ uid: s.table.uid, geomColumn: s.geomColumn })),
        [selection.items],
    )
    const selectionStatus = useTableLayerStatus(selectedLayerItems)
    const [anchored, setAnchored] = useAnchor()
        // Number added to tile URLs: raised each time the data section is entered and when the DB is reloaded.
        // The hover preview uses the same tiles as the selected ones, so it changes together with this number
    const [tileSession, setTileSession] = useState(1)
    const [sessionFor, setSessionFor] = useState<RailKey>(active)
    if (sessionFor !== active) {
        setSessionFor(active)
        if (active === "data") { setTileSession(n => n + 1) }
    }
        // Tables found to have only empty geometries after hovering (turns the mark of the list row into a warning)
    const [noFeatureUids, setNoFeatureUids] = useState<ReadonlySet<string>>(() => new Set())
    const shownPreview = tablePreview.state.shown
    if (shownPreview?.kind === "layer" && !shownPreview.layer.extent && !noFeatureUids.has(shownPreview.table.uid)) {
        setNoFeatureUids(new Set([...noFeatureUids, shownPreview.table.uid]))
    }
    const onScanned = useCallback(() => {
        setTileSession(n => n + 1)
        setNoFeatureUids(new Set())
                // A table whose structure changed also changes the layer SQL, so the in-place layer is made again
        void queryClient.invalidateQueries({ queryKey: ["table_layer"] })
    }, [queryClient])
        // "Add to map": a table is added as a table row of the item list without making a layer; a layer is added to the list as is. A dialog tells the user afterwards (notifyAdded below)
        /** Table -> table row of the item list (null for a table with no geometry column). The color is one not in used (the colors of table rows already in the list); the chosen color is added to used. */
    const tableItemOf = (table: TableListItem, used: Set<string>): Omit<OpenMapTableItem, "kind" | "visible" | "opacity"> | null => {
        const geom = previewGeomColumn(table)
        const column = table.geom_columns?.find(g => g.name === geom)
        if (!geom || !column) { return null }
        const palette = dataColors.palette
        const color = palette.find(c => !used.has(c)) ?? palette[used.size % palette.length] ?? dataColors.active
        used.add(color)
        return { uid: table.uid, geom, geomType: column.geom_type, name: table.table_name, color }
    }
        /** Adds a table to the item list. used is the colors in use (when adding several, the colors just added are put into it too) */
    const addTableToMap = (table: TableListItem, used = new Set(tableItemsOf(openMap.items).map(t => t.color))) => {
        const item = tableItemOf(table, used)
        if (item) { openMap.addTable(item) }
        return !!item
    }
        // Name of the open map = the map to add to (button tooltip, notice, save dialog).
        // null if there is no open map or it is not read yet (a map is always a saved map)
    const openMapName = openMap.current.kind === "saved" ? openMap.current.doc?.name ?? null : null
    /**
     * Dialog after adding: says "Added to <map>" and that the map is not saved yet (whatever is added goes into the unsaved changes of that map),
     * and lets the user choose [Stay here] or [Go to the map].
     */
    const notifyAdded = async (map: string, uid: string) => {
        const go = await getDialog().confirm(LData.added.unsaved, {
            title: LData.added.message.replace("{map}", map),
            okLabel: LData.added.open_map,
            cancelLabel: LData.added.stay,
        })
        if (go) { await navigate({ to: "/map/$uid", params: { uid } }) }
    }
        // "+ New map": made as "Untitled map" without asking a name. With openIt it becomes the map being viewed (not changed when "add to a new map" comes from outside).
        // Unsaved changes stay per map, so there is no confirmation. Returns the map if it could be made
    const savedMaps = useMaps()
    const { create: createMap } = useMapWrites(openMap)
    const newMap = (openIt = true) => createMap((savedMaps.data ?? []).map(m => m.name), [], openIt)
        // Targets to add to (the footer's [Make a map v] of the data and layer lists, and "Add to map >" of the ... menu):
        // editable saved maps (most recently updated first; same as the map list) and a new map. Whatever is added goes into the unsaved changes of that map
        // (a table as a table row, a layer as a layer row. A new map is made empty first, then filled)
    const addTargets = useMemo<MapAddTarget[]>(() => [
        ...(savedMaps.data ?? []).filter(m => m.access !== "view")
            .toSorted((a, b) => b.updated_at.localeCompare(a.updated_at))
            .map(m => ({ kind: "saved" as const, uid: m.uid, name: m.name })),
        { kind: "new" },
    ], [savedMaps.data])
        /** The map to add to (made if it is a new map). null if it could not be made */
    const targetMap = async (target: MapAddTarget) => target.kind === "saved" ? target : await newMap(false)
    const failAdd = () => getDialog().alert(LM.errors.failed, { severity: "error" })
        /** Adds several at once. They are stacked on top in the order given (the order selected). Tables with no geometry column are not added */
    const addToMap = async (what: { tables?: readonly TableListItem[], layers?: readonly Layer[] }, target: MapAddTarget) => {
        const items: MapAddItem[] = [
            ...(what.tables ?? []).filter(t => previewGeomColumn(t)).map(t => ({ table: (used: Set<string>) => tableItemOf(t, used) })),
            ...(what.layers ?? []).map(l => ({ layer: l.uid })),
        ]
        if (!items.length) { return }
        const map = await targetMap(target)
        if (!map) { return }
        if (await openMap.addTo(map.uid, items)) {
            await notifyAdded(map.name, map.uid)
        } else {
            await failAdd()
        }
    }
        // "+ Add to map" of the map section. After adding, the view moves to what was added.
        // view: the current view of the map when opened (the map on the right of the dialog starts from it)
    const [adding, setAdding] = useState<{ tab: MapAddTab, view: MapViewState | null } | null>(null)
    const openAdding = useCallback((tab: MapAddTab) => {
        const m = previewMap.current
        const c = m?.getCenter().wrap()
        setAdding({ tab, view: m && c ? { center: [c.lng, c.lat], zoom: m.getZoom(), bearing: m.getBearing(), pitch: m.getPitch() } : null })
    }, [])
    const [fitAdded, setFitAdded] = useState<{ uids: string[], onlyIfOutside: boolean, nonce: number } | null>(null)
    const addFromDialog = (picked: { tables: TableListItem[], layers: Layer[] }) => {
        const first = openMap.items.length === 0
        const used = new Set(tableItemsOf(openMap.items).map(t => t.color))
        const uids = [...picked.tables.filter(t => addTableToMap(t, used)).map(t => t.uid), ...picked.layers.map(l => l.uid)]
        for (const l of picked.layers) { openMap.add(l.uid) }
        if (uids.length) { setFitAdded({ uids, onlyIfOutside: !first, nonce: Date.now() }) }
    }
    const selectionTables = useMemo(() => selection.items.map(i => i.table), [selection.items])
    const activeUid = tablePreview.state.loading?.uid ?? tablePreview.state.shown?.table.uid ?? null
    const dataPreview: DataPreview | null = active === "data" ? {
        selection,
        statuses: selectionStatus,
        tileSession,
        anchored,
        onAnchoredChange: setAnchored,
        onColorsChange: setDataColors,
    } : null
        // Kept only while on the data list. Cleared when moving to another panel (by the rail or by "Edit SQL")
    if (active !== "data" && (tablePreview.state.shown || tablePreview.state.loading)) { tablePreview.clear() }
        // SQL panel: shown under the same condition as the query tab (sql_access). Its result is also shown on the right open map, so it is held here
    const rail = RAIL.filter(r => r.key !== "sql" || sqlEnabled)
    const sqlState = useQueryResultState(SQL_PANEL_KEY)
        // "Edit SQL" of the layer list (/sql?layer=:uid): puts that layer's SQL into the SQL panel, runs it and makes the default of saving "update existing".
        // If the layer of ?layer= (a query layer) does not exist, "not found"
    const sqlLayer = routeId === "/sql" ? search.layer : undefined
    const sqlLayerTarget = sqlLayer ? layers.data?.find(l => l.uid === sqlLayer && l.source.kind === "query") : undefined
    const sqlLayerNotFound = !!sqlLayer && layers.isSuccess && !sqlLayerTarget
    const [sqlEdit, setSqlEdit] = useState<SqlPanelEdit | null>(null)
        // The AI draft put into the SQL panel (openSqlDraft below) and the notice shown at the bottom of the screen
    const LD = useAiDraftLocale()
    const [aiDraft, setAiDraft] = useState<AiDraft | AiDraftSummary | null>(null)
    const [notice, setNotice] = useState<string | null>(null)
    const { result: sqlResult, setResult: setSqlResult, setGeom: setSqlGeom, setRow: setSqlRow } = sqlState
        // Puts that layer's SQL into the SQL panel. Returns true if put
    const loadSqlEdit = useCallback(async (layer: Layer) => {
                // A layer shared without showing its SQL has no SQL, so nothing is put
        if (layer.source.kind !== "query" || layer.source.sql === null) { return false }
                // A half-written SQL is not replaced silently. The SQL of the editor is written to localStorage by QueryPanel after a short wait, so it is read from there
                // (it is pressed after moving to the panel, so writing is done). No question if it is empty, the same as the SQL to put, still the SQL of the previously put layer, or the SQL of a saved layer
        const current = loadQueryState(SQL_PANEL_KEY)?.sql ?? ""
        const saved = sqlResult?.saved
        const untouched = [layer.source.sql, sqlEdit?.sql, saved?.source.kind === "query" ? saved.source.sql : undefined]
        if (current.trim() && !untouched.includes(current)
            && !await getDialog().confirm(LL.edit_sql_discard_confirm.replace("{name}", layer.name))) { return false }
        setSqlResult(null)
        setSqlGeom(null)
        setSqlRow(null)
                // A shared layer (not the owner or admin) is only loaded. The uid is not passed, and saving makes a new layer
        setSqlEdit({ uid: layer.access === "owner" ? layer.uid : null, sql: layer.source.sql, searchPath: layer.source.search_path, run: true, nonce: Date.now() })
        setAiDraft(null)
        return true
    }, [setSqlResult, setSqlGeom, setSqlRow, setAiDraft, sqlEdit?.sql, sqlResult, LL.edit_sql_discard_confirm])
        // An SQL draft made by AI. It is only put into the SQL panel, not run. If there is a half-written SQL, confirm (same idea as loadSqlEdit).
        // After putting, the draft is held and a banner is shown above the SQL panel. When a write is run, the draft is marked
    const markAiDraftExecuted = useMarkAiDraftExecuted()
    const openSqlDraft = useCallback(async (draft: AiDraft) => {
        const body = SqlDraftBody(draft)
        if (!body) { return false }
        const current = loadQueryState(SQL_PANEL_KEY)?.sql ?? ""
        const saved = sqlResult?.saved
        const untouched = [body.sql, sqlEdit?.sql, saved?.source.kind === "query" ? saved.source.sql : undefined]
        if (current.trim() && !untouched.includes(current) && !await getDialog().confirm(LD.sql_replace_confirm)) { return false }
        setSqlResult(null)
        setSqlGeom(null)
        setSqlRow(null)
        setSqlEdit({ uid: null, sql: body.sql, searchPath: body.search_path ?? null, run: false, nonce: Date.now() })
        setAiDraft(draft)
                // The URL is replaced with the SQL screen (going back does not return to /draft and put it in again)
        void navigate({ to: "/sql", replace: true })
        return true
    }, [setSqlResult, setSqlGeom, setSqlRow, setAiDraft, sqlEdit?.sql, sqlResult, LD.sql_replace_confirm, navigate])
        // An import draft made by AI (a Plan of kind: table). Replaced with the import screen, and dropped once the screen has read it (draft of ImportView below)
    const [importDraft, setImportDraft] = useState<AiDraft | null>(null)
    const openImportDraft = (draft: AiDraft) => {
        setImportDraft(draft)
        void navigate({ to: "/import", replace: true })
    }
        // "Open with query" of the data list: puts SELECT * FROM <schema>.<table> into the SQL screen and runs it (the result is read in parts, so not all rows are fetched).
        // If there is a half-written SQL, it asks, as with an AI draft
    const openTableQuery = useCallback(async (table: TableListItem) => {
        const quote = (s: string) => `"${s.replaceAll('"', '""')}"`
        const sql = `SELECT * FROM ${quote(table.table_schema)}.${quote(table.table_name)}`
        const current = loadQueryState(SQL_PANEL_KEY)?.sql ?? ""
        const saved = sqlResult?.saved
        const untouched = [sql, sqlEdit?.sql, saved?.source.kind === "query" ? saved.source.sql : undefined]
        if (current.trim() && !untouched.includes(current) && !await getDialog().confirm(LData.row.query_replace_confirm)) { return }
        setSqlResult(null)
        setSqlGeom(null)
        setSqlRow(null)
        setSqlEdit({ uid: null, sql, searchPath: null, run: true, nonce: Date.now() })
        setAiDraft(null)
        void navigate({ to: "/sql" })
    }, [setSqlResult, setSqlGeom, setSqlRow, setAiDraft, sqlEdit?.sql, sqlResult, LData.row.query_replace_confirm, navigate])
        // A write while the banner is shown: if it is the same SQL as the draft it is "executed"; if changed and run, "edited and executed" (edited of result)
    const onSqlWrite = useCallback((write: { command: string | null, row_count: number | null }, ran: { sql: string }) => {
        if (!aiDraft) { return }
        const draftSql = "body" in aiDraft ? SqlDraftBody(aiDraft)?.sql : undefined
        const edited = draftSql !== undefined && ran.sql.trim() !== draftSql.trim()
        const result: AiDraftSqlResult = { command: write.command, row_count: write.row_count, ...(edited ? { edited: true as const } : {}) }
        void markAiDraftExecuted(aiDraft.uid, result).then(next => {
            if (next) {
                setAiDraft(d => d?.uid === next.uid ? { ...d, ...next, ...("body" in d ? { result } : {}) } : d)
            } else {
                setNotice(LD.mark_failed)
            }
        })
    }, [aiDraft, markAiDraftExecuted, setAiDraft, setNotice, LD.mark_failed])
        // A style draft made by AI (draft_style). In the layer section that layer is opened and the proposal is put into the drawer (the user saves).
        // If there are unsaved style changes, it asks whether they may be discarded. After the drawer took the proposal, when the user moves elsewhere it stops being held (not put in again even if reopened).
        // A map-only style (has mapUid) is put into the drawer of that layer of that map in the map section. appliedMapVersion is the version of the map when the proposal was put
        // (when the map is saved and the version changes, the draft is marked as saved)
    const [styleAiDraft, setStyleAiDraft] = useState<{
        draft: AiDraft | AiDraftSummary, uid: string, mapUid: string | null, base: string, layers: KazaLayer[], applied: boolean, appliedMapVersion?: string,
    } | null>(null)
    const openMapDoc = openMap.current.kind === "saved" ? openMap.current.doc : undefined
    if (mapStyleOpen?.missing) {
        setMapStyleOpen(null)
        setStyleAiDraft(null)
        setNotice(LD.map_style_missing)
    }
    if (styleAiDraft?.applied && (styleAiDraft.mapUid
                // A map-only style is marked when the map is saved, so it is held after closing the drawer until the map is changed
        ? !mapStyleOpen && openMapUid !== styleAiDraft.mapUid
        : selectedLayer !== styleAiDraft.uid)) {
        setStyleAiDraft(null)
    }
    const openStyleDraft = useCallback(async (draft: AiDraft) => {
        const body = StyleDraftBody(draft)
        if (!body) { return false }
        if (!body.mapUid && styleDirty && !await getDialog().confirm(LD.style_replace_confirm, { okLabel: LM.leave.ok, cancelLabel: LM.leave.cancel })) { return false }
        setStyleAiDraft({ draft, uid: body.layerUid, mapUid: body.mapUid, base: body.baseUpdatedAt, layers: body.layers, applied: false })
        if (body.mapUid) {
                        // Switch the map and go to its contents (unsaved changes stay per map, so no question). When read, open the drawer (mapStyleOpen above)
            setMapStyleOpen({ mapUid: body.mapUid, layerUid: body.layerUid })
            switchMap(body.mapUid)
            void navigate({ to: "/map/$uid", params: { uid: body.mapUid }, replace: true, ignoreBlocker: true })
            return true
        }
                // The URL is replaced with the layer screen (going back does not return to /draft and put it in again). Unsaved changes were asked about above
        void navigate({ to: "/layer/$uid", params: { uid: body.layerUid }, replace: true, ignoreBlocker: true })
        return true
    }, [styleDirty, LD.style_replace_confirm, LM.leave, navigate, switchMap])
        // Draft of a map-only style: when the map is saved after the proposal was put in (the version changed), mark the draft (edited: the saved style differs from the proposal)
    const mapDraftSaved = !!styleAiDraft?.mapUid && styleAiDraft.applied && !styleAiDraft.draft.executed_at && !!styleAiDraft.appliedMapVersion
        && openMapUid === styleAiDraft.mapUid && !!openMapDoc && openMapDoc.updated_at !== styleAiDraft.appliedMapVersion
    // The version is recorded during render (so this runs once per save), and the draft is marked in the effect below
    const [mapDraftToMark, setMapDraftToMark] = useState<{ draftUid: string, result: AiDraftStyleResult } | null>(null)
    if (mapDraftSaved && styleAiDraft?.mapUid && openMapDoc) {
        const { draft, uid, mapUid, layers } = styleAiDraft
        const saved = openMapDoc.layers.find(l => l.layer_uid === uid)?.style?.style.layers
        const result: AiDraftStyleResult = { layer_uid: uid, map_uid: mapUid, updated_at: openMapDoc.updated_at, ...(!_.isEqual(saved, layers) ? { edited: true as const } : {}) }
        setStyleAiDraft({ ...styleAiDraft, appliedMapVersion: openMapDoc.updated_at })
        setMapDraftToMark({ draftUid: draft.uid, result })
    }
    const markedMapDraft = useRef<typeof mapDraftToMark>(null)
    useEffect(() => {
        // Once per save, even if the effect runs again before the request returns
        if (!mapDraftToMark || markedMapDraft.current === mapDraftToMark) { return }
        markedMapDraft.current = mapDraftToMark
        const { draftUid, result } = mapDraftToMark
        void markAiDraftExecuted(draftUid, result).then(next => {
            setMapDraftToMark(m => m === mapDraftToMark ? null : m)
            if (next) {
                setStyleAiDraft(d => d?.draft.uid === next.uid ? { ...d, draft: { ...d.draft, ...next, ...("body" in d.draft ? { result: { ...result } } : {}) } } : d)
            } else {
                setNotice(LD.mark_failed)
            }
        })
    }, [mapDraftToMark, markAiDraftExecuted, LD.mark_failed])
    const openMapVersion = openMapDoc?.updated_at
    const styleProposal = useMemo<StyleProposal | null>(() => {
        if (!styleAiDraft) { return null }
        const { draft, uid, mapUid, base, layers, applied } = styleAiDraft
        const mapVersion = openMapVersion
        return {
            draftUid: draft.uid,
            uid,
            mapUid,
            layers,
            applied,
            onApplied: () => setStyleAiDraft(d => d && d.draft.uid === draft.uid ? { ...d, applied: true, appliedMapVersion: mapVersion } : d),
            band: layer => (
                <AiDraftBand
                    draft={draft}
                    mapStyle={!!mapUid}
                    stale={!draft.executed_at && (mapUid ? !!mapVersion && mapVersion !== base : layer.updated_at !== base)}
                    onClose={() => setStyleAiDraft(null)}
                />
            ),
            onSaved: (layer, edited) => {
                                // The draft of a map-only style is marked when the map is saved ("Apply to the original layer" of the drawer is a layer save, not a draft save)
                if (mapUid) { return }
                const result: AiDraftStyleResult = { layer_uid: layer.uid, updated_at: layer.updated_at, ...(edited ? { edited: true as const } : {}) }
                void markAiDraftExecuted(draft.uid, result).then(next => {
                    if (next) {
                        setStyleAiDraft(d => d?.draft.uid === next.uid ? { ...d, draft: { ...d.draft, ...next, ...("body" in d.draft ? { result: { ...result } } : {}) } } : d)
                    } else {
                        setNotice(LD.mark_failed)
                    }
                })
            },
        }
    }, [styleAiDraft, openMapVersion, markAiDraftExecuted, LD.mark_failed, setNotice])
        // "Edit SQL" of the layer list, the ... menu of a map row and the data tab: does not move to the SQL screen but opens a dialog to edit that layer's SQL.
        // The half-written SQL of the SQL panel is not touched. /sql?layer=:uid (opened directly by URL) is still put into the SQL panel
    const [sqlDialog, setSqlDialog] = useState<Layer | null>(null)
    const editSql = useCallback((layer: Layer) => {
                // A layer shared without showing its SQL has no SQL, so nothing is opened
        if (layer.source.kind !== "query" || layer.source.sql === null) { return }
        setSqlDialog(layer)
    }, [setSqlDialog])
        // If it is not in the open map, add it and move the view to the layer's extent (MapPreview fetches GET /layers/:uid/extent; nonce is to move again even for the same layer)
    const { add: addToOpenMap } = openMap
        // Where a layer newly made by "Save as layer" (SQL panel, table view) is added = the open map (a checkbox chooses to add or not).
        // If there is no open map, nothing is passed (the checkbox is not shown)
    const openMapTarget = useMemo(() => openMapName === null ? undefined : { name: openMapName, add: (l: Layer) => addToOpenMap(l.uid) }, [openMapName, addToOpenMap])
    const [fitLayer, setFitLayer] = useState<{ uid: string, nonce: number } | null>(null)
    const fitToLayer = useCallback((uid: string) => setFitLayer(f => ({ uid, nonce: (f?.nonce ?? 0) + 1 })), [])
        // The right side of the layer section is the preview of the one opened layer, so opening does not add it to the item list
    const focusLayer = useCallback((uid: string) => {
        showPreview()
        fitToLayer(uid)
    }, [showPreview, fitToLayer])
        // Layers listed in the item list (MapBundle) of the map section: the user's own layers + layers in the saved map that are not in the list (another user's layers placed by an admin)
    const bundleLayers = useMemo(
        () => openMap.extraLayers.length ? [...(layers.data ?? []), ...openMap.extraLayers] : layers.data,
        [layers.data, openMap.extraLayers],
    )
        // "Open" of the list: edits the style next to the right map
    const openLayer = useCallback(async (layer: Layer) => {
        if (!await selectLayer(layer.uid)) { return }
        setLayerPicked([layer.uid])
        setLayerPickStarted(false)
        focusLayer(layer.uid)
    }, [focusLayer, selectLayer])
        // Select / deselect in the layer list (long press, the mark at the left, Cmd/Ctrl + click; pressing while two or more are selected)
    const toggleLayerPick = useCallback(async (layer: Layer) => {
        if (layerSelection.includes(layer.uid)) {
            const next = layerSelection.filter(u => u !== layer.uid)
                        // If the one being edited in the drawer is deselected, the drawer goes to the last selected of the rest (closes if all are deselected)
            if (layer.uid === selectedLayer && !await selectLayer(next.at(-1) ?? null)) { return }
            setLayerPicked(next)
            setLayerPickStarted(next.length > 0)
            return
        }
        if (!selectedLayer) {
                        // Nothing is open: one selected = open. The selection is set before the URL changes, so that the drawer does not open for a moment where it does not fit (pickingWithoutDrawer)
            setLayerPicked([layer.uid])
            setLayerPickStarted(true)
            if (!await selectLayer(layer.uid)) {
                setLayerPicked([])
                setLayerPickStarted(false)
                return
            }
                        // Where only one of the list and the map is shown, stay on the list
            if (narrow) { fitToLayer(layer.uid) } else { focusLayer(layer.uid) }
            return
        } else {
                        // Move the view only when what was overlaid is outside the current extent
            setFitAdded({ uids: [layer.uid], onlyIfOutside: true, nonce: Date.now() })
        }
        setLayerPicked([...layerSelection, layer.uid])
        setLayerPickStarted(true)
    }, [layerSelection, selectedLayer, selectLayer, focusLayer, fitToLayer, narrow])

        // ---- URLs opened directly ----
        // The URL when MainView was mounted (opened directly, reloaded, or signed in again). Side effects of opening (switching the map, adding to the open map and moving the view,
        // putting SQL in and running it) happen only for this and for list operations. They are not run when back / forward returns to the same URL (map position and SQL input are the viewer's state)
    const savedMapMatch = useMatch({ from: "/map/$uid", shouldThrow: false })
        // The map of the map contents URL (undefined if not a contents route)
    const urlMap = savedMapMatch ? savedMapMatch.params.uid : undefined
    const [entry] = useState(() => ({ layer: selectedLayer, sqlLayer }))
        // Keeps the map contents URL and the open map matched:
        // - When the URL changed (opened directly, back / forward, or coming from another section), switch to that map. Unsaved changes stay per map, so no question
        //   (it used to ask whether to discard them with a blocker). mapSwitch is the state of waiting for the switch and load.
        // - When the open map changed (saved under another name, or deleted elsewhere), make the URL match it (replace).
        // Nothing is done in the map list (/map) (opening from the list switches first and then moves to the contents)
    const [mapSwitch, setMapSwitch] = useState<{ uid: string } | null>(null)
    const seenUrlMap = useRef<string | null | undefined>(undefined)
        // The URL of the map a switch was requested for (until it is read). In dev with StrictMode the effect runs twice, and the second time the state (mapSwitch, openMapUid) is still the old one
        // while only seenUrlMap has advanced, so it was taken as "the open map changed" and the URL went back to the previous map (or the list; a direct open showed the list).
        // Held in a ref, the second run also knows a switch is in progress
    const pendingUrlMap = useRef<string | null>(null)
        // The map of the URL was not found (404). Replace with the map list
    const [mapMissing, setMapMissing] = useState(false)
    if (mapMissing && urlMap === undefined) { setMapMissing(false) }
    useEffect(() => {
        if (urlMap === undefined) {
            seenUrlMap.current = undefined
            pendingUrlMap.current = null
            return
        }
        if (mapSwitch) { return }
        if (mapMissing) {
            pendingUrlMap.current = null
            void navigate({ to: "/map", replace: true, ignoreBlocker: true })
            return
        }
        if (urlMap === openMapUid) {
            seenUrlMap.current = urlMap
            pendingUrlMap.current = null
            return
        }
                // A switch is in progress (the second effect run of StrictMode; the state is still the old one)
        if (pendingUrlMap.current === urlMap) { return }
        if (seenUrlMap.current === urlMap) {
            void navigate({ ...mapPath, replace: true, ignoreBlocker: true })
            return
        }
        seenUrlMap.current = urlMap
        pendingUrlMap.current = urlMap
        switchMap(urlMap)
        setMapSwitch({ uid: urlMap })
    }, [urlMap, openMapUid, mapSwitch, mapMissing, switchMap, mapPath, navigate])
        /** Open from the map list: switch and go to the contents (unsaved changes stay per map, so no question) */
    const openFromList = useCallback(async (uid: string) => {
        switchMap(uid)
        await navigate({ to: "/map/$uid", params: { uid } })
        return true
    }, [switchMap, navigate])
        /** "+ New map" of the map list: make it, and when it is open go to the contents */
    const newFromList = async () => {
        const made = await newMap()
        if (made) { await navigate({ to: "/map/$uid", params: { uid: made.uid }, ignoreBlocker: true }) }
    }
        // Right after signing in with a recovery code, tell the remaining number once (the sign-in screen sets the marker). The marker is cleared when closed
    const recoveryCodeUsed = appState.user?.recoveryCodeUsed === true
    const recoveryCodesLeft = appState.user?.recoveryCodesLeft
    const shownNotice = notice ?? (recoveryCodeUsed ? LTotp.recovery_used.replace("{left}", String(recoveryCodesLeft ?? 0)) : null)
    const closeNotice = () => {
        if (notice !== null) { setNotice(null) } else if (recoveryCodeUsed) { updateUser({ recoveryCodeUsed: false }) }
    }
        // Read. On 404 useOpenMap makes the open map none, so replace with the map list and tell the user
    if (mapSwitch && (openMap.current.kind === "none" || (openMap.current.uid === mapSwitch.uid && openMap.current.doc))) {
        setMapSwitch(null)
        if (openMap.current.kind === "none") {
            setNotice(LM.url_not_found)
            setMapMissing(true)
        }
    }
        // /layer/:uid: add and move the view after the map is decided (the item list of a saved map cannot be changed until it is read)
    const [layerEntry, setLayerEntry] = useState(entry.layer)
    if (layerEntry && !mapSwitch && !selectedPending && layers.isSuccess) {
        setLayerEntry(null)
        if (layerEntry === selectedLayer && editing) { focusLayer(layerEntry) }
    }
        // /sql?layer=: put the SQL in and run it (confirm if there is a half-written SQL; if cancelled, remove ?layer). The SQL panel is not shown until done (the previous SQL is not run again)
    const [sqlEntry, setSqlEntry] = useState(entry.sqlLayer)
    const sqlEntryStarted = useRef(false)
    useEffect(() => {
        if (!sqlEntry || sqlEntryStarted.current || !layers.isSuccess || !querySettings.isSuccess) { return }
        sqlEntryStarted.current = true
        const target = sqlEnabled && sqlEntry === sqlLayer ? sqlLayerTarget : undefined
                // loadSqlEdit changes the state synchronously when it does not ask, so call it outside the effect (the next microtask)
        void Promise.resolve().then(() => target ? loadSqlEdit(target) : true).then(ok => {
            setSqlEntry(undefined)
            if (!ok && (router.state.location.search as { layer?: string }).layer === sqlEntry) {
                void navigate({ to: "/sql", search: prev => ({ ...prev, layer: undefined }), replace: true })
            }
        })
    }, [sqlEntry, layers.isSuccess, querySettings.isSuccess, sqlEnabled, sqlLayer, sqlLayerTarget, loadSqlEdit, router, navigate])
        // Once opened, it is not unmounted even when moving to other panels (keeps the editor input and the lazy load in progress)
    const [sqlMounted, setSqlMounted] = useState(false)
    const showSql = active === "sql" && sqlEnabled && !sqlEntry
    if (showSql && !sqlMounted) { setSqlMounted(true) }

        // /sql for users who cannot use SQL, /admin/ for non-admins, and a missing layer are also made "not found".
        // SQL and admin screens depend on the api role (sql_access, admin), which does not change by switching the DB role, so the "with another role..." hint is not added
    const notFoundByAppRole = (routePanel === "sql" && querySettings.isSuccess && !sqlEnabled)
        || (["/admin/users", "/admin/settings"].includes(routeId ?? "") && !isAdmin)
    const notFound = routeId === "/$" || notFoundByAppRole || layerNotFound || sqlLayerNotFound
        // When an in-app operation (push) moves to a URL the user cannot view, "not found" is not shown; the previous screen is restored and a notice is shown.
        // When arriving by opening directly, back / forward or replace, "not found" is shown (going back would otherwise return to the screen before the previous one)
    const [pushedKey, setPushedKey] = useState<string | null>(null)
    useEffect(() => router.history.subscribe(({ location, action }) =>
        setPushedKey(action.type === "PUSH" ? location.state.__TSR_key ?? null : null)), [router])
    const locationKey = useRouterState({ select: s => s.location.state.__TSR_key ?? null })
    const leavingNotFound = notFound && canGoBack && pushedKey !== null && pushedKey === locationKey
        // The notice is raised while rendering and the return is done in an effect (going back removes pushedKey with BACK)
    if (leavingNotFound && notice !== LNF.moved_back) { setNotice(LNF.moved_back) }
    useEffect(() => { if (leavingNotFound) { router.history.back() } }, [leavingNotFound, router])
    const shownNotFound = notFound && !leavingNotFound
    const fullView = !!openTable || importing || managingUsers || editingSystem || shownNotFound || !!openingDraft

        // "Open layer" after "Save as layer" (layer_save.tsx). It is also reached from the table view, so it moves to /layer/:uid through the blocker
        // (the screen being left confirms unsaved edits), and once moved, adds it to the open map and moves the view (same as "Open" of the list; nothing if cancelled)
    const [savedOpening, setSavedOpening] = useState<string | null>(null)
    if (savedOpening && savedOpening === selectedLayer && editing && !fullView) {
        setSavedOpening(null)
        focusLayer(savedOpening)
    }
    const layerOpen = useMemo(() => ({
        shown: !fullView && active === "layer" ? selectedLayer : null,
        open: (layer: Layer) => {
            setSavedOpening(layer.uid)
            void navigate({ to: "/layer/$uid", params: { uid: layer.uid } })
        },
    }), [fullView, active, selectedLayer, navigate])
        // To the place to edit the layer's data (the data tab of style editing, and the ... menu of a row in the map section)
    const layerDataActions = useMemo(() => ({
        openTable: (uid: string) => void navigate({ to: "/table/$uid", params: { uid } }),
        editSql: sqlEnabled ? editSql : undefined,
    }), [navigate, sqlEnabled, editSql])

        // Conversation inside the screen. A header button opens the side sheet on the right. A wide window shows it side by side; a narrow one overlays it.
        // No button for users who can use neither the organization key nor their own key (GET /ai/info is 401 for guests, so it is not read)
    const LAi = useAiChatLocale()
    const aiInfo = useAiInfo(!!appState.user?.role && !["guest"].includes(appState.user.role))
    const aiAvailable = !!aiInfo.data && (aiInfo.data.org.enabled || aiInfo.data.user_key.enabled)
        // After switching the role and reloading, the conversation that was set aside is restored in the state it was in (open or not)
    const [aiOpen, setAiOpen] = useState(() => RestoredAiChat(appState.user?.uid)?.open ?? false)
        // Once opened, it is not unmounted even when closed (keeps the conversation)
    const [aiMounted, setAiMounted] = useState(() => !!RestoredAiChat(appState.user?.uid))
    if (aiOpen && !aiMounted) { setAiMounted(true) }
        // Open the sheet with a fixed sentence ("Ask AI" of a failed import, and a table with problems in step 3). The sheet sends the sentence each time seq increases
    const [aiPrompt, setAiPrompt] = useState<AiChatPrompt | null>(null)
    const askAi = (text: string) => {
        setAiPrompt(p => ({ seq: (p?.seq ?? 0) + 1, text }))
        setAiOpen(true)
    }
    const aiOverlay = useMediaQuery((theme: Theme) => theme.breakpoints.down("md"))
    const compactHeader = useMediaQuery((theme: Theme) => theme.breakpoints.down("sm"))
        // Save the language chosen in the header selector to the api as the user's own language (used for e-mails and the language of "Copy of")
    const saveUserLocale = useSaveUserLocale()
        // If no language has ever been chosen in this browser, open with the user's own language (chosen on another device)
    useUserLocaleOnFirstVisit()
    const [aiRatio, setAiRatio] = useState(StoredAiChatWidth)
    const [windowWidth, setWindowWidth] = useState(() => window.innerWidth)
    useEffect(() => {
        const onResize = () => setWindowWidth(window.innerWidth)
        window.addEventListener("resize", onResize)
        return () => window.removeEventListener("resize", onResize)
    }, [])
    const aiWidth = Math.round(Math.min(Math.max(aiRatio * windowWidth, AI_CHAT_MIN_WIDTH), windowWidth * AI_CHAT_MAX_RATIO))
        // The separator is to the left by the right margin (8px) of the body
    const onAiDrag = (clientX: number) => {
        const ratio = Math.min(Math.max((windowWidth - clientX - 8) / windowWidth, AI_CHAT_MIN_WIDTH / windowWidth), AI_CHAT_MAX_RATIO)
        setAiRatio(ratio)
        StoreAiChatWidth(ratio)
    }
    const role = useAuthRoles().data?.active
        // Screen state (which screen and which id is open, and only the name of the current role)
    const aiScreen = AiScreenText(pathname, search as Record<string, unknown>, role)
        // "Open" of a tool result (does not move automatically). Only URLs inside the app of the same origin
    const openAiUrl = (url: string) => {
        const u = new URL(url, window.location.origin)
        if (u.origin !== window.location.origin) { return }
        router.history.push(`${u.pathname}${u.search}`)
        if (aiOverlay) { setAiOpen(false) }
    }
        // The import upload dock moves to the left of the side sheet when it is side by side (when overlaid, above the sheet's input field)
    const dockShift = aiOpen ? (aiOverlay ? { bottom: 160 } : { right: aiWidth + 8 }) : undefined

    return (
        <LayerOpenContext value={layerOpen}>
        <StyleProposalContext value={styleProposal}>
        <LayerDataActionsContext value={layerDataActions}>
            <DataExportMapContext value={dataExportBounds}>
            <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
                                {/* Header */}
                <Box style={styles.header}>
                    <Box sx={{ flex: 1 }}>
                        <HomeLink to={StartPath()}><KazamapLogo height={24} /></HomeLink>
                    </Box>

                                        {/* Hide / show the right map (if placed on the map side, it would disappear when hidden). The map section never hides, so only "Show" when collapsed by narrowness.
                                            On a narrow width it swaps the left and the map (hiding is not remembered). While editing on a narrow width the map and the drawer use the full width, so only "Show" */}
                    {!fullView && !editorSwitch && (!previewOpen || (narrow ? !editing : !mapSection)) && (
                        compactHeader ? (
                            <Tooltip title={previewOpen ? LShell.preview_hide : LShell.preview_show}>
                                <IconButton color="primary" aria-label={previewOpen ? LShell.preview_hide : LShell.preview_show}
                                    onClick={!previewOpen ? showPreview : narrow ? () => setNarrowMap(false) : () => setPreviewWanted(false)}>
                                    <Icon.Map />
                                </IconButton>
                            </Tooltip>
                        ) : (
                            <Button size="small" startIcon={<Icon.Map />} sx={{ whiteSpace: "nowrap", flexShrink: 0 }}
                                onClick={!previewOpen ? showPreview : narrow ? () => setNarrowMap(false) : () => setPreviewWanted(false)}>
                                {previewOpen ? LShell.preview_hide : LShell.preview_show}
                            </Button>
                        )
                    )}

                                        {/* Switch between the map and style editing while editing the style on a narrow width */}
                    {!fullView && editorSwitch && (
                        compactHeader ? (
                            <Tooltip title={editorShown ? LShell.preview_show : LWM.style}>
                                <IconButton color="primary" aria-label={editorShown ? LShell.preview_show : LWM.style} onClick={() => setEditorShown(v => !v)}>
                                    {editorShown ? <Icon.Map /> : <Icon.Style />}
                                </IconButton>
                            </Tooltip>
                        ) : (
                            <Button size="small" startIcon={editorShown ? <Icon.Map /> : <Icon.Style />} sx={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={() => setEditorShown(v => !v)}>
                                {editorShown ? LShell.preview_show : LWM.style}
                            </Button>
                        )
                    )}

                    {aiAvailable && (
                        <Tooltip title={LAi.open}>
                            <IconButton data-tour="header.ai" aria-label={LAi.open} aria-pressed={aiOpen} color={aiOpen ? "primary" : "default"} onClick={() => setAiOpen(v => !v)}>
                                <Icon.Chat />
                            </IconButton>
                        </Tooltip>
                    )}

                                        {/* Operating as the server administration account (does not stop anything, only shows it, so the user notices that the history writer is a shared account) */}
                                        {/* Below sm the text is folded and only the icon shows (the header would overflow to the right; same for the map buttons and the language) */}
                    {localAdminMark && (
                        <Tooltip title={LShell.local_admin_hint}>
                            <Chip size="small" variant="outlined" color="warning" icon={<Icon.AdminAccount />} label={LShell.local_admin}
                                aria-label={LShell.local_admin}
                                sx={{ flexShrink: 0, ...(compactHeader ? { "& .MuiChip-label": { display: "none" }, "& .MuiChip-icon": { mx: "3px" } } : {}) }} />
                        </Tooltip>
                    )}

                                        {/* Server jobs (admin only; shown only while something is running) */}
                    <SystemJobsTray admin={isAdmin} onShowSettings={t => void navigate({ to: "/admin/settings", search: { section: t.section }, hash: t.hash })} />

                                        {/* Data export (shown only when something is waiting, running or ready to download) */}
                    <DataExportTray onShowAll={() => { setMyPageSection("exports"); setMyPageOpen(true) }} />

                                        {/* Current role (shown only in strict mode or when two or more roles can be used) */}
                    <RoleSwitcher />

                                        {/* Language (left of the user icon) */}
                    <LanguageSelector compact={compactHeader} onChosen={saveUserLocale} />

                    <IconButton data-tour="header.account" onClick={(e) => setMenuAnchorEl(e.currentTarget)}>
                        <Icon.Account />
                    </IconButton>
                </Box>
                <RoleRequiredBanner admin={isAdmin} />

                                {/* Body: rail + left pane + preview */}
                <Box style={{ ...styles.body, ...(fullView ? styles.bodyFull : {}) }}>
                                        {/* When /sql is opened directly, the rail has no SQL until it is read whether SQL can be used (queries / settings) */}
                    <Box component="nav" data-tour="rail" style={{ ...styles.rail, ...(fullView ? styles.collapsed : {}) }}>
                        {rail.map((r) => r.key === "map"
                            ? <RailLink key={r.key} {...railMapPath} icon={r.icon} label={LShell.rail[r.key]} active={r.key === active} />
                            : <RailLink key={r.key} to={r.path} icon={r.icon} label={LShell.rail[r.key]} active={r.key === active} />)}
                    </Box>

                                        {/* Collapsing does not unmount (the Group stays during full-screen views too) */}
                    <Box
                        ref={setSplitEl}
                        style={{ ...styles.split, ...(fullView ? styles.collapsed : {}) }}
                        onPointerDownCapture={e => { if ((e.target as Element).closest("[data-separator]")) { separatorDragging.current = true; setDragging(true) } }}
                        onKeyDownCapture={e => { if ((e.target as Element).closest("[data-separator]")) { separatorDragging.current = true; setDragging(true) } }}
                    >
                        <Group orientation="horizontal" id={MAIN_LAYOUT_ID} groupRef={groupRef} defaultLayout={initialLayout} onLayoutChanged={onMainLayoutChanged} style={{ flex: 1 }}>
                            <Panel
                                id="authoring"
                                panelRef={authoringRef}
                                {...authoringConstraints}
                                                                // During a full-screen view (0 by display: none) it is not treated as collapsed (otherwise the left would stay collapsed on return)
                                onResize={size => { if (!fullView) { setAuthoringHidden(size.inPixels === 0) } }}
                                style={styles.splitPanel}
                            >
                                <Box style={{ ...styles.pane, ...styles.paneFill }} sx={{ bgcolor: "background.paper" }} data-tour="pane">
                                                                        {/* Even if the left pane crashes, the rail and the map still work (switching the panel restores it) */}
                                    <PaneMinWidthContext.Provider value={setToolbarMinWidth}>
                                    <AreaErrorBoundary resetKeys={[active]}>
                                    {active === "data" && (
                                        <DataPanel
                                            selection={{
                                                get: selection.get,
                                                count: selection.items.length,
                                                tables: selectionTables,
                                                toggle: selection.toggle,
                                                limit: selection.limit,
                                                clear: selection.clear,
                                                sync: selection.sync,
                                                colors: dataColors,
                                                activeUid,
                                                noFeatures: uid => noFeatureUids.has(uid),
                                            }}
                                            onOpenTable={t => void navigate({ to: "/table/$uid", params: { uid: t.uid } })}
                                            onImport={() => void navigate({ to: "/import" })}
                                            onPublic={HasPackScenarios() ? () => void navigate({ to: "/import", search: { entry: "public" } }) : undefined}
                                            onHoverTable={tablePreview.enter}
                                            onLeaveTable={tablePreview.leave}
                                            onAddToMap={(tables, target) => void addToMap({ tables }, target)}
                                            addTargets={addTargets}
                                            onOpenQuery={sqlEnabled ? openTableQuery : undefined}
                                            onScanned={onScanned}
                                        />
                                    )}
                                    {/* Style drafts made by AI that wait to be opened. While the style drawer is open, it shows the one of its layer */}
                                    {active === "layer" && !editing && <StyleDraftNotice layers={layers.data} named except={styleAiDraft?.draft.uid} />}
                                    {mapContent && !editing && !mapStrip && openMapUid && (
                                        <StyleDraftNotice layers={bundleLayers} named mapUid={openMapUid} except={styleAiDraft?.draft.uid} />
                                    )}
                                    {active === "layer" && (
                                        <LayerPanel
                                            layers={layers}
                                            onAddToMap={(layers, target) => void addToMap({ layers }, target)}
                                            addTargets={addTargets}
                                            selected={selectedLayer}
                                            picked={layerSelection}
                                            picking={layerPicking}
                                            onTogglePick={l => void toggleLayerPick(l)}
                                                                                        // Esc: back to the one being edited in the drawer (the open one is not closed). If the drawer is not shown, nothing is left open
                                            onClearPicked={() => {
                                                if (pickingWithoutDrawer) { void selectLayer(null); return }
                                                setLayerPicked(selectedLayer ? [selectedLayer] : [])
                                                setLayerPickStarted(false)
                                            }}
                                            unsavedStyle={styleDraft?.dirty ? styleDraft.uid : null}
                                            onOpen={l => void openLayer(l)}
                                            getMap={getPreviewMap}
                                            onOpenTable={uid => void navigate({ to: "/table/$uid", params: { uid } })}
                                            onEditSql={sqlEnabled ? editSql : undefined}
                                                                                        // When the open layer is deleted, go back to the list (replace; going back would reach "not found" for the deleted layer). It was deleted, so the draft is not confirmed
                                            onRemoved={l => {
                                                const rest = layerSelection.filter(u => u !== l.uid)
                                                setLayerPicked(rest)
                                                if (l.uid !== selectedLayer) { return }
                                                const next = rest.at(-1)
                                                void navigate({ ...(next ? { to: "/layer/$uid", params: { uid: next } } : { to: "/layers" }), replace: true, ignoreBlocker: true })
                                            }}
                                            seed={seedRange}
                                            onPeek={selectedLayer ? undefined : peekLayer}
                                            onPeekEnter={layerPeek.hold}
                                            onPeekLeave={layerPeek.release}
                                        />
                                    )}
                                    {mapList && (
                                        <MapList
                                            openMap={openMap}
                                            onOpen={openFromList}
                                            onNew={newFromList}
                                            onPeek={setPeekUid}
                                            onPeekEnter={holdPeek}
                                            onPeekLeave={releasePeek}
                                            layers={bundleLayers}
                                            tableStatus={tableStatus}
                                            seed={seedRange}
                                        />
                                    )}
                                    {mapContent && (
                                        <MapBundle
                                            openMap={openMap}
                                            layers={bundleLayers}
                                            tableStatus={tableStatus}
                                            styleOpen={mapStyleUid}
                                            onFit={uid => {
                                                const table = tableStatus.get(uid)
                                                if (table) {
                                                    FitMapTo(previewMap.current, table.data?.extent, PREVIEW_FIT)
                                                } else {
                                                    fitToLayer(uid)
                                                }
                                            }}
                                            onOpenStyle={selectMapStyle}
                                            making={tableLayer.making}
                                            onMakeLayer={makeTableLayer}
                                            onAdd={openAdding}
                                            strip={mapStrip}
                                        />
                                    )}
                                    {sqlMounted && querySettings.data && (
                                        <Box style={{ height: "100%", ...(showSql ? {} : styles.collapsed) }}>
                                            <Box sx={{ height: "100%", display: "flex", flexDirection: "column" }}>
                                                {aiDraft && <AiDraftBand draft={aiDraft} onClose={() => setAiDraft(null)} />}
                                                <Box sx={{ flex: 1, minHeight: 0 }}>
                                                    <SqlPanel settings={querySettings.data} active={showSql} state={sqlState} edit={sqlEdit} openMap={openMapTarget} onWrite={onSqlWrite} />
                                                </Box>
                                            </Box>
                                        </Box>
                                    )}
                                    </AreaErrorBoundary>
                                    </PaneMinWidthContext.Provider>
                                </Box>
                            </Panel>
                                                        {/* No separator while the strip is shown (widening would leave no room for the map beside the drawer; it comes back when the drawer closes) */}
                            {previewOpen && !authoringHidden && !mapStrip && <PaneSeparator orientation="horizontal" />}
                            <Panel
                                id="preview"
                                panelRef={previewRef}
                                defaultSize={`${PREVIEW_DEFAULT_PERCENT}%`}
                                minSize={`${PANE_MIN_WIDTH}px`}
                                collapsible
                                collapsedSize="0px"
                                onResize={onPreviewResize}
                                style={styles.splitPanel}
                            >
                                <Box
                                    style={{ ...styles.pane, ...styles.paneFill }}
                                    sx={{ bgcolor: "background.paper" }}
                                    onMouseEnter={peekUid ? holdPeek : layerPeek.uid ? layerPeek.hold : undefined}
                                    onMouseLeave={peekUid ? releasePeek : layerPeek.uid ? layerPeek.release : undefined}
                                >
                                    <AreaErrorBoundary>
                                    <MapPreview
                                        section={mapSection ? "map" : "preview"}
                                        openMap={openMap}
                                        layers={previewLayers}
                                        selected={styleUid}
                                        onSelect={uid => void (mapSection ? selectMapStyle(uid) : selectLayer(uid))}
                                        draft={styleDraft}
                                        onDraftChange={setStyleDraft}
                                        editorView={editorSwitch ? editorShown ? "editor" : "map" : null}
                                        making={tableLayer.making}
                                        onMakeLayer={makeTableLayer}
                                        tablePreview={tablePreview.state}
                                        tableStatus={tableStatus}
                                        layerOnly={active === "layer" ? layerShown : undefined}
                                        layerPeek={active === "layer" ? layerPeek.uid : null}
                                        anchor={active === "layer" && !selectedLayer ? { anchored, onChange: setAnchored } : null}
                                        sqlQuery={showSql && !fullView ? sqlState : null}
                                        data={dataPreview}
                                        onAdd={openAdding}
                                        mapList={mapList}
                                        peek={peek}
                                        onOpenList={() => void navigate({ to: "/map" })}
                                        fitLayer={fitLayer}
                                        fitAdded={fitAdded}
                                        onMapChange={onPreviewMap}
                                        rectPick={rectPick}
                                    />
                                    </AreaErrorBoundary>
                                </Box>
                            </Panel>
                        </Group>
                    </Box>

                    {sqlDialog && querySettings.data && (
                        <AreaErrorBoundary onClose={() => setSqlDialog(null)}>
                            <LayerSqlDialog
                                key={sqlDialog.uid}
                                layer={sqlDialog}
                                settings={querySettings.data}
                                map={{ name: openMapName, has: openMap.has, add: addToOpenMap, replace: openMap.replaceLayer }}
                                onClose={() => setSqlDialog(null)}
                            />
                        </AreaErrorBoundary>
                    )}
                    {adding && (
                        <AreaErrorBoundary onClose={() => setAdding(null)}>
                        <MapAddDialog
                            tab={adding.tab}
                            view={adding.view}
                            colors={dataColors}
                            openMap={openMap}
                            layers={bundleLayers}
                            onClose={() => setAdding(null)}
                            onAdd={picked => {
                                setAdding(null)
                                addFromDialog(picked)
                            }}
                        />
                        </AreaErrorBoundary>
                    )}

                    {openingDraft && (
                        <Box style={{ ...styles.pane, ...styles.tableView }} sx={{ bgcolor: "background.paper" }}>
                            <AreaErrorBoundary resetKeys={[openingDraft]}><AiDraftView key={openingDraft} uid={openingDraft} onOpenSql={openSqlDraft} onOpenStyle={openStyleDraft} onOpenImport={openImportDraft} /></AreaErrorBoundary>
                        </Box>
                    )}

                    {shownNotFound && !openTable && !importing && !managingUsers && !editingSystem && (
                        <Box style={{ ...styles.pane, ...styles.tableView }} sx={{ bgcolor: "background.paper" }}>
                            <NotFoundView onBack={canGoBack ? () => router.history.back() : undefined} hideOtherRole={notFoundByAppRole} />
                        </Box>
                    )}

                    {managingUsers && !openTable && !importing && (
                        <Box style={{ ...styles.pane, ...styles.tableView }} sx={{ bgcolor: "background.paper" }}>
                            <AreaErrorBoundary><UsersView onClose={closeToList} /></AreaErrorBoundary>
                        </Box>
                    )}

                    {editingSystem && !openTable && !importing && (
                        <Box style={{ ...styles.pane, ...styles.tableView }} sx={{ bgcolor: "background.paper" }}>
                            <AreaErrorBoundary><SystemSettingsView onClose={closeToList} /></AreaErrorBoundary>
                        </Box>
                    )}

                    {importing && !openTable && (
                        <Box style={{ ...styles.pane, ...styles.tableView }} sx={{ bgcolor: "background.paper" }}>
                            <AreaErrorBoundary>
                            <Suspense fallback={<LinearProgress />}>
                                <ImportView
                                    entry={importMatch?.search.entry ?? null}
                                    onEntryRead={() => void navigate({ to: "/import", search: prev => ({ ...prev, entry: undefined }), replace: true })}
                                    draft={importDraft}
                                    onDraftRead={() => setImportDraft(null)}
                                    importId={importJobMatch?.params.id ?? null}
                                    step={importMatch?.search.step ?? "drop"}
                                                                        // Moving between steps is a push (going back returns one step at a time). Steps that cannot be reached, and returning to the entry, are a replace
                                    onStep={(step, replace) => void navigate({ to: "/import", search: prev => ({ ...prev, step: step === "drop" ? undefined : step, detail: undefined }), replace })}
                                                                        // Detail panel of step 3: opening pushes, closing undoes the push (same as going back). A replace closes only the URL
                                    detail={importMatch?.search.detail === 1}
                                    onDetail={(open, replace) => open || replace
                                        ? void navigate({ to: "/import", search: prev => ({ ...prev, detail: open ? 1 : undefined }), replace })
                                        : window.history.back()}
                                                                        // Moving to a job and back from it are replaces (going back to the screen before the upload has nothing to continue)
                                    onJob={id => void navigate(id ? { to: "/import/$id", params: { id }, replace: true } : { to: "/import", replace: true })}
                                    onClose={closeToList}
                                    onOpenTable={uid => void navigate({ to: "/table/$uid", params: { uid } })}
                                                                        // "Ask AI" of a failed card: opens the side sheet (only when AI is available; it opens with a fixed sentence)
                                    onAskAi={aiAvailable ? askAi : undefined}
                                />
                            </Suspense>
                            </AreaErrorBoundary>
                        </Box>
                    )}

                    {openTable && (
                        <Box style={{ ...styles.pane, ...styles.tableView }} sx={{ bgcolor: "background.paper" }}>
                            <AreaErrorBoundary resetKeys={[openTable]}>
                            <TableView
                                key={openTable}
                                uid={openTable}
                                tab={tableMatch.search.tab ?? "data"}
                                historyKey={tableMatch.search.key ?? null}
                                                                // Moving between tabs is a replace (going back does not fill up). key is the entity opened in the history tab (kz_uid; not written to the URL in other tabs)
                                onTabChange={(tab: TableTab, key?: string | null) => void navigate({
                                    to: "/table/$uid", params: { uid: openTable }, replace: true,
                                    search: prev => ({ ...prev, tab, key: tab === "history" && key ? key : undefined }),
                                })}
                                geomEditKey={tableMatch.search.edit ?? null}
                                geomEditColumn={tableMatch.search.col ?? null}
                                                                // Geometry editing screen: both opening and closing are a push (the browser's Back closes it, and Back after closing opens it again).
                                                                // Removing a row or column that cannot be opened is a replace
                                onGeomEditChange={(target, replace) => {
                                    void navigate({
                                        to: "/table/$uid", params: { uid: openTable }, replace: !!replace,
                                        search: prev => ({ ...prev, edit: target?.key, col: target?.column }),
                                    })
                                }}
                                onClose={closeToList}
                                openMapLayers={openMapShown}
                                openMap={openMapTarget}
                            />
                            </AreaErrorBoundary>
                        </Box>
                    )}

                    {aiMounted && aiAvailable && (
                        <AreaErrorBoundary onClose={() => setAiOpen(false)}>
                        <AiChatSheet
                            open={aiOpen}
                            overlay={aiOverlay}
                            width={aiWidth}
                            onDragTo={onAiDrag}
                            info={aiInfo.data}
                            screen={aiScreen}
                            role={role}
                            prompt={aiPrompt}
                            onOpenUrl={openAiUrl}
                            onClose={() => setAiOpen(false)}
                        />
                        </AreaErrorBoundary>
                    )}
                </Box>

                <Snackbar open={!!shownNotice} message={shownNotice} autoHideDuration={6000} onClose={closeNotice} />
                                {/* Things left while sending to import (confirmed on leaving) */}
                <ImportSendingDock
                    shift={dockShift}
                    onOpenJob={id => navigate({ to: "/import/$id", params: { id } })}
                    onOpenTable={uid => navigate({ to: "/table/$uid", params: { uid } })}
                />

                                {/* Account menu */}
                <Menu open={Boolean(menuAnchorEl)} anchorEl={menuAnchorEl} onClose={() => setMenuAnchorEl(null)}>
                    {appState.user?.displayName && (
                        <MenuItem disabled sx={{ opacity: "1 !important" }}>
                            {appState.user.displayName}
                        </MenuItem>
                    )}
                    {isAdmin && (
                        <MenuItem onClick={() => { setMenuAnchorEl(null); void navigate({ to: "/admin/users" }) }}>{LU.menu}</MenuItem>
                    )}
                    {isAdmin && (
                        <MenuItem onClick={() => { setMenuAnchorEl(null); void navigate({ to: "/admin/settings" }) }}>{LSys.menu}</MenuItem>
                    )}
                    <MenuItem data-tour="menu.my-account" onClick={() => { setMenuAnchorEl(null); setMyPageSection(undefined); setMyPageOpen(true) }}>{LMy.menu}</MenuItem>
                    <MenuItem onClick={() => { setMenuAnchorEl(null); startTutorial() }}>{LTutorial.menu}</MenuItem>
                                        {/* Opens the chapter of the current screen inside the screen */}
                    <MenuItem onClick={() => { setMenuAnchorEl(null); setGuideOpen(GuideOfRoute(routeId)) }}>{LGuide.menu}</MenuItem>
                                        {/* With no authentication (type: none) nobody is signed in, so there is no sign-out (pressing it would just return to the same screen) */}
                    {!appState.user?.noAuth && <Divider />}
                    {!appState.user?.noAuth && <MenuItem onClick={onLogout}>{LShell.logout}</MenuItem>}
                </Menu>
                <AreaErrorBoundary onClose={() => setMyPageOpen(false)}>
                <MyPageDialog
                    open={myPageOpen}
                    initialSection={myPageSection}
                    onClose={() => setMyPageOpen(false)}
                    onNotice={setNotice}
                    onOpenJob={id => void navigate({ to: "/import/$id", params: { id } })}
                                        // Changing or deleting the frequency of a schedule is in the info tab of the table (table_sync.tsx). ?edit=, ?col=, etc. of the current screen are not carried over
                    onOpenTable={uid => void navigate({ to: "/table/$uid", params: { uid }, search: { tab: "info" } })}
                                        // "Ask AI" of a failed import row (opens with a fixed sentence)
                    onAskAi={aiAvailable ? askAi : undefined}
                />
                </AreaErrorBoundary>
                {guideOpen && <GuideDialog guide={guideOpen} onClose={() => setGuideOpen(null)} />}
                                {/* First-time tutorial */}
                <MainTutorial sqlEnabled={sqlEnabled} aiAvailable={aiAvailable} isAdmin={isAdmin} />
            </Box>
            </DataExportMapContext>
        </LayerDataActionsContext>
        </StyleProposalContext>
        </LayerOpenContext>
    )
}

export default MainView
