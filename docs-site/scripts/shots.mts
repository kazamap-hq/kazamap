// Takes the guides' screenshots: npm run shots [-- --only name,name] [-- --keep]
//   1. stack.mts makes an empty database and starts the api, the tile-server and webui on their own ports (dev isn't touched)
//   2. seed.mts puts in the users and the data
//   3. every shot of list.mts, in every locale (en_US and the translations in src/groups.mjs) and theme, with the Chrome on this machine
//      (Playwright's channel "chrome": no browser download) → next to the guides: docs/guide/shots/<light|dark>/<name>.webp (English),
//      <the translation's folder>/shots/<light|dark>/<name>.webp (plugins/all_jp/ja_jp/guides/ja_JP/shots/… for Japanese)
// Without --only, images of names no longer in list.mts are removed. --keep leaves the stack running (Ctrl-C stops it).
// Don't run it with the golden tests at the same time on a small machine (both use dev's PostgreSQL; the Redis databases differ).
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { chromium, type BrowserContext, type CDPSession, type Page, type Request } from "playwright-core"
import { LOCALES } from "../src/groups.mjs"
import { SHOT_SCALE as SCALE, SHOT_SOURCE_LOCALE, SHOT_THEMES, ShotsDirOf } from "./collect.mts"
import { SHOTS, VIEWPORT, type Shot } from "./shots/list.mts"
import { Seed, type ShotUser } from "./shots/seed.mts"
import { StartStack, StopStack, WEBUI_ORIGIN, WORK_DIR } from "./shots/stack.mts"

const WEBP_QUALITY = 82

const { values: args } = parseArgs({ options: { only: { type: "string" }, keep: { type: "boolean" } } })
const only = args.only ? new Set(args.only.split(",").map(s => s.trim())) : null
if (only) {
    const unknown = [...only].filter(n => !SHOTS.some(s => s.name === n))
    if (unknown.length) { throw new Error(`not in shots/list.mts: ${unknown.join(", ")}`) }
}
const shots = SHOTS.filter(s => !only || only.has(s.name))
/** The guide locales and where their pictures go (a locale no pack has guides for is skipped) */
const locales = [SHOT_SOURCE_LOCALE, ...LOCALES.map(l => l.guide)].flatMap(locale => {
    const dir = ShotsDirOf(locale)
    if (!dir) { console.warn(`[shots] no guides folder for ${locale}; skipped`) }
    return dir ? [{ locale, dir }] : []
})

/** Before the app loads: the language and theme (as the user would pick them on My page), and the tutorial already seen */
const prefs = (locale: string, theme: string) => ({
    locale,
    color_mode: theme,
    "tutorial:v2": JSON.stringify({ intro: true, sections: ["data", "layers", "map", "sql"], off: true }),
})

/** No animations or blinking caret (the same picture on every run) */
const STILL_CSS = "*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; }"

/**
 * Waits until the screen stops changing: a map draws its tiles after the network goes quiet (the style, then the tiles), and nothing
 * outside tells when it is done. Two small pictures a second apart that are the same = done (at most SETTLE_MAX_MS)
 */
const SETTLE_INTERVAL_MS = 1000
const SETTLE_MAX_MS = 30_000
const settle = async (cdp: CDPSession) => {
    const until = Date.now() + SETTLE_MAX_MS
    const picture = async () => (await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, ...VIEWPORT, scale: 0.5 } })).data
    let last = await picture()
    while (Date.now() < until) {
        await new Promise(r => setTimeout(r, SETTLE_INTERVAL_MS))
        const now = await picture()
        if (now === last) { return }
        last = now
    }
    console.warn(`[shots] the screen kept changing for ${SETTLE_MAX_MS / 1000} s; taking it as it is`)
}

/**
 * Playwright's "networkidle", except for maplibre-gl's worker script. Since maplibre-gl 6 the worker is a module worker loaded from its URL
 * (webui/src/manager/maplibre_worker.ts), and Playwright reports the worker's own request for it without ever finishing it (the response
 * does arrive and the map draws), so "networkidle" never comes
 */
const NETWORK_QUIET_MS = 500
const NETWORK_QUIET_MAX_MS = 30_000
const IGNORED_REQUEST_RE = /\/maplibre-gl-worker\.mjs(\?|$)/
const trackRequests = (page: Page) => {
    const inflight = new Set<Request>()
    let changedAt = Date.now()
    const done = (r: Request) => { if (inflight.delete(r)) { changedAt = Date.now() } }
    page.on("request", r => { if (!IGNORED_REQUEST_RE.test(r.url())) { inflight.add(r); changedAt = Date.now() } })
    page.on("requestfinished", done)
    page.on("requestfailed", done)
    return async () => {
        const until = Date.now() + NETWORK_QUIET_MAX_MS
        while (inflight.size > 0 || Date.now() - changedAt < NETWORK_QUIET_MS) {
            if (Date.now() > until) { throw new Error(`the network didn't go quiet in ${NETWORK_QUIET_MAX_MS / 1000} s: ${[...inflight].map(r => r.url()).join(", ")}`) }
            await new Promise(r => setTimeout(r, 100))
        }
    }
}

const take = async (context: BrowserContext, shot: Shot, locale: string, file: string) => {
    const page = await context.newPage()
    if (shot.localOnly) { await page.route(url => url.origin !== WEBUI_ORIGIN, route => route.abort()) }
    const networkQuiet = trackRequests(page)
    try {
        await page.goto(`${WEBUI_ORIGIN}${shot.path}`, { waitUntil: "load" })
        await networkQuiet()
        await page.addStyleTag({ content: STILL_CSS })
        await page.locator(`[data-tour="${shot.ready}"]`).first().waitFor({ state: "visible", timeout: 60_000 })
        if (shot.act) { await shot.act(page, locale) }
        await networkQuiet()
        await page.evaluate(() => document.fonts.ready.then(() => undefined))
        const cdp = await context.newCDPSession(page)
        await settle(cdp)
        let clip = { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height }
        if (shot.target) {
            const box = await page.locator(`[data-tour="${shot.target}"]`).first().boundingBox()
            if (!box) { throw new Error(`${shot.name}: [data-tour="${shot.target}"] isn't on the screen`) }
            const pad = shot.padding ?? 8
            const x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad)
            clip = {
                x, y,
                width: Math.min(VIEWPORT.width, box.x + box.width + pad) - x,
                height: Math.min(VIEWPORT.height, box.y + box.height + pad) - y,
            }
        }
        // Playwright's screenshot has no WebP; Chrome's own does (no image library needed). It ignores the context's deviceScaleFactor,
        // so the clip's scale makes it twice as large (drawn at that size, not enlarged)
        const { data } = await cdp.send("Page.captureScreenshot", { format: "webp", quality: WEBP_QUALITY, clip: { ...clip, scale: SCALE }, captureBeyondViewport: false })
        mkdirSync(join(file, ".."), { recursive: true })
        writeFileSync(file, Buffer.from(data, "base64"))
    } catch (e) {
        // What the screen looked like, for finding out why
        await page.screenshot({ path: join(WORK_DIR, "logs", `failed-${shot.name}.png`) }).catch(() => {})
        throw e
    } finally {
        await page.close()
    }
}

const main = async () => {
    const { apiEnv } = await StartStack()
    const sessions = await Seed(apiEnv)
    writeFileSync(join(WORK_DIR, "sessions.json"), JSON.stringify(sessions, null, 2))

    const browser = await chromium.launch({ channel: "chrome", headless: true })
    try {
        for (const { locale, dir } of locales) {
            for (const theme of SHOT_THEMES) {
                const contexts = new Map<ShotUser, BrowserContext>()
                const contextOf = async (user: ShotUser) => {
                    if (!contexts.has(user)) {
                        const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: SCALE, colorScheme: theme, locale: locale.replace("_", "-"), timezoneId: "UTC" })
                        await context.addCookies([{ name: "kazamap_sid", value: sessions[user], url: WEBUI_ORIGIN }])
                        await context.addInitScript(p => { for (const [k, v] of Object.entries(p)) { localStorage.setItem(k, v) } }, prefs(locale, theme))
                        contexts.set(user, context)
                    }
                    return contexts.get(user)!
                }
                for (const shot of shots) {
                    const file = join(dir, theme, `${shot.name}.webp`)
                    await take(await contextOf(shot.user), shot, locale, file)
                    console.info(`[shots] ${locale}/${theme}/${shot.name}`)
                }
                for (const c of contexts.values()) { await c.close() }
            }
        }
    } finally {
        await browser.close()
    }

    if (!only) {
        const names = new Set(SHOTS.map(s => `${s.name}.webp`))
        for (const { locale, dir } of locales) {
            for (const theme of SHOT_THEMES) {
                let files: string[] = []
                try { files = readdirSync(join(dir, theme)) } catch { continue }
                for (const f of files.filter(f => !names.has(f))) {
                    rmSync(join(dir, theme, f))
                    console.info(`[shots] removed ${locale}/${theme}/${f} (not in shots/list.mts)`)
                }
            }
        }
    }

    if (args.keep) {
        console.info(`[shots] the stack is up at ${WEBUI_ORIGIN} (sessions in .shots/sessions.json); Ctrl-C stops it`)
        await new Promise(() => {})
    }
}

main().then(() => { StopStack(); process.exit(0) }, e => { console.error(e); StopStack(); process.exit(1) })
