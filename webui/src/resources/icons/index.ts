/**
 * Semantic names of icons. Screen code uses `import * as Icon from "@_resources/icons"` and `<Icon.Map />`.
 * One icon per meaning. The same drawing is reused for another meaning only by pointing another name at it (the "=" aliases below).
 * The style is Material Symbols Rounded (outline, weight 400). Shapes that do not exist or are hard to read are custom (custom_svgs.ts).
 * After adding a MsIcon name, rebuild ms_paths.ts with `node bin/ms_icons.mjs` (it collects names from this file).
 */
import { CustomIcon, MsIcon, RotatedMsIcon } from "./icon"

export type { IconComponent, IconProps } from "./icon"

// ---- Navigation and open/close ----
/** Back to the previous screen or list */
export const Back = MsIcon("arrow_back", { mirror: true })
/** Go next, or into that setting */
export const Forward = MsIcon("chevron_right", { mirror: true })
/** Right end of a menu item (it has a submenu) */
export const Submenu = Forward
/** Hierarchy separator, or a lower level exists */
export const BreadcrumbSep = Forward
/** Collapse the map preview on the right */
export const PanelCollapseRight = Forward
/** Open/close (collapsed; press to open) */
export const Expand = MsIcon("keyboard_arrow_down")
/** Open/close (open; press to collapse) */
export const Collapse = MsIcon("keyboard_arrow_up")
/** Press to open a menu (to choose) */
export const DropdownMenu = MsIcon("arrow_drop_down")
/** Vertical ellipsis (more actions) of a row or map */
export const MoreMenu = MsIcon("more_vert")
export const MoveUp = MsIcon("arrow_upward")
export const MoveDown = MsIcon("arrow_downward")
export const DragHandle = MsIcon("drag_indicator")
/** Open another screen in the app (table, map, _live) */
export const OpenInApp = MsIcon("arrow_forward", { mirror: true })
/** External pages and new tabs only */
export const OpenExternal = MsIcon("open_in_new", { mirror: true })
/** Open in a large dialog, or expand a cell to edit */
export const ExpandToDialog = MsIcon("open_in_full")
/** Collapse the minimap */
export const CollapseMinimap = MsIcon("close_fullscreen")
/** Widen a dialog (two columns when widened; the basemap dialog) */
export const WidenDialog = MsIcon("open_in_full")
/** Return a widened dialog to its original width */
export const NarrowDialog = MsIcon("close_fullscreen")
/** Close a screen, dialog, popup, dock or search (only that) */
export const Close = MsIcon("close")
/** Remove from a list (columns, formats, chosen items, overlaid items) */
export const Remove = MsIcon("do_not_disturb_on")
/** A candidate that does not fit, or not allowed */
export const NotAllowed = MsIcon("block")
/** Reset to the default or the beginning */
export const Reset = MsIcon("restart_alt")
export const Undo = MsIcon("undo", { mirror: true })
export const Redo = MsIcon("redo", { mirror: true })
/** Open the history */
export const History = MsIcon("history")
/** Revert to this version */
export const RevertToVersion = MsIcon("settings_backup_restore")
/** Undo a deletion (before saving) */
export const UndoDelete = MsIcon("restore_from_trash")

// ---- Create, delete, copy ----
/** Add or new */
export const Add = MsIcon("add")
/** Add a row */
export const AddRow = MsIcon("playlist_add")
/** Add to map (a folded map and a plus) */
export const AddToMap = CustomIcon("AddToMap")
/** Overlay existing data (stacked sheets and a plus) */
export const OverlayData = CustomIcon("OverlayData")
/** Save as a layer, or make a table a layer (a sheet and a downward arrow) */
export const SaveAsLayer = CustomIcon("SaveAsLayer")
export const Delete = MsIcon("delete")
/** Revoke an API key */
export const Revoke = MsIcon("key_off")
/** Copy to the clipboard (only that) */
export const Copy = MsIcon("content_copy")
/** Duplicate to make it your own */
export const Duplicate = MsIcon("file_copy")
/** Marks that something is chosen, confirmed or done */
export const Done = MsIcon("check")
export const Save = MsIcon("save")
/** Download to the browser (CSV, YAML, PMTiles, finished files) */
export const Download = MsIcon("download")
/** Export (built on the server; the export list) */
export const Export = MsIcon("output")
export const Print = MsIcon("print")
/** Save as an image */
export const SaveImage = MsIcon("image")

// ---- Read and import ----
/** Read again, retry or check */
export const Reload = MsIcon("refresh")
/** Sync kazamap's records with the actual DB (reread the DB, refresh the structure) */
export const Sync = MsIcon("sync")
/** Regenerate a random name */
export const Regenerate = MsIcon("casino")
/** Import, another file, or import more */
export const Import = MsIcon("upload_file")
/** Drop zone, or uploading */
export const DropFile = MsIcon("cloud_upload")
/** Fetch open data and import it */
export const ImportPublicData = MsIcon("cloud_download")
/** Import from a URL, or a link */
export const UrlSource = MsIcon("link")
/** The chosen file */
export const SelectedFile = MsIcon("file_open")
/** A saved scenario */
export const Scenarios = MsIcon("library_books")
export const Run = MsIcon("play_arrow", { mirror: true })
export const Stop = MsIcon("stop")
export const Send = MsIcon("send", { mirror: true })
/** Check the connection */
export const TestConnection = MsIcon("network_check")
/** Start setup */
export const StartSetup = MsIcon("rocket_launch")

// ---- Data and geometry ----
/** Table or data screen */
export const Table = MsIcon("table_chart")
/** A view for reference */
export const TableView = MsIcon("table_view")
export const GeomPoint = MsIcon("location_on")
export const GeomLine = MsIcon("timeline")
export const GeomPolygon = MsIcon("pentagon")
/** Mixed geometry types */
export const GeomMixed = CustomIcon("GeomMixed")
/** A table without a geometry column */
export const GeomNone = MsIcon("table_rows")
/** Primary key, or the key column of a VIEW */
export const PrimaryKey = MsIcon("key")
/** API key (same icon as PrimaryKey; they never appear on the same screen) */
export const ApiKey = PrimaryKey
/** Decorative dot, or a mark for changed from the standard (a filled dot) */
export const ColumnDot = MsIcon("fiber_manual_record_fill")
export const ModifiedDot = ColumnDot
/** Follow the DB structure and sections; search_path */
export const SchemaTree = MsIcon("account_tree")
/** Columns to show */
export const ColumnsPanel = MsIcon("view_column")
/** Write in SQL or YAML, or open with a query */
export const Code = MsIcon("code")
/** Format SQL */
export const FormatSql = MsIcon("format_align_left")
export const LayoutSideBySide = MsIcon("vertical_split")
export const LayoutStacked = MsIcon("horizontal_split")
/** Swap or switch (X <-> Y, role, connection) */
export const Swap = MsIcon("swap_horiz")
/** Choose from a list */
export const PickFromList = MsIcon("checklist")
export const ClearAll = MsIcon("clear_all")
/** Value normalization */
export const Normalize = MsIcon("format_clear")
export const Translate = MsIcon("translate")
/** Add a geometry */
export const AddGeometry = MsIcon("add_location_alt")
/** Edit geometry (a pentagon with square vertices) */
export const EditGeometry = CustomIcon("EditGeometry")
/** Go back to edit or settings to fix */
export const Edit = MsIcon("edit")
/** Rename, or change the display name */
export const Rename = MsIcon("edit_square")
/** Group */
export const Group = MsIcon("folder")
export const Notes = MsIcon("sticky_note_2")

// ---- Map ----
/** Map, map screen, hide or show the map */
export const Map = MsIcon("map")
/** Layer */
export const Layer = MsIcon("layers")
/** Basemap (a piece of a map) */
export const Basemap = CustomIcon("Basemap")
/** Split by world grid square (only that) */
export const WorldMesh = MsIcon("grid_on")
/** Zoom to, fit to extent, view on the map */
export const ZoomTo = CustomIcon("ZoomTo")
/** Does not move the map on hover (a pin at 45 degrees) */
export const HoverLock = RotatedMsIcon("keep", 45)
/** Reference label */
export const RefLabel = CustomIcon("RefLabel")
/** Opacity */
export const Opacity = CustomIcon("Opacity")
/** Density */
export const Density = MsIcon("blur_on")
/** Attribution, information, description */
export const Info = MsIcon("info")
export const Help = MsIcon("help")
/** Guide */
export const Guide = MsIcon("menu_book")
export const Search = MsIcon("search")
/** Connect to a URL or similar and check the contents (the import URL check) */
export const CheckSource = MsIcon("task_alt")
/** Style */
export const Style = MsIcon("palette")

// ---- Geometry editing (TOOL_ICONS) ----
export const DrawSelect = CustomIcon("DrawSelect")
export const DrawPoint = GeomPoint
export const DrawLine = CustomIcon("DrawLine")
export const DrawPolygon = GeomPolygon
export const DrawRectangle = MsIcon("crop_square")
/** Split by line (draws the blade) */
export const SplitByLine = CustomIcon("SplitByLine")
/** Split by a chosen shape (the only scissors icon) */
export const SplitBySelection = MsIcon("content_cut")
/** Union the chosen polygons */
export const Union = CustomIcon("Union")
/** Subtract */
export const Subtract = CustomIcon("Subtract")
/** Join the chosen lines */
export const JoinLines = CustomIcon("JoinLines")
/** Join on snap */
export const JoinOnSnap = CustomIcon("JoinOnSnap")
/** Snap to a geometry */
export const Snap = CustomIcon("Snap")
/** Snap source */
export const SnapSource = CustomIcon("SnapSource")
export const DrawConfirm = Done
/** Cycle the part to keep */
export const PickCycle = CustomIcon("PickCycle")
/** Pick the part to keep after splitting */
export const SplitPick = CustomIcon("SplitPick")

// ---- State ----
export const Success = MsIcon("check_circle")
export const Error = MsIcon("error")
export const Warning = MsIcon("warning")
/** Not chosen, not reached, not yet */
export const Pending = MsIcon("radio_button_unchecked")
export const CheckboxEmpty = MsIcon("check_box_outline_blank")
export const CheckboxChecked = MsIcon("check_box_fill")
export const CheckboxIndeterminate = MsIcon("indeterminate_check_box_fill")
export const RadioEmpty = Pending
export const RadioChecked = MsIcon("radio_button_checked")
/** Remove a chip */
export const ChipDelete = MsIcon("cancel_fill")
export const Sent = MsIcon("cloud_done")
export const SendFailed = MsIcon("cloud_off")
/** Scheduled run */
export const ScheduledRun = MsIcon("event_repeat")
/** Wait a while */
export const Wait = MsIcon("hourglass_top")
/** Read-only, cannot write, or an encrypted secret */
export const ReadOnly = MsIcon("lock")
export const SecretEncrypted = ReadOnly
/** A secret in plain text */
export const SecretPlain = MsIcon("lock_open")
/** Server administration account */
export const AdminAccount = MsIcon("admin_panel_settings")
/** Visible (the eye shows the current state) */
export const Show = MsIcon("visibility")
export const Hidden = MsIcon("visibility_off")

// ---- People and settings sections ----
export const Account = MsIcon("person")
/** Invite, or create an administrator */
export const AddUser = MsIcon("person_add")
export const Login = MsIcon("login", { mirror: true })
export const Logout = MsIcon("logout", { mirror: true })
/** Authentication section */
export const Auth = MsIcon("verified_user")
/** Change the password, or generate one */
export const Password = MsIcon("password")
export const SetPassword = MsIcon("lock_reset")
export const Security = MsIcon("security")
export const Database = MsIcon("database")
export const Redis = MsIcon("memory")
export const TileServer = MsIcon("dns")
export const Mail = MsIcon("mail")
/** Error report, or send to the developers */
export const ErrorReport = MsIcon("bug_report")
/** Error record */
export const ErrorLog = MsIcon("receipt_long")
/** Application section, customization, or revisit settings */
export const AppSettings = MsIcon("tune")
/** Display (theme, language) section */
export const DisplaySettings = MsIcon("display_settings")
/** Country or region (only that) */
export const Region = MsIcon("public")
/** The PUBLIC role */
export const PublicRole = MsIcon("groups")
/** Job */
export const Jobs = MsIcon("pending_actions")
/** Conversation with AI */
export const Chat = MsIcon("forum")
export const NewChat = MsIcon("add_comment")
export const AI = CustomIcon("AI")
/** Connections from AI clients (MCP OAuth; the connected AI list in My account and the consent screen) */
export const AiConnection = MsIcon("link")
/** Language */
export const Language = MsIcon("language")
export const ThemeDark = MsIcon("dark_mode")
export const ThemeLight = MsIcon("light_mode")
export const ThemeSystem = MsIcon("settings_brightness")
export const Rtl = MsIcon("format_textdirection_r_to_l")
export const Ltr = MsIcon("format_textdirection_l_to_r")
export const BrandApple = CustomIcon("BrandApple")
export const BrandGitHub = CustomIcon("BrandGitHub")
export const BrandX = CustomIcon("BrandX")
export const BrandFacebook = CustomIcon("BrandFacebook")
/** Decoration for the setup benefits */
export const BenefitOffline = SendFailed
export const BenefitTimeAligned = MsIcon("event")
export const BenefitColorful = Style
export const BenefitCrisp = MsIcon("zoom_in")
