import { ServiceDef } from "@src/router"
import { ResponseJson } from "@src/manager/api_gateway"
import { ListDestinations } from "@src/manager/destination"

/**
 * `GET /destinations` (Bearer): name, kind, purpose (seed / pmtiles) and access of the registered destinations.
 * The API uses it to decide who is allowed (export.access and each destination's access).
 * SECURITY (information leak): never returns buckets, root paths or endpoints
 */
const DestinationService = () => {
    const get_index: ServiceDef = async () => ResponseJson({ rows: ListDestinations() })
    return { get_index }
}

export default DestinationService
