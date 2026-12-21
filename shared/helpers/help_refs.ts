import type { GuideRef } from "./guide_refs"

// Help ("?") ids for settings items -> guide location ("<guide id>#<section number>", same form as guide_refs.ts).
// An id is the unit of "where in the guide to open"; items pointing at the same section may share an id.
// The help text is help.texts.<id> in the web UI locales (both languages) or text passed by the caller (settings screen items pass the existing text from views/setup as is).
// Items whose location is null show only the text. When changing a section here, check the guide heading too (the golden test guide_refs checks that the sections exist)

/** Help id -> guide location */
export const HELP_REFS = {
    // My account "Display" (personal-settings section 2)
    "display.start_view": "personal-settings#2.2",
    "display.map_click": "personal-settings#2.3",
    "display.main_region": "personal-settings#2.4",
    "display.hints": "personal-settings#2.5",
    // My account section headings (personal-settings sections 2-8)
    "my.display": "personal-settings#2",
    "my.imports": "personal-settings#3",
    "my.schedules": "personal-settings#4",
    "my.exports": "personal-settings#5",
    "my.api_keys": "personal-settings#6",
    // My account "Connected AIs" (personal-settings has no section for it; opens connection management in the mcp guide)
    "my.mcp": "mcp#2.4",
    "my.ai_keys": "personal-settings#7",
    "my.security": "personal-settings#8",
    // System settings and setup sections (system-settings; the setup customization screen uses the same form, so it opens the same sections)
    "settings.db": "system-settings#2",
    "settings.db_external": "existing-db#1",
    // Operation mode (simple/strict)
    "settings.db_strict": "existing-db#3.3",
    "settings.redis": "system-settings#3",
    "settings.auth": "system-settings#4",
    "settings.mail": "system-settings#5",
    "settings.ai": "system-settings#6",
    "settings.ai_org_key": "system-settings#6.1",
    "settings.ai_user_key": "system-settings#6.2",
    "settings.ai_draft": "system-settings#6.3",
    // Connections from AI clients (ai.mcp_oauth; the admin section of the mcp guide)
    "settings.ai_mcp_oauth": "mcp#6",
    "settings.error_report": "system-settings#7",
    "settings.region_map": "system-settings#8",
    "settings.regions": "system-settings#8.1",
    "settings.map": "system-settings#8.2",
    "settings.geocode_places": "system-settings#8.3",
    "settings.map_raster_url": "system-settings#8.4",
    "settings.app": "system-settings#9",
    "settings.public_url": "system-settings#9.1",
    "settings.cors": "system-settings#9.2",
    "settings.sql": "system-settings#9.3",
    "settings.export": "system-settings#9.4",
    "settings.public_link": "system-settings#9.5",
    "settings.api_key": "system-settings#9.6",
    "settings.info": "system-settings#10",
    "settings.error_records": "system-settings#11",
    // Tile server (setup only; a separate DB is section 3.2 of the existing-db guide)
    "settings.tile_server": null,
    "settings.tile_server_external": "existing-db#3.2",
} as const satisfies Record<string, GuideRef | null>

export type HelpId = keyof typeof HELP_REFS
