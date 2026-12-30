import "./shared"
import express, { Response, type Request} from "express"
import bodyParser from "body-parser"
import cookieParser from "cookie-parser"
import fileUpload from "express-fileupload"
import compression from "compression"
import _ from "ansuko"
import "ansuko/plugins/geo"
import "ansuko/plugins/prototype"
import clc from "cli-color"
import "./shared"
import EnvGateway from "./gateway/env"
//import DBGateway, { type DBContext, PoolEnd as dbPoolEnd} from "./gateway/db"
//import RedisGateway, { RedisEnd } from "./gateway/redis"
import MaintenanceGateway from "./gateway/maintenance"
import AuthGateway, { UserInfo } from "./gateway/auth"
import AppRouter from "./router"
import CorsGateway from "./gateway/cors"
import CsrfGateway from "./gateway/csrf"
import OauthOpenGateway from "./gateway/oauth_open"
import { AnyObject } from "kazamap-shared/types"
import SetupGateway, { IsConfigured } from "./gateway/setup"
import DbVersionGateway, { CurrentDbVersionCheck, WaitDbVersionOk } from "./gateway/db_version"
import DbSwitchGateway from "./gateway/db_switch"
import { EnsureLocalAdmin } from "./manager/local_admin"
import { Close as DBClose, ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { Close as RedisClose } from "kazamap-shared/helpers/redis"
import { WarnSuperuserSqlConnection } from "./service/queries"
import { WarnPublicCreatableSchemas } from "./service/system"
import { UseAppRegions } from "./manager/regions"
import { UsePluginSqlCheck } from "./manager/plugin_sql_check"
import { UseScenarioScopeData } from "./manager/scenario_scope_data"
import { StartIngest } from "./worker/ingest"
import { CloseIngestQueue } from "./manager/ingest/queue"
import { StartDataExport } from "./worker/data_export"
import { CloseDataExportQueue } from "./manager/data_export/queue"
import { CloseGeneratedBasemapQueue, StartGeneratedBasemapWorker } from "./manager/generated_basemaps"
import { CloseGeocodePlaceQueue, StartGeocodePlaceWorker } from "./manager/geocode_place_jobs"
import { BUILD_ID_HEADER } from "kazamap-shared/helpers/build_id"
import { TileServerApiKey, TileServerApiKeyWarning } from "kazamap-shared/helpers/tile_server_key"
import { WarnTileSignKey } from "@src/manager/tile_token"
import { AI_RELAY_MAX_BODY_BYTES } from "kazamap-shared/types/ai"
import { MCP_MAX_BODY_BYTES } from "@src/service/mcp"
import { GetAiDraftConfig } from "@src/manager/ai/draft"
import { CheckTileServerConnection, WarnApiSystemSchemaAcl } from "@src/manager/tile_connection_check"
import { StartTileStrictRecheck, WarnTileServerAllowLoose, WarnTileServerPlaintextHttp } from "@src/manager/tile_strict_guard"
import { ResendLegacyTileRoles } from "@src/manager/tile_role_resend"
import { BackfillSavedLayerOverviews } from "@src/service/layers"
import { WarnRoleLogins } from "kazamap-shared/helpers/role_check"
import { ConfigKeyStartupProblem } from "kazamap-shared/helpers/config"
import { RecordServerError } from "@src/manager/error_report"
import { WarmSearchIndexes } from "@src/manager/geocode_search"
import { SweepFontStoreTemp } from "@src/manager/fonts"
import { HealthzHandler, StartStatusMonitor, StopStatusMonitor } from "@src/manager/status"
import { CloseServerAdmin } from "@src/manager/server_admin"
import { WarnRedisWithoutPassword } from "@src/manager/redis_password_warning"

// The api server entry point: the order of the middleware and gateways, startup checks and workers, and graceful shutdown.
/** The request as seen by services (with userInfo from AuthGateway) */
export type RequestEvent = Request
    & { userInfo?: UserInfo }

/** What the router passes to a service function */
export interface RequestParams {
    path?: string[]
    data?: any
    files?: Request["files"]
    queryString?: Request["query"]
    headers?: Request["headers"]
    url?: string
    response?: Response
}

// false: not checked, true: checked (up to date), object: the update message
let migrateCheckResult: boolean | AnyObject = false
let isTerminating = false

// With encrypted config secrets, do not start when the key is missing (KZ_CONFIG_KEY_AUTOGEN=off) or unreadable
// (better to know now than to fail on every save)
const configKeyProblem = ConfigKeyStartupProblem()
if (configKeyProblem) {
    console.error("[CONFIG]", configKeyProblem)
    process.exit(1)
}

// Only use region pack contents for the regions in app.yaml's regions (KAZAMAP_DEFAULT_REGIONS when missing)
UseAppRegions()

const app = express()
const port = process.env.API_PORT

// This api's build (baked in at build time; absent under tsx in development, so not sent). The web UI compares it with its own build
// and asks stale tabs to reload. Placed first so gateway responses such as 503 carry it too
const buildId = process.env.KAZAMAP_BUILD_ID
if (buildId) {
    app.use((_req, res, next) => { res.setHeader(BUILD_ID_HEADER, buildId); next() })
}
// Health check (for load balancers and orchestrators). Does not touch the database or Redis per request (returns the latest result
// checked at an interval). SECURITY (information disclosure): anyone sees only liveness and the overall status; details only with the
// monitoring token (status.token in app.yaml; manager/status.ts).
// Placed before every gateway so it returns 200 even before setup, on a version mismatch and while switching the database connection
// (all 503 otherwise), so the orchestrator does not kill the container during a switch
app.get("/healthz", HealthzHandler)
// OAuth endpoints that do not use cookies (token, register, revoke, metadata) open CORS with *. Before the app.yaml cors
app.use(OauthOpenGateway)
app.use(CorsGateway)
app.use(bodyParser.urlencoded({ extended: true }))
// JSON bodies of imports (/imports) carry the Plan (lookups with embedded code tables can exceed 100 KB). Up to 1 MB, the same as the multipart plan
app.use("/imports", bodyParser.json({ limit: "1mb" }))
// Saving table edits (/tables/:uid/rows). A 10,000-vertex geometry (EDIT_GEOM_MAX_VERTICES) or a 1 MB value (MAX_EDIT_VALUE_LENGTH)
// exceeds the default 100 KB, which would give 413 on save for data that can be fetched and edited. The count (ROWS_EDIT_MAX_CHANGES) is
// checked after reading the body. The value limit is in characters, and an update carries the full value twice (set and old), so a 1 MB
// value of 3-byte UTF-8 text needs 1 MB x 3 bytes x 2; 8 MB with headroom. Volume limits belong upstream; this only matches kazamap's value limit
app.use("/tables", bodyParser.json({ limit: "8mb" }))
// Drafts made by AI (PUT /ai/drafts/:uid). The limit is ai.draft.max_body_bytes (1 MB by default), read per request so config changes
// apply without a restart. The /ai bodyParser below does not re-read a body already read (req._body)
let draftParser: { limit: number, parse: ReturnType<typeof bodyParser.json> } | null = null
app.use("/ai/drafts", (req, res, next) => {
    const limit = GetAiDraftConfig().maxBodyBytes
    if (draftParser?.limit !== limit) { draftParser = { limit, parse: bodyParser.json({ limit }) } }
    draftParser.parse(req, res, next)
})
// Relay of the in-app conversation (POST /ai/messages). The whole conversation is always sent, so the default 100 KB gives 413 after a few tool results
app.use("/ai", bodyParser.json({ limit: AI_RELAY_MAX_BODY_BYTES }))
// Remote MCP (POST /mcp). Tool inputs (such as a draft's plan) can exceed 100 KB, so the same limit as the SDK
app.use("/mcp", bodyParser.json({ limit: MCP_MAX_BODY_BYTES }))
app.use(bodyParser.json())
app.use(cookieParser())
app.use(compression({
    // Do not compress SSE (progress of POST /setup, PUT /setup, POST /setup/db_switch): gzip would buffer it and deliver all steps at the end
    filter: (req, res) => !String(res.getHeader("Content-Type") ?? "").includes("text/event-stream") && compression.filter(req, res),
    threshold: 9,
    level: 9,
    memLevel: 9,
}))
// Imports (/imports) stream large files to a temp directory with busboy instead of loading them into memory (service/imports.ts).
// /imports is excluded so express-fileupload does not read the body first
const fileUploadMiddleware = fileUpload()
app.use((req, res, next) => req.path === "/imports" || req.path.startsWith("/imports/") ? next() : fileUploadMiddleware(req, res, next))
app.use(EnvGateway)
app.use(MaintenanceGateway)
app.use(SetupGateway)
// Returns 503 to new requests while the database connection is being switched (before the gateways that touch the database)
app.use(DbSwitchGateway)
app.use(DbVersionGateway)
// SECURITY (CSRF): right before AuthGateway. The /imports body is read by busboy in the router, so a rejected request is never read
app.use(CsrfGateway)
app.use(AuthGateway)
app.use(AppRouter)

const startServer = () => app.listen(port, () => {
    console.info("[SYSTEM]", clc.green(`Api server started: ${port}`))
    void WarnSuperuserSqlConnection()
    void WarnPublicCreatableSchemas()
    // Warns when roles other than the owner and superusers can CREATE in kazamap's schemas (does not stop)
    void WarnApiSystemSchemaAcl()
    // Receives the tile-server's schema names and reports a sql_mode mismatch (remembered by RecordTileVerdict)
    void CheckTileServerConnection()
    // SECURITY (tile-server): stops new writes while the tile-server is loose (not strict, or accepts admin calls without a key).
    // Keeps checking periodically; logs [SECURITY] with allow_loose
    WarnTileServerAllowLoose()
    StartTileStrictRecheck()
    // If api -> tile-server is plaintext http to a destination that may leave the host, warns with [SECURITY] that the shared key
    // can be sniffed (does not stop)
    WarnTileServerPlaintextHttp()
    // [SECURITY] when Redis has no password in strict mode (does not stop)
    WarnRedisWithoutPassword()
    // Resends the tile-server pg_role for older saved layers that were never given one (simple mode only)
    void ResendLegacyTileRoles().catch(e => console.warn("[LAYERS]", "failed to resend saved layer roles", (e as Error)?.message))
    // Builds the zoom simplification levels for saved layers that need them but lack them
    void BackfillSavedLayerOverviews().catch(e => console.warn("[LAYERS]", "failed to build saved layer overviews", (e as Error)?.message))
    // Whether strict mode login roles can only reach their pg_role, and the PG version
    void WarnRoleLogins("api")
    // Builds the in-memory map search indexes up front (so the first search does not wait)
    void WarmSearchIndexes()
    // Removes leftover .tmp in the font store (work interrupted by a crash, temp files unused by setup)
    void SweepFontStoreTemp({ setupDone: IsConfigured() })
    // Before setup, one line pointing to where the compose setup can be changed (infrastructure people read the log first)
    if (!DBValidConfig()) {
        console.info("[SETUP]", "Ports, BYO DB, external Redis, leaving out render: build .env and docker-compose.override.yml at https://kazamap.com/en/start/compose/ (or installation/customize/quick-compose.html)")
    }
    // With a key file (TILE_SERVER_API_KEY_FILE), a missing key is not a problem yet: tile-server creates it, possibly after the api starts
    const tileKey = TileServerApiKey()
    const tileKeyWarning = !tileKey && _.trim(process.env.TILE_SERVER_API_KEY_FILE) ? undefined : TileServerApiKeyWarning(tileKey)
    if (tileKeyWarning) { console.warn("[SYSTEM]", clc.yellow(tileKeyWarning)) }
    // The key that signs tile permissions for private layers (prints nothing when not set)
    WarnTileSignKey()
    // Status monitor. Checks the database, Redis, mail, queues and tile-server every 30 seconds; /healthz and GET /system/status return the latest result
    StartStatusMonitor()
    // The import worker (runs inside the api for now). Not started before setup (the first POST /imports starts it).
    // Not started until the database version matches (so schedules do not write to an older or newer database).
    // Meanwhile DbVersionGateway returns 503. Once the admin upgrades (--su-user in the split setup), it starts without a restart (WaitDbVersionOk)
    void (async () => {
        if (DBValidConfig()) {
            const check = await CurrentDbVersionCheck()
            if (check && check.status !== "ok") {
                console.error("[SYSTEM]", clc.red(`DB version mismatch: ${check.status} (db=${check.db ?? "-"}, api=${check.api ?? "-"}). API responds 503 until resolved; ingest worker starts when the DB version matches`))
                await WaitDbVersionOk()
                console.info("[SYSTEM]", clc.green("DB version matches; starting ingest worker"))
            }
            // Creates the administrator (local-admin) if there is none. Before setup, it is created when setup succeeds
            await EnsureLocalAdmin()
        }
        await StartIngest()
        // The data export worker. Like imports, only after the version matches
        await StartDataExport()
        // The worker that builds blank basemaps from region master data. Builds that stopped midway become error when their state is read
        await StartGeneratedBasemapWorker()
        // The worker that builds town blocks and lot numbers for the search box
        await StartGeocodePlaceWorker()
    })().catch(e => console.error("[SYSTEM]", "ingest worker start failed", e))
})

// Only the api reads the list of data files for open data scopes (such as building footprint tiles)
UseScenarioScopeData()
// SECURITY (SQL): region pack keySql (runs in the user's PG) is accepted only after checking its syntax tree against an allow list
// (packs that fail are not loaded)
UsePluginSqlCheck().then(startServer, e => {
    console.error("[PLUGINS]", "failed to load the SQL parser for plugin checks", e)
    process.exit(1)
})

const gracefulTerminate = async (exitCode:number):Promise<void> => {
    if (isTerminating) return
    isTerminating = true

    const tm = setTimeout(() => {
        console.error("Graceful terminate timeout")
        process.exit(1)
    }, 10000)
    tm.unref()

    try {
        await DBClose()
        await RedisClose()
        await CloseIngestQueue()
        await CloseDataExportQueue()
        await CloseGeneratedBasemapQueue()
        await CloseGeocodePlaceQueue()
        await StopStatusMonitor()
        await CloseServerAdmin()
    } catch (e) {
        console.error("Graceful terminate error", e)
        process.exit(1)
    }

    clearTimeout(tm)
    process.exit(exitCode)
}

process.on("SIGTERM", async () => {
    console.info("[SIGTERM]", "Received, shutting down gracefully...")
    await gracefulTerminate(0)
})

process.on("SIGINT", async () => {
    console.info("[SIGINT]", "Received, shutting down gracefully...")
    await gracefulTerminate(0)
})

process.on("uncaughtException", async (e) => {
    console.error("[Uncaught Exception]", e instanceof Error ? e.stack : e)
    // Local error record. Without a usable database it ends unrecorded (waits at most RecordServerError's limit)
    if (DBValidConfig()) { await RecordServerError("api", e, null) }
    await gracefulTerminate(1)
})

process.on("unhandledRejection", (reason) => {
    console.error("[Unhandled Rejection]", reason instanceof Error ? reason.stack : reason)
    if (DBValidConfig()) { void RecordServerError("api", reason, null) }
})

