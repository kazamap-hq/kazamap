// Golden test for cover images.
//   PUT, DELETE and GET /maps/:uid/cover and /layers/:uid/cover (base64 WebP, 256px on a side, up to 64 KiB; only users who can save can capture or remove it)
//   A cover is kept per version, is not dropped by other saves (such as renaming), and the same image does not add a version; GET /public/:token/cover (no sign-in; 404 once public access is stopped)
//   Cleanup (CleanupImages): deletes only images that the latest version no longer references and that have been unreferenced for a set number of days
//
// Uses the verification DB (kazamap_golden, migrations applied). Users and layers are inserted directly. tile-server is a stub that returns empty.
// The result is compared with covers.golden.json.
//
//   cd api && npm run test:golden

import "ansuko/plugins/prototype"
import { createHash } from "node:crypto"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "covers.golden.json")
const OTHER_USER_UID = "GOLD-OTHER-USER-001"
const VIEWER_USER_UID = "GOLD-VIEW-USER-001"
const EDITOR_USER_UID = "GOLD-EDIT-USER-001"

setupConfig({ tile_server_endpoint: "/tiles", role_check_cache_sec: 0 })

const stub = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ result: true, rows: [] }))
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")
const { CleanupImages } = await import("@src/manager/images")

type Body = Record<string, unknown>
type Who = { uid: string, role: string, pgRole: string | null }
const ME: Who = { uid: TEST_USER_UID, role: "user", pgRole: null }
const OTHER: Who = { uid: OTHER_USER_UID, role: "user", pgRole: null }
const VIEWER: Who = { uid: VIEWER_USER_UID, role: "user", pgRole: null }
const EDITOR: Who = { uid: EDITOR_USER_UID, role: "user", pgRole: null }

const shape = (res: { statusCode?: number, body?: any }) => {
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null }
        : { status: 200, ...(Array.isArray(body?.rows) ? (body.rows.length !== 1 ? { rows: body.rows } : body.rows[0]) : { value: body }) }
}
const callAs = async (who: Who, service: string, method: string, routePath: string[], data?: Body) =>
    shape(await RunService((Services as any)[service][method], { path: routePath, queryString: {}, data }, { userInfo: { user: { ...who } } }))
/** An image response (check the bytes and headers) */
const imageAs = async (who: Who | null, service: string, routePath: string[]) => {
    const res = await RunService((Services as any)[service].get_index, { path: routePath, queryString: {} }, who ? { userInfo: { user: { ...who } } } : {})
    const ok = res.statusCode === 200 && Buffer.isBuffer(res.body)
    return {
        status: res.statusCode ?? 200,
        // RunService (the handleResponse path) collects response header names in lower case
        mime: ok ? (res.headers?.["Content-Type"] ?? res.headers?.["content-type"]) : null,
        cache: ok ? (res.headers?.["Cache-Control"] ?? res.headers?.["cache-control"]) : null,
        sha256: ok ? createHash("sha256").update(res.body as Buffer).digest("hex") : null,
    }
}

/** Only the header is a real WebP (lossless VP8L; the contents are not validated). The byte count is increased with pad */
const webp = (width: number, height: number, pad = 0): Buffer => {
    const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
    const payload = Buffer.alloc(5 + pad)
    payload[0] = 0x2f
    payload.writeUInt32LE(bits >>> 0, 1)
    const chunk = Buffer.concat([Buffer.from("VP8L"), Buffer.from(new Uint32Array([payload.length]).buffer), payload])
    const body = Buffer.concat([Buffer.from("WEBP"), chunk])
    return Buffer.concat([Buffer.from("RIFF"), Buffer.from(new Uint32Array([body.length]).buffer), body])
}
const b64 = (b: Buffer) => b.toString("base64")
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const uids: string[] = []
const mask = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x) => {
    if (typeof x !== "string") { return x }
    let s = x
    uids.forEach((u, i) => { s = s.split(u).join(`<uid${i + 1}>`) })
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { return "<time>" }
    return s.replace(TEST_USER_UID, "<me>").replace(OTHER_USER_UID, "<other>").replace(VIEWER_USER_UID, "<viewer>").replace(EDITOR_USER_UID, "<editor>")
}))
const count = async (sql: string) => Number((await admin.query(sql)).rows[0].count)
const item = (layer_uid: string, visible = true, opacity = 1) => ({ layer_uid, visible, opacity })

const IMG_A = webp(256, 160, 20)
const IMG_B = webp(200, 200, 40)
const LAYER = "GCV-LAYER-000000001"

try {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.maps, ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.shares, ${SYSTEM_SCHEMA}.users, ${SYSTEM_SCHEMA}.images`)
    for (const [uid, name] of [[TEST_USER_UID, "Me Tester"], [OTHER_USER_UID, "Other Person"], [VIEWER_USER_UID, "Viewer"], [EDITOR_USER_UID, "Editor"]]) {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, display_name, role) VALUES ($1, 'password', $2, $3, $4, 'user')`,
            [uid, `${uid}@example.com`, `${uid}@example.com`, name])
    }
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column)
        VALUES ($1, $2, 'Cover layer', 'query', 'SELECT 1 AS id, NULL::geometry AS geom', '{"geom_column":"geom"}')`, [LAYER, TEST_USER_UID])
    ;(GetConfig("db") as Record<string, any>).sql_mode = "simple"

    const MAP = ((await callAs(ME, "maps", "post_index", [], { name: "Cover map", layers: [item(LAYER)] })) as any).uid as string
    uids.push(MAP)
    await callAs(ME, "maps", "put_index", [MAP, "share"], { users: [{ user_uid: VIEWER_USER_UID, access: "view" }, { user_uid: EDITOR_USER_UID, access: "edit" }] })
    await callAs(ME, "layers", "put_index", [LAYER, "share"], { users: [{ user_uid: VIEWER_USER_UID, access: "view" }, { user_uid: EDITOR_USER_UID, access: "edit" }] })
    const mapVersions = () => count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.maps WHERE uid = '${MAP}'`)
    const layerVersions = () => count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.map_layers WHERE uid = '${LAYER}'`)

    // ---- 1. A map's cover ----
    const before = await callAs(ME, "maps", "get_index", [MAP]) as any
    result["01 map cover"] = {
        "none at first (doc.cover is null, GET is 404)": { cover: before.cover, get: await imageAs(ME, "maps", [MAP, "cover"]) },
        "the owner takes one": await (async () => {
            const v0 = await mapVersions()
            const doc = await callAs(ME, "maps", "put_index", [MAP, "cover"], { image: b64(IMG_A) }) as any
            return { status: doc.status, cover_is_sha: doc.cover === sha(IMG_A), versions_added: await mapVersions() - v0, name: doc.name }
        })(),
        "GET returns the same bytes (WebP, cacheable for a long time)": await imageAs(ME, "maps", [MAP, "cover"]),
        "cover appears in the list": ((await callAs(ME, "maps", "get_index", [])) as any).cover === sha(IMG_A),
        "the same image adds no version": await (async () => {
            const v0 = await mapVersions()
            const doc = await callAs(ME, "maps", "put_index", [MAP, "cover"], { image: b64(IMG_A) }) as any
            return { status: doc.status, versions_added: await mapVersions() - v0 }
        })(),
        "images has one row per SHA-256": await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.images WHERE sha256 = '${sha(IMG_A)}'`),
        "fixing the name does not remove the cover": await (async () => {
            const cur = await callAs(ME, "maps", "get_index", [MAP]) as any
            const doc = await callAs(ME, "maps", "put_index", [MAP], { base_created_at: cur.updated_at, name: "Cover map (fixed)" }) as any
            return { name: doc.name, cover_kept: doc.cover === sha(IMG_A) }
        })(),
        "replace with another image (the old image remains = removed by cleanup)": await (async () => {
            const doc = await callAs(ME, "maps", "put_index", [MAP, "cover"], { image: b64(IMG_B) }) as any
            return { cover_is_b: doc.cover === sha(IMG_B), images: await count(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.images`) }
        })(),
        "a copy does not carry the cover over": await (async () => {
            const dup = await callAs(ME, "maps", "post_index", [MAP, "duplicate"], {}) as any
            uids.push(dup.uid)
            return { status: dup.status, cover: dup.cover }
        })(),
    }

    // ---- 2. Input validation ----
    const bad = (image: unknown) => callAs(ME, "maps", "put_index", [MAP, "cover"], { image } as Body)
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)])
    const wrongRiff = webp(100, 100); wrongRiff.writeUInt32LE(5, 4)
    result["02 input validation"] = {
        "no body -> 400 invalid_image": await callAs(ME, "maps", "put_index", [MAP, "cover"], {}),
        "not base64": await bad("not base64!!"),
        "not WebP (PNG)": await bad(b64(png)),
        "RIFF length mismatch": await bad(b64(wrongRiff)),
        "a side exceeds 256px (width)": await bad(b64(webp(257, 100))),
        "a side exceeds 256px (height)": await bad(b64(webp(100, 300))),
        "byte size exceeds the limit -> 400 image_too_large": await bad(b64(webp(100, 100, 70 * 1024))),
        "exactly 256px is accepted": (await bad(b64(webp(256, 256, 8)))).status,
        "the cover is unchanged (only the 256px one replaced it)": ((await callAs(ME, "maps", "get_index", [MAP])) as any).cover === sha(webp(256, 256, 8)),
    }
    await callAs(ME, "maps", "put_index", [MAP, "cover"], { image: b64(IMG_B) })

    // ---- 3. Permissions (maps) ----
    result["03 permissions (map)"] = {
        "a view-shared user can read": await imageAs(VIEWER, "maps", [MAP, "cover"]),
        "a view-shared user cannot set or remove -> 403 not_editable": [
            await callAs(VIEWER, "maps", "put_index", [MAP, "cover"], { image: b64(IMG_A) }),
            await callAs(VIEWER, "maps", "delete_index", [MAP, "cover"]),
        ],
        "a user without sharing can neither read nor set -> 404": [
            await imageAs(OTHER, "maps", [MAP, "cover"]),
            await callAs(OTHER, "maps", "put_index", [MAP, "cover"], { image: b64(IMG_A) }),
            await callAs(OTHER, "maps", "delete_index", [MAP, "cover"]),
        ],
        "the cover is unchanged": ((await callAs(ME, "maps", "get_index", [MAP])) as any).cover === sha(IMG_B),
        "an edit-shared user can set": await (async () => {
            const doc = await callAs(EDITOR, "maps", "put_index", [MAP, "cover"], { image: b64(IMG_A) }) as any
            return { status: doc.status, cover_is_a: doc.cover === sha(IMG_A), access: doc.access }
        })(),
        "an edit-shared user can remove": await (async () => {
            const doc = await callAs(EDITOR, "maps", "delete_index", [MAP, "cover"]) as any
            return { status: doc.status, cover: doc.cover, get: (await imageAs(ME, "maps", [MAP, "cover"])).status }
        })(),
        "remove again (does nothing)": await (async () => {
            const v0 = await mapVersions()
            const doc = await callAs(ME, "maps", "delete_index", [MAP, "cover"]) as any
            return { status: doc.status, versions_added: await mapVersions() - v0 }
        })(),
        "only the owner can delete the map itself (not confused with the cover path)": (await callAs(EDITOR, "maps", "delete_index", [MAP])).status,
    }

    // ---- 4. A layer's cover ----
    const layerBefore = await callAs(ME, "layers", "get_index", [LAYER]) as any
    result["04 layer cover"] = {
        "none at first": { cover: layerBefore.cover, get: await imageAs(ME, "layers", [LAYER, "cover"]) },
        "the owner takes one": await (async () => {
            const v0 = await layerVersions()
            const doc = await callAs(ME, "layers", "put_index", [LAYER, "cover"], { image: b64(IMG_A) }) as any
            return { status: doc.status, cover_is_a: doc.cover === sha(IMG_A), versions_added: await layerVersions() - v0 }
        })(),
        "GET returns the same bytes": await imageAs(ME, "layers", [LAYER, "cover"]),
        "the same image adds no version": await (async () => {
            const v0 = await layerVersions()
            await callAs(ME, "layers", "put_index", [LAYER, "cover"], { image: b64(IMG_A) })
            return await layerVersions() - v0
        })(),
        "fixing the name does not remove the cover": await (async () => {
            const cur = await callAs(ME, "layers", "get_index", [LAYER]) as any
            const doc = await callAs(ME, "layers", "put_index", [LAYER], { base_created_at: cur.updated_at, name: "Cover layer (fixed)" }) as any
            return { status: doc.status, name: doc.name, cover_kept: doc.cover === sha(IMG_A) }
        })(),
        "a view-shared user can read but cannot set or remove": [
            (await imageAs(VIEWER, "layers", [LAYER, "cover"])).status,
            (await callAs(VIEWER, "layers", "put_index", [LAYER, "cover"], { image: b64(IMG_B) })).reason,
            (await callAs(VIEWER, "layers", "delete_index", [LAYER, "cover"])).reason,
        ],
        "a user without sharing can neither read nor set -> 404": [
            (await imageAs(OTHER, "layers", [LAYER, "cover"])).status,
            (await callAs(OTHER, "layers", "put_index", [LAYER, "cover"], { image: b64(IMG_B) })).status,
        ],
        "an edit-shared user can set": (await callAs(EDITOR, "layers", "put_index", [LAYER, "cover"], { image: b64(IMG_B) }) as any).cover === sha(IMG_B),
        "broken image -> 400": await callAs(ME, "layers", "put_index", [LAYER, "cover"], { image: b64(png) }),
        "an edit-shared user can remove": (await callAs(EDITOR, "layers", "delete_index", [LAYER, "cover"]) as any).cover,
        "only the owner can delete the layer itself (403 for an edit-shared user)": (await callAs(EDITOR, "layers", "delete_index", [LAYER])).reason,
    }
    await callAs(ME, "layers", "put_index", [LAYER, "cover"], { image: b64(IMG_A) })
    await callAs(ME, "maps", "put_index", [MAP, "cover"], { image: b64(IMG_B) })

    // ---- 5. Public link ----
    const publicCover = async (token: string) => {
        const res = await RunService((Services as any).public.get_index, { path: [token, "cover"], queryString: {} }, {})
        const ok = res.statusCode === 200 && Buffer.isBuffer(res.body)
        return { status: res.statusCode ?? 200, mime: ok ? res.headers?.["Content-Type"] : null, cache: ok ? res.headers?.["Cache-Control"] : null, sha256: ok ? sha(res.body as Buffer) : null }
    }
    const publicView = async (token: string) => shape(await RunService((Services as any).public.get_index, { path: [token], queryString: {} }, {})) as any
    const mapToken = ((await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "enable" })) as any).token as string
    const layerToken = ((await callAs(ME, "layers", "put_index", [LAYER, "share", "public"], { op: "enable" })) as any).token as string
    // HTML with only og tags (OGP; the absolute URL is built from the screen's origin)
    process.env.API_BASE_URL = "http://golden.example/api"
    const publicOg = async (token: string) => {
        const res = await RunService((Services as any).public.get_index, { path: [token, "og"], queryString: {} }, {})
        const html = typeof res.body === "string" ? res.body : ""
        return {
            status: res.statusCode ?? 200, mime: res.headers?.["Content-Type"] ?? null, cache: res.headers?.["Cache-Control"] ?? null,
            title: /<title>(.*?)<\/title>/.exec(html)?.[1] ?? null,
            url_is_link: html.includes(`content="http://golden.example/p/${token}"`),
            image_is_cover: html.includes(`content="http://golden.example/api/public/${token}/cover"`),
            card: html.includes(`property="twitter:card" content="summary"`),
        }
    }
    const mapOg = await publicOg(mapToken)
    const layerOg = await publicOg(layerToken)
    const mapCover = await publicCover(mapToken)
    const layerCover = await publicCover(layerToken)
    result["05 public link"] = {
        "map: cover in the response is true": (await publicView(mapToken)).cover,
        "map: the cover can be read without login (no-store)": { ...mapCover, same_as_cover: mapCover.sha256 === sha(IMG_B) },
        "layer: the cover can be read without login": { ...layerCover, same_as_cover: layerCover.sha256 === sha(IMG_A) },
        "wrong token path shape -> 404": [
            (await publicCover("short")).status,
            (await RunService((Services as any).public.get_index, { path: [mapToken, "cover", "x"], queryString: {} }, {})).statusCode,
            (await RunService((Services as any).public.get_index, { path: [mapToken, "other"], queryString: {} }, {})).statusCode,
        ],
        "og: map (name, link, cover image, large card)": mapOg,
        "og: layer (with a cover)": layerOg,
        "removing the cover makes cover false and the image 404": await (async () => {
            await callAs(ME, "layers", "delete_index", [LAYER, "cover"])
            const og = await publicOg(layerToken)
            return { cover: (await publicView(layerToken)).cover, image: (await publicCover(layerToken)).status, og_image: og.image_is_cover, og_card: og.card }
        })(),
        "stopping the link makes both the image and og 404": await (async () => {
            await callAs(ME, "maps", "put_index", [MAP, "share", "public"], { op: "disable" })
            return [(await publicCover(mapToken)).status, (await publicOg(mapToken)).status]
        })(),
    }

    // ---- 6. Cleanup ----
    // Only the map's IMG_B is referenced now (the layer's cover was removed). IMG_A and the 256px image are not referenced by the latest version
    const rows = async () => (await admin.query(`SELECT sha256, unreferenced_since IS NOT NULL AS marked FROM ${SYSTEM_SCHEMA}.images ORDER BY sha256`)).rows
    const names = new Map([[sha(IMG_A), "A"], [sha(IMG_B), "B"], [sha(webp(256, 256, 8)), "C"]])
    const state = async () => Object.fromEntries((await rows()).map(r => [names.get(r.sha256) ?? "?", r.marked ? "marked" : "kept"]))
    const first = await CleanupImages()
    const afterFirst = await state()
    // Not deleted until days have passed since the mark. Make A's mark old
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.images SET unreferenced_since = clock_timestamp() - interval '15 days' WHERE sha256 = '${sha(IMG_A)}'`)
    const second = await CleanupImages()
    const afterSecond = await state()
    // If referenced again, the mark is cleared (capture C again)
    await callAs(ME, "maps", "put_index", [MAP, "cover"], { image: b64(webp(256, 256, 8)) })
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.images SET unreferenced_since = clock_timestamp() - interval '15 days' WHERE sha256 = '${sha(webp(256, 256, 8))}'`)
    const third = await CleanupImages()
    const afterThird = await state()
    // Deleting the map leaves no references
    await callAs(ME, "maps", "delete_index", [MAP])
    const fourth = await CleanupImages()
    result["06 cleanup"] = {
        "first run: only marks unreferenced images (nothing deleted)": { removed: first, state: afterFirst },
        "deletes only images 15 days past the mark": { removed: second, state: afterSecond },
        "a referenced image is not deleted even with an old mark (the mark is cleared)": { removed: third, state: afterThird },
        "right after deleting a map, only marks": { removed: fourth, state: await state() },
    }
} finally {
    await Close()
    await admin.end()
    stub.close()
}

compareGolden(GOLDEN_PATH, mask(result) as Record<string, unknown>)
