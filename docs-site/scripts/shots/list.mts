// The screenshots. A guide shows one with ![alt](shots/light/<name>.webp); scripts/shots.mts takes each in every locale and
// theme into the shots/ next to the guides (docs/guide/shots/<light|dark>/, <translation folder>/shots/<light|dark>/), and
// scripts/collect.mts puts it on the docs site.
// Point at parts of the screen with the tutorial's data-tour attribute (add one where a part has none; don't use class names or texts).
import type { Page } from "playwright-core"
import { CITY_FILES, CITY_ZIP, CityZip, PopulationExampleOf, type ShotUser } from "./seed.mts"
import { Sql, WEBUI_ORIGIN } from "./stack.mts"

export type Shot = {
    name: string
    /** Who is signed in (seed.mts) */
    user: ShotUser
    /** The webui path to open */
    path: string
    /** Wait for this part (a data-tour value) before taking it */
    ready: string
    /** The part to take (a data-tour value); without it, the whole window */
    target?: string
    /** Room around target, in CSS pixels */
    padding?: number
    /**
     * Refuse requests to other hosts (the basemap's tiles). For shots of a dialog, where the map behind isn't seen: the external tiles
     * sometimes never finish in the headless browser, and the page never goes quiet
     */
    localOnly?: boolean
    /** What to do on the screen before taking it (open a menu, type a word…). locale is the guide's (en_US, ja_JP) */
    act?: (page: Page, locale: string) => Promise<void>
}

/** The tables that dropping seed.mts's zip on the import screen makes (in public; they are dropped before each take) */
const CITY_DROP_TABLES = ["shops", "bus_stops", "notes"]

/**
 * Drops a file on the import screen and goes on to step 3 (Where it goes), where the import button is (step 1 → 2 → 3; a single file
 * skips 2). The tables of the last take are dropped first and the tables scanned, so that every take starts from new tables
 */
const dropToDestination = async (page: Page, file: { name: string, mimeType: string, buffer: Buffer }) => {
    await Sql(`DROP TABLE IF EXISTS ${CITY_DROP_TABLES.map(t => `public.${t}`).join(", ")}`)
    const scan = await page.request.post(`${WEBUI_ORIGIN}/api/tables/scan`)
    if (!scan.ok()) { throw new Error(`POST /tables/scan: ${scan.status()}`) }
    await page.locator(`[data-tour="import.drop.input"]`).setInputFiles(file)
    const submit = page.locator(`[data-tour="import.submit"]`)
    // Step 1 (pre-read) and 2 (files) end with Next, enabled once the step is ready. A single file goes from 1 to 3 by itself, so wait
    // for either the import button or an enabled Next (a disabled one may be on its way out)
    const next = page.locator(`[data-tour="import.step.next"]:enabled`)
    for (let i = 0; i < 4; i++) {
        await submit.or(next).first().waitFor({ state: "visible", timeout: 60_000 })
        if (await submit.isVisible()) { break }
        await next.click()
    }
    // The button is enabled once the sample of the output is read
    await page.locator(`[data-tour="import.submit"]:enabled`).waitFor({ state: "visible", timeout: 60_000 })
    return submit
}

const CITY_ZIP_FILE = () => ({ name: CITY_ZIP, mimeType: "application/zip", buffer: Buffer.from(CityZip()) })

/** Drops seed.mts's zip on the import screen and imports it as it is, up to the finished screen */
const importCityZip = async (page: Page) => {
    const submit = await dropToDestination(page, CITY_ZIP_FILE())
    await submit.click()
    // The finished screen: Save as a scenario can be pressed once every table is done
    await page.locator(`[data-tour="scenario.save"]:enabled`).waitFor({ state: "visible", timeout: 120_000 })
}

/** Opens seed.mts's sample table (weather stations, points) by its uid */
const openSampleTable = async (page: Page) => {
    const res = await page.request.get(`${WEBUI_ORIGIN}/api/tables`)
    const rows = ((await res.json()) as { rows?: { uid: string, table_schema: string, table_name: string }[] }).rows ?? []
    const table = rows.find(t => t.table_schema === "sample" && t.table_name === "weather_stations")
    if (!table) { throw new Error("sample.weather_stations isn't in GET /tables") }
    await page.goto(`${WEBUI_ORIGIN}/table/${table.uid}`)
    await page.locator(`[data-tour="table"]`).waitFor({ state: "visible" })
    await page.locator(`[data-tour="table.geom.edit"]`).first().waitFor({ state: "attached" })
}

/** The window the screenshots are taken in (CSS pixels; the images are twice as large, for high-density screens) */
export const VIEWPORT = { width: 1280, height: 800 }

/**
 * Opens the guide language's getting-started map from the map list, by the name the seed gave it (opening /map/<uid> directly showed
 * the list in the shots stack)
 */
const openPopulationMap = async (page: Page, locale: string) => {
    await page.locator(`[data-tour="map.row"]`, { hasText: PopulationExampleOf(locale).map }).click()
    await page.locator(`[data-tour="map.item.style"]`).first().waitFor({ state: "visible" })
}

export const SHOTS: Shot[] = [
    { name: "main-data", user: "admin", path: "/tables", ready: "rail" },
    { name: "rail", user: "admin", path: "/tables", ready: "rail", target: "rail", padding: 0 },
    // personal-settings §1: My account (the account menu → My account; opens on Display)
    {
        name: "my-account", user: "user", path: "/tables", ready: "rail", target: "my-page", padding: 0,
        act: async page => {
            await page.locator(`[data-tour="header.account"]`).click()
            await page.locator(`[data-tour="menu.my-account"]`).click()
            await page.locator(`[data-tour="my-page"]`).waitFor({ state: "visible" })
        },
    },
    // system-settings §1: the App section (the most-used one; Database would show the connection of the shots stack)
    { name: "system-settings", user: "admin", path: "/admin/settings?section=app", ready: "settings.nav" },
    // screen-tour §5: the account menu (the admin's, with Users and System settings)
    {
        name: "account-menu", user: "admin", path: "/tables", ready: "rail",
        act: async page => {
            await page.locator(`[data-tour="header.account"]`).click()
            await page.locator(`[data-tour="menu.my-account"]`).waitFor({ state: "visible" })
        },
    },
    // getting-started §2: Open data (the Data screen's button opens /import?entry=public), with the guide language's example chosen
    // (the list's rows by their value, not their text)
    {
        name: "import-public", user: "admin", path: "/import?entry=public", ready: "import.public.list",
        act: async (page, locale) => {
            const example = PopulationExampleOf(locale)
            await page.locator(`[data-tour="import.public.item"][data-value="${example.scenario}"]`).click()
            // The range (prefectures…): the field finds a value by its code too
            for (const [scope, values] of Object.entries(example.scopes)) {
                const input = page.locator(`[data-tour="import.public.scope.${scope}"] input`)
                for (const value of values) {
                    await input.fill(value)
                    await input.press("Enter")
                }
                await input.press("Escape")
                await input.blur()
            }
        },
    },
    // getting-started §4: the saved map with the countries coloured in steps by population, its style open
    {
        name: "map-steps", user: "admin", path: "/map", ready: "map.row",
        act: async (page, locale) => {
            await openPopulationMap(page, locale)
            await page.locator(`[data-tour="map.item.style"]`).first().click()
            // Away from the button (its tooltip would stay in the picture): the empty bottom of the rail
            await page.mouse.move(1, VIEWPORT.height - 1)
        },
    },
    // getting-started §6: the map's Share dialog (map menu → Share)
    {
        name: "map-share", user: "admin", path: "/map", ready: "map.row",
        act: async (page, locale) => {
            await openPopulationMap(page, locale)
            await page.locator(`[data-tour="map.more"]`).click()
            await page.locator(`[data-tour="menu.map-share"]`).click()
            await page.locator(`[role="dialog"]`).waitFor({ state: "visible" })
        },
    },
    // import-scenarios §6: the run of seed.mts's whole-zip schedule (My account → Schedules → View runs)
    {
        name: "schedule-run", user: "admin", path: "/tables", ready: "rail", target: "schedule.run", padding: 0, localOnly: true,
        act: async page => {
            await page.locator(`[data-tour="header.account"]`).click()
            await page.locator(`[data-tour="menu.my-account"]`).click()
            await page.locator(`[data-tour="my-page.section.schedules"]`).click()
            await page.locator(`[data-tour="my.schedule.runs"]`).first().click()
            await page.locator(`[data-tour="schedule.run"]`).waitFor({ state: "visible" })
            // The run's tables are listed once the run is read
            await page.locator(`[data-tour="schedule.run"] [role="progressbar"]`).waitFor({ state: "detached" }).catch(() => {})
        },
    },
    // import §2: the import screen's start (the drop area and the cards)
    { name: "import-entry", user: "admin", path: "/import", ready: "import.public", localOnly: true },
    // import §3.3: Where it goes for seed.mts's zip (files on the left, tables on the right)
    {
        name: "import-dest", user: "admin", path: "/import", ready: "import.public", localOnly: true,
        act: async page => { await dropToDestination(page, CITY_ZIP_FILE()) },
    },
    // import §3.3: Where it goes for a single CSV (the zip's bus stops)
    {
        name: "import-detail", user: "admin", path: "/import", ready: "import.public", localOnly: true,
        act: async page => {
            await dropToDestination(page, { name: "bus_stops.csv", mimeType: "text/csv", buffer: Buffer.from(CITY_FILES["bus_stops.csv"]) })
        },
    },
    // import §9: the finished screen of seed.mts's zip
    { name: "import-done", user: "admin", path: "/import", ready: "import.public", localOnly: true, act: async page => { await importCityZip(page) } },
    // tables §2: the sample table (map above, the Data tab below)
    { name: "table-view", user: "admin", path: "/tables", ready: "rail", act: openSampleTable },
    // tables §4.1: the shape editor on the sample table's first row
    {
        name: "geom-edit", user: "admin", path: "/tables", ready: "rail",
        act: async page => {
            await openSampleTable(page)
            await page.locator(`[data-tour="table.geom.edit"]`).first().click({ force: true })
            await page.locator(`[data-tour="geom-edit"]`).waitFor({ state: "visible" })
            await page.mouse.move(1, VIEWPORT.height - 1)
        },
    },
    // tables §6: New table (the Data pane's button)
    {
        name: "create-table", user: "admin", path: "/tables", ready: "rail", localOnly: true,
        act: async page => {
            await page.locator(`[data-tour="data.new_table"]`).click()
            await page.locator(`[role="dialog"]`).waitFor({ state: "visible" })
        },
    },
    // maps §3: the getting-started map, its list of layers on the left
    {
        name: "map-view", user: "admin", path: "/map", ready: "map.row",
        act: async (page, locale) => {
            await openPopulationMap(page, locale)
            await page.mouse.move(1, VIEWPORT.height - 1)
        },
    },
    // layers §2: the layer list with the getting-started layer open (its style on the right)
    {
        name: "layer-view", user: "admin", path: "/layers", ready: "layer.row",
        act: async (page, locale) => {
            await page.locator(`[data-tour="layer.row"]`, { hasText: PopulationExampleOf(locale).layer }).click()
            await page.waitForURL(/\/layer\//)
            await page.mouse.move(1, VIEWPORT.height - 1)
        },
    },
    // print-export §1: the print dialog of the getting-started map (Print / PDF, the defaults)
    {
        name: "map-print", user: "admin", path: "/map", ready: "map.row",
        act: async (page, locale) => {
            await openPopulationMap(page, locale)
            await page.locator(`[data-tour="map.print"]`).click()
            await page.locator(`[role="dialog"]`).waitFor({ state: "visible" })
            await page.mouse.move(1, VIEWPORT.height - 1)
        },
    },
    // print-export §4.2: Export data from the sample table (the grid's toolbar)
    {
        name: "data-export", user: "admin", path: "/tables", ready: "rail", localOnly: true,
        act: async page => {
            await openSampleTable(page)
            await page.locator(`[data-tour="table.export"]`).click()
            await page.locator(`[role="dialog"]`).waitFor({ state: "visible" })
        },
    },
    // sql §1: the getting-started table in the SQL screen, run (the default row limit cuts the Japanese example's 1 km squares). Signed in
    // as the user: the admin sees the warning that the stack's connection role is a superuser
    {
        name: "sql-view", user: "user", path: "/sql", ready: "sql.toolbar",
        act: async (page, locale) => {
            const example = PopulationExampleOf(locale)
            await page.locator(`[data-tour="sql.editor"]`).click()
            // At once, not key by key: the completion would take some of the keys
            await page.keyboard.insertText(`SELECT * FROM public.${example.table} ORDER BY ${example.column} DESC`)
            // Close the completion, and let the editor hand the text to the screen before running (else it runs the empty SQL)
            await page.keyboard.press("Escape")
            await page.waitForTimeout(500)
            const ran = page.waitForResponse(r => new URL(r.url()).pathname === "/api/queries/run" && r.request().method() === "POST")
            await page.keyboard.press("ControlOrMeta+Enter")
            await ran
            // The completion opens again with the run
            await page.keyboard.press("Escape")
            await page.mouse.move(1, VIEWPORT.height - 1)
        },
    },
    // ai-chat §3: the chat opened from the header, a question typed (not sent: the shots stack's key is a dummy)
    {
        name: "ai-chat", user: "admin", path: "/tables", ready: "rail",
        act: async (page, locale) => {
            await page.locator(`[data-tour="header.ai"]`).click()
            await page.locator(`[data-tour="ai.input"]`).fill(locale === "ja_JP"
                ? "東京都の人口のテーブルで、人口がいちばん多いマス目はどこですか？"
                : "Which country has the largest population in the countries table?")
            await page.mouse.move(1, VIEWPORT.height - 1)
        },
    },
    // import-scenarios §2: Save as a scenario on the finished screen of a zip, What to save = Everything (the default)
    {
        name: "scenario-save-whole", user: "admin", path: "/import", ready: "import.public", target: "scenario.save.dialog", padding: 0, localOnly: true,
        act: async page => {
            await importCityZip(page)
            await page.locator(`[data-tour="scenario.save"]`).click()
            await page.locator(`[data-tour="scenario.save.dialog"]`).waitFor({ state: "visible" })
        },
    },
]
