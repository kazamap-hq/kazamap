import { ServiceType } from "@src/router"
import UserService from "./user"
import UsersService from "./users"
import AuthService from "./auth"
import SystemService from "./system"
import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import SetupService from "./setup"
import TablesService from "./tables"
import QueriesService from "./queries"
import ImportsService from "./imports"
import ExportsService from "./exports"
import RastersService from "./rasters"
import LayersService from "./layers"
import MapsService from "./maps"
import SharesService from "./shares"
import PublicService from "./public"
import ScenariosService from "./scenarios"
import AiService from "./ai"
import ErrorReportsService from "./error_reports"
import TileTokensService from "./tile_tokens"
import GeocodeService from "./geocode"
import McpService from "./mcp"
import OauthService from "./oauth"
import WellKnownService from "./well_known"

export const Services:AnyObject<ServiceType> = {
    user: UserService(),
    users: UsersService(),
    auth: AuthService(),
    system: SystemService(),
    setup: SetupService(),
    tables: TablesService(),
    queries: QueriesService(),
    imports: ImportsService(),
    exports: ExportsService(),
    rasters: RastersService(),
    layers: LayersService(),
    maps: MapsService(),
    shares: SharesService(),
    public: PublicService(),
    scenarios: ScenariosService(),
    ai: AiService(),
    error_reports: ErrorReportsService(),
    tile_tokens: TileTokensService(),
    geocode: GeocodeService(),
    mcp: McpService(),
    // Authorization server and metadata for remote MCP
    oauth: OauthService(),
    ".well-known": WellKnownService(),
}

export type ErrorResponse = "require_login" | "invalid_sub_path" | "require_sub_path"
