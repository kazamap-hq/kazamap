import { ServiceType } from "@src/router"
import { AnyObject } from "kazamap-shared/types"
import SetupService from "./setup"
import LayerService from "./layers"
import RenderService from "./render"
import TilesService from "./tiles"
import PmtilesService from "./pmtiles"
import CogsService from "./cogs"
import DestinationService from "./destinations"
import ConnectionService from "./connection"
import ErrorsService from "./errors"
import BasemapService from "./basemaps"
import MapsService from "./maps"

export const Services: AnyObject<ServiceType> = {
    setup: SetupService(),
    layers: LayerService(),
    render: RenderService(),
    tiles: TilesService(),
    pmtiles: PmtilesService(),
    cogs: CogsService(),
    destinations: DestinationService(),
    connection: ConnectionService(),
    errors: ErrorsService(),
    basemaps: BasemapService(),
    maps: MapsService(),
}
