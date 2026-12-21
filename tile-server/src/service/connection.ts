import _ from "ansuko"
import { ServiceDef } from "@src/router"
import { ResponseJson } from "@src/manager/api_gateway"
import { First, GetConnectionTarget, GetSqlMode, HasRenderConnection, RenderConnectionUser } from "kazamap-shared/helpers/db"
import { CacheSchemaName, KeylessManagement, schemaName } from "@src/manager/layer_sql"

/**
 * `GET /connection` (Bearer): the tile server's DB connection user (SESSION_USER) and sql_mode.
 * At startup the API compares sql_mode with its own and logs a mismatch (strict mode on both sides). The connection user is not compared:
 * in strict mode the API no longer sends its own connection user as pg_role, so the same DB user is not required.
 * SECURITY (secrets): target is the current set's connection (db.yaml for the default tenant: host, port, database, user; never the password).
 * The API uses it to decide whether the tile server sees the same DB when the API's DB connection changes (the default for
 * "change the tile server too"). target is returned even when the DB is unreachable (user is null).
 * system_schema and cache_schema are the tile server's schema and the dedicated schema for cache tables. The API excludes them from scan
 * and import target candidates (taken from here so that a different name in the tile server's db.yaml is also excluded).
 * render_user is the render user's name (render in db.yaml), returned only when in use (simple mode). The API leaves it out of the
 * "member of the owner role" warning at startup.
 * SECURITY (authorization): keyless says whether management endpoints accept requests without a key (the key is then no boundary and
 * any pg_role can be used). An API in strict mode treats such a peer as loose and stops new writes.
 */
const ConnectionService = () => {
    const get_index: ServiceDef = async () => {
        const row = await _.swallow(() => First<{ user: string }>("SELECT SESSION_USER AS user"))
        return ResponseJson({
            sql_mode: GetSqlMode(),
            keyless: KeylessManagement(),
            user: row?.user ?? null,
            render_user: (GetSqlMode() !== "strict" && HasRenderConnection() ? _.swallow(() => RenderConnectionUser()) : null) ?? null,
            // The current set's connection (db.yaml for the default tenant, the tenant for /v1/:tenant). null fields without settings
            target: _.swallow(() => GetConnectionTarget()) ?? { host: null, port: 5432, database: null, user: null },
            system_schema: _.swallow(() => schemaName()) ?? null,
            cache_schema: _.swallow(() => CacheSchemaName()) ?? null,
        })
    }
    return { get_index }
}

export default ConnectionService
