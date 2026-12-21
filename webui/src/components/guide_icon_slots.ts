import * as Icon from "@_resources/icons"

// Turns :icon-name: in guide Markdown into screen icons (rendered onto <span data-icon="name">:icon-name:</span> made by markdown.ts).
// Names are the same as in the note at the top of the guides (docs/guide and the pack translations). Unknown names are left as the text :icon-name:.

/** Icons used in the guides (the same ones used in the same places on screen). */
const GUIDE_ICONS: Record<string, Icon.IconComponent> = {
    // How to read the screen (screen-tour): the left rail (RAIL in views/main/index.tsx) and the top bar
    data: Icon.Table,
    layers: Icon.Layer,
    map: Icon.Map,
    sql: Icon.Code,
    chat: Icon.Chat,
    jobs: Icon.Jobs,
    // My account (personal-settings)
    person: Icon.Account,
    display: Icon.DisplaySettings,
    imports: Icon.Import,
    schedules: Icon.ScheduledRun,
    exports: Icon.Export,
    "api-key": Icon.ApiKey,
    ai: Icon.AI,
    security: Icon.Security,
    // System settings (system-settings)
    db: Icon.Database,
    redis: Icon.Redis,
    auth: Icon.Auth,
    mail: Icon.Mail,
    "error-report": Icon.ErrorReport,
    region: Icon.Region,
    app: Icon.AppSettings,
    "tile-server": Icon.TileServer,
    info: Icon.Info,
    "error-log": Icon.ErrorLog,
}

export type IconSlot = { el: HTMLElement, GuideIcon: Icon.IconComponent }

/** span[data-icon] with a known icon name inside root (their :icon-name: text is cleared) */
export const GuideIconSlotsIn = (root: HTMLElement | null): IconSlot[] => {
    const found = Array.from(root?.querySelectorAll<HTMLElement>("span[data-icon]") ?? []).flatMap(el => {
        const name = el.dataset.icon ?? ""
        return Object.hasOwn(GUIDE_ICONS, name) ? [{ el, GuideIcon: GUIDE_ICONS[name] }] : []
    })
    found.forEach(({ el }) => { el.textContent = "" })
    return found
}

