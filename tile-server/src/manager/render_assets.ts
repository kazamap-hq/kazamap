import { createHash, randomBytes } from "node:crypto"
import path from "node:path"
import { promises as fsp } from "node:fs"
import _ from "ansuko"
import { LRUCache } from "lru-cache"
import { AnyObject } from "kazamap-shared/types"
import { First } from "kazamap-shared/helpers/db"
import { SafeFetch, SafeFetchError, type FetchPolicy } from "kazamap-shared/helpers/safe_fetch"
import { TenantCacheScopedKey } from "./tenant_scope"

/**
 * Pulls fonts (glyphs) and sprites for raster rendering.
 * `glyphs` and `sprite` in a style are made absolute public URLs by the api. In the style handed to the worker they are rewritten to tile-server's `/render/glyphs/...` and
 * `/render/sprite/...` (the original URL is put in the path as base64url), and tile-server fetches from the original URL and keeps a local copy (file and memory).
 * Once fetched, rendering works even when the webui is down. When a style is received, the whole range of the fonts it uses and the sprites are prefetched in the background (PrefetchStyleAssets).
 * The endpoints can be called by anyone, so only URLs written in a saved style are fetched (this must not become a relay that fetches arbitrary URLs).
 * When the public URL is unreachable from inside (e.g. localhost:5174 in dev), remap it with RENDER_ASSET_ORIGINS (`public origin=internal origin`, comma-separated).
 * After RENDER_ASSET_MAX_AGE_DAYS (default 7 days) since fetching, it is fetched again on next use (to follow a replaced body at the same URL).
 * If it cannot be fetched again, the old copy keeps being used (rendering works even when the webui is down). There is no capacity limit (it is bounded by the number of fonts and does not grow forever).
 */

/** Paths the style handed to the worker is rewritten to (get_glyphs and get_sprite in service/render.ts). */
const GLYPHS_PATH = "/render/glyphs"
const SPRITE_PATH = "/render/sprite"

/** Ranges of one font (256 of them, 0-255 ... 65280-65535). */
const GLYPH_RANGES = _.range(0, 65536, 256).map(start => `${start}-${start + 255}`)
const PREFETCH_CONCURRENCY = 8
const SPRITE_SUFFIXES = [".json", ".png", "@2x.json", "@2x.png"]

const assetDir = (): string => process.env.RENDER_ASSET_DIR || path.join(process.cwd(), "render-assets")
const maxAgeMs = (): number => (_.toNumber(process.env.RENDER_ASSET_MAX_AGE_DAYS) || 7) * 24 * 60 * 60 * 1000

/** Pairs of `public origin=internal origin` (RENDER_ASSET_ORIGINS). */
const originMap = (): Array<[string, string]> =>
    (process.env.RENDER_ASSET_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean)
        .flatMap(pair => {
            const [from, to] = pair.split("=").map(s => s?.trim().replace(/\/+$/, ""))
            return from && to ? [[from, to] as [string, string]] : []
        })

/**
 * Where to fetch from. If it matches RENDER_ASSET_ORIGINS, it is remapped to the internal URL.
 * trusted means the admin named the target explicitly as `public origin=internal origin`, so it is fetched with a plain fetch, skipping the SSRF check (SafeFetch) (the dev / compose remap).
 * Otherwise it is a public URL from a saved style, and it is fetched through the SSRF check.
 */
const fetchTargetOf = (url: string): { url: string, trusted: boolean } => {
    const hit = originMap().find(([from]) => url === from || url.startsWith(`${from}/`))
    return hit ? { url: hit[1] + url.slice(hit[0].length), trusted: true } : { url, trusted: false }
}

/**
 * SECURITY (SSRF): the rules for fetching fonts and sprites. Any public CDN is allowed (there is no host allowlist), but addresses on the internal network, link-local
 * and cloud metadata (169.254.169.254 etc.) are never fetched (allowPrivate: null). Internal origins must be named explicitly with RENDER_ASSET_ORIGINS (trusted in fetchTargetOf).
 * SSRF is blocked by address, so the protocol is not restricted (fonts on public http can be fetched). When changing: do not add a way to fetch private addresses without that explicit mapping.
 */
const RENDER_ASSET_POLICY: FetchPolicy = { allowHosts: [], denyHosts: [], allowPrivate: null, allowHttp: true }

/** No timeout is applied (tiles are always rendered), so a signal that never fires is passed to SafeFetch. */
const NEVER_ABORT = new AbortController().signal

const bodyOf = async (res: Response): Promise<Buffer> => Buffer.from(await res.arrayBuffer())

const isHttpUrl = (url: unknown): url is string => typeof url === "string" && /^https?:\/\//i.test(url)

const encodeKey = (url: string): string => Buffer.from(url, "utf8").toString("base64url")
const decodeKey = (key: string): string | null => {
    if (!/^[A-Za-z0-9_-]+$/.test(key)) { return null }
    const url = Buffer.from(key, "base64url").toString("utf8")
    return isHttpUrl(url) ? url : null
}

// ---------------------------------------------------------------------------
// Fetching and caching (file plus memory; fetched again once maxAgeMs has passed since fetching)

interface Asset { body: Buffer, contentType: string }

/**
 * SECURITY (XSS): the type sent for each kind of asset. The origin's own Content-Type is never passed on, so a page of HTML at that URL cannot be opened as a page of tile-server.
 */
const CONTENT_TYPES = { pbf: "application/x-protobuf", json: "application/json", png: "image/png" } as const

// Memory entries expire after the same number of days (then the file is checked, and fetched again if old)
const memory = new LRUCache<string, Buffer>({ maxSize: 32 * 1024 * 1024, sizeCalculation: b => b.length || 1, ttl: maxAgeMs() })
/** Remembers URLs that could not be fetched (404 etc.) for a short time (so they are not fetched on every draw). */
const missing = new LRUCache<string, true>({ max: 10000, ttl: 5 * 60 * 1000 })
const inFlight = new Map<string, Promise<Buffer | null>>()

const fileOf = (url: string): string => path.join(assetDir(), createHash("sha256").update(url).digest("hex"))

/** What is in the file. stale means maxAgeMs has passed since fetching (fetch again). */
const readFile = async (url: string): Promise<{ body: Buffer, stale: boolean } | null> => {
    const file = fileOf(url)
    const [body, stat] = await Promise.all([fsp.readFile(file).catch(() => null), fsp.stat(file).catch(() => null)])
    return body && stat ? { body, stale: Date.now() - stat.mtimeMs > maxAgeMs() } : null
}

const writeFile = async (url: string, body: Buffer): Promise<void> => {
    const file = fileOf(url)
    await fsp.mkdir(path.dirname(file), { recursive: true })
    // Do not let readers see a half-written file (write under another name, then rename)
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`
    await fsp.writeFile(tmp, body)
    await fsp.rename(tmp, file)
}

const download = async (url: string): Promise<Buffer | null> => {
    const target = fetchTargetOf(url)
    if (target.trusted) {
        // An internal origin the admin named explicitly in RENDER_ASSET_ORIGINS (the dev / compose remap) is fetched as is.
        // No timeout is applied (tiles are always rendered; fetch fails if it cannot connect)
        const res = await fetch(target.url)
        if (!res.ok) {
            if (res.status !== 404) { console.warn("[RENDER_ASSETS]", "fetch failed", res.status, url) }
            return null
        }
        return bodyOf(res)
    }
    // Even a public URL from a saved style goes through the check, because anyone can call the endpoint and arbitrary URLs must not be fetched.
    // Internal network, link-local and cloud metadata addresses are not fetched. Redirect targets get the same check, and DNS is pinned to prevent rebinding.
    try {
        const { res } = await SafeFetch(target.url, { policy: RENDER_ASSET_POLICY, signal: NEVER_ABORT })
        return await bodyOf(res)
    } catch (e) {
        // A 404 (e.g. no @2x sprite) is silent. Blocks (url_not_allowed) and other failures are logged (tiles can still be rendered without it)
        if (!(e instanceof SafeFetchError && e.code === "fetch_failed" && /^HTTP 404 /.test(e.message))) {
            console.warn("[RENDER_ASSETS]", "fetch blocked or failed", url, (e as Error)?.message)
        }
        return null
    }
}

/** Contents of a URL (memory, then file, then the original URL). Null if it cannot be fetched. */
const getAsset = (url: string): Promise<Buffer | null> => {
    const hot = memory.get(url)
    if (hot) { return Promise.resolve(hot) }
    if (missing.has(url)) { return Promise.resolve(null) }
    let flight = inFlight.get(url)
    if (!flight) {
        flight = (async () => {
            const cached = await readFile(url)
            if (cached && !cached.stale) { memory.set(url, cached.body); return cached.body }
            const fetched = await download(url).catch(e => {
                console.warn("[RENDER_ASSETS]", "fetch failed", url, (e as Error)?.message)
                return null
            })
            // If it cannot be fetched again, keep using the old copy (it is fetched again on next use)
            if (!fetched && cached) { return cached.body }
            if (!fetched) { missing.set(url, true); return null }
            memory.set(url, fetched)
            await _.swallow(() => writeFile(url, fetched))
            return fetched
        })()
        inFlight.set(url, flight)
        flight.finally(() => inFlight.delete(url)).catch(() => {})
    }
    return flight
}

// ---------------------------------------------------------------------------
// Whether a URL is written in a saved style (so arbitrary URLs cannot be fetched through the endpoints)

const allowed = new LRUCache<string, boolean>({ max: 1000, ttl: 60 * 1000 })

// Layer styles (map_configs) and map styles (map_styles)
const SAVED_STYLES = `(SELECT style FROM $T{map_configs} WHERE deleted_at IS NULL UNION ALL SELECT style FROM $T{map_styles}) s`

const ALLOWED_SQL = {
    glyphs: `SELECT 1 FROM ${SAVED_STYLES} WHERE style->>'glyphs' = $1 LIMIT 1`,
    // sprite is a string or an array of { id, url }
    sprite: `SELECT 1 FROM ${SAVED_STYLES} WHERE (
                 style->>'sprite' = $1
                 OR (jsonb_typeof(style->'sprite') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(style->'sprite') e WHERE e->>'url' = $1)))
             LIMIT 1`,
}

const isAllowed = async (kind: keyof typeof ALLOWED_SQL, url: string): Promise<boolean> => {
    const key = TenantCacheScopedKey(`${kind}:${url}`)
    const hit = allowed.get(key)
    if (!_.isUndefined(hit)) { return hit }
    const ok = !!await First(ALLOWED_SQL[kind], url)
    allowed.set(key, ok)
    return ok
}

// ---------------------------------------------------------------------------
// Endpoints (service/render.ts)

const assetOf = (body: Buffer | null, kind: keyof typeof CONTENT_TYPES): Asset | null => body && { body, contentType: CONTENT_TYPES[kind] }

/** fontstack is the font names MapLibre joins with commas (`Noto Sans Regular,Arial Unicode MS Regular`). The separating comma is kept when it is put into the original URL. */
const encodeFontstack = (fontstack: string): string => encodeURIComponent(fontstack).replace(/%2C/gi, ",")

/** `GET /render/glyphs/<key>/<fontstack>/<range>.pbf`. Null if it is not the glyphs of a saved style, or cannot be fetched. */
export const GetGlyphs = async (key: string, fontstack: string, range: string): Promise<Asset | null> => {
    const template = decodeKey(key)
    const m = /^(\d{1,5}-\d{1,5})\.pbf$/.exec(range)
    let stack: string
    try {
        stack = decodeURIComponent(fontstack)
    } catch {
        return null
    }
    if (!template || !m || !stack || !await isAllowed("glyphs", template)) { return null }
    return assetOf(await getAsset(template.replace("{fontstack}", encodeFontstack(stack)).replace("{range}", m[1])), "pbf")
}

/** `GET /render/sprite/<key>[@2x].json|png`. Null if it is not the sprite of a saved style, or cannot be fetched. */
export const GetSprite = async (file: string): Promise<Asset | null> => {
    const m = /^([A-Za-z0-9_-]+)((?:@2x)?\.(?:json|png))$/.exec(file)
    const base = m ? decodeKey(m[1]) : null
    if (!m || !base || !await isAllowed("sprite", base)) { return null }
    return assetOf(await getAsset(spriteFileUrl(base, m[2])), m[2].endsWith(".png") ? "png" : "json")
}

/** Appends `.json`, `@2x.png` etc. to a sprite URL (before the query if there is one). */
const spriteFileUrl = (base: string, suffix: string): string => {
    const q = base.indexOf("?")
    return q < 0 ? `${base}${suffix}` : `${base.slice(0, q)}${suffix}${base.slice(q)}`
}

// ---------------------------------------------------------------------------
// Rewriting the style handed to the worker, and prefetching

/** Rewrites glyphs and sprite of a style (absolute URLs only) to tile-server's endpoints. base is tile-server as seen from the worker (including the tenant segment). */
export const RewriteStyleAssets = (style: AnyObject, base: string): AnyObject => {
    const glyphs = isHttpUrl(style.glyphs) ? `${base}${GLYPHS_PATH}/${encodeKey(style.glyphs)}/{fontstack}/{range}.pbf` : style.glyphs
    const sprite = isHttpUrl(style.sprite)
        ? `${base}${SPRITE_PATH}/${encodeKey(style.sprite)}`
        : Array.isArray(style.sprite)
            ? style.sprite.map((s: AnyObject) => isHttpUrl(s?.url) ? { ...s, url: `${base}${SPRITE_PATH}/${encodeKey(s.url)}` } : s)
            : style.sprite
    return { ...style, ...(_.isUndefined(glyphs) ? {} : { glyphs }), ...(_.isUndefined(sprite) ? {} : { sprite }) }
}

/** Expressions that take only strings as arguments (to tell them from a font list). */
const EXPRESSION_STRING_OPS = ["get", "has", "var", "feature-state", "literal", "string", "to-string", "global-state"]

/** Font lists used by the symbol layers of a style (arrays of font names in text-font; literals inside expressions are picked up too). */
const fontstacksOf = (style: AnyObject): string[] => {
    const stacks = new Set<string>()
    const walk = (v: unknown): void => {
        if (!Array.isArray(v)) { return }
        // An array of only strings is a font list (expressions made only of strings, like ["get", "font"], are excluded)
        if (v.length > 0 && v.every(x => typeof x === "string") && !EXPRESSION_STRING_OPS.includes(v[0] as string)) {
            stacks.add(v.join(","))
            return
        }
        v.forEach(walk)
    }
    for (const layer of Array.isArray(style.layers) ? style.layers : []) {
        if (layer?.type === "symbol") { walk(layer.layout?.["text-font"]) }
    }
    return [...stacks]
}

const prefetching = new Set<string>()

/**
 * Fetches the fonts of a style (the whole range of the fonts it uses) and its sprites in the background. It does not make saving wait (failures are only logged).
 * The same URL is not fetched in parallel (no more prefetch of the same font is queued until the current one finishes).
 */
export const PrefetchStyleAssets = (style: AnyObject): void => {
    // Not fetched when rasters are not rendered (no RENDER_URL; RasterEnabled in raster.ts)
    if (!process.env.RENDER_URL) { return }
    const urls: string[] = []
    if (isHttpUrl(style.glyphs)) {
        for (const stack of fontstacksOf(style)) {
            const t = (style.glyphs as string).replace("{fontstack}", encodeFontstack(stack))
            urls.push(...GLYPH_RANGES.map(r => t.replace("{range}", r)))
        }
    }
    const sprites = isHttpUrl(style.sprite) ? [style.sprite] : Array.isArray(style.sprite) ? style.sprite.map((s: AnyObject) => s?.url).filter(isHttpUrl) : []
    for (const s of sprites) { urls.push(...SPRITE_SUFFIXES.map(suffix => spriteFileUrl(s, suffix))) }
    const todo = urls.filter(u => !prefetching.has(u) && !memory.has(u))
    if (_.isEmpty(todo)) { return }
    todo.forEach(u => prefetching.add(u))
    void (async () => {
        let failed = 0
        const queue = [...todo]
        await Promise.all(_.range(PREFETCH_CONCURRENCY).map(async () => {
            for (let url = queue.shift(); url; url = queue.shift()) {
                if (!await getAsset(url).catch(() => null)) { failed++ }
                prefetching.delete(url)
            }
        }))
        // Rendering works even if some cannot be fetched (e.g. no @2x sprite); only the text or images of that range are missing
        if (failed > 0) { console.warn("[RENDER_ASSETS]", `prefetch: ${failed} of ${todo.length} could not be fetched`) }
    })()
}
