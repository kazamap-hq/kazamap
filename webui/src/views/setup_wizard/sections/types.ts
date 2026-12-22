import type { LOCALES } from "@_src/locales/types"
import type { AnyObject } from "kazamap-shared/types"
import type { BuiltinRedisTarget, SetupHints } from "kazamap-shared/types/setup"
import type { HelpId } from "kazamap-shared/helpers/help_refs"
import type { ComponentType, ReactNode } from "react"

// Types of the setup section definitions and of the draft

/** Order of the sections. To add one, add its definition to SETUP_SECTIONS in sections/index.ts */
export const SECTION_IDS = ["db", "redis", "auth", "mail", "ai", "error_report", "tile_server", "region_map", "app"] as const
export type SectionId = (typeof SECTION_IDS)[number]

export interface SetupDraft {
    /** Values of GET /setup/builtins (the defaults). The reference for the difference and for "Reset to defaults". Not rewritten */
    base: Record<SectionId, AnyObject>
    /** Current values (what is sent to POST /setup). Held whole per section */
    values: Record<SectionId, AnyObject>
    /** Paths of secrets lost by a reload (the user enters them again). Whether they were entered again is judged from values */
    missingSecrets: Partial<Record<SectionId, string[]>>
    /** Paths of values the screen generated (automatic passwords, etc.). The completion screen shows them as "to note down" and does not let the user proceed until they confirm they noted them */
    generated: Partial<Record<SectionId, string[]>>
    /** The "I understand and use it anyway" checks that were ticked (codes of acknowledgements of the section definition). Also kept in sessionStorage */
    acknowledged: Partial<Record<SectionId, SetupAckCode[]>>
    /** Values the API knows (URLs to register with the IdP, etc.; hints of GET /setup/builtins). Not kept in sessionStorage */
    hints?: SetupHints
    /** Where the bundled Redis is (settings screen only; builtin_redis of GET /setup/current). In setup, base is the bundled one */
    builtinRedis?: BuiltinRedisTarget
}

/** Which screen it is used on. setup is the first setup; settings is the system settings (base is the saved value; the wording changes) */
export type SectionMode = "setup" | "settings"

export interface SectionFormProps {
    value: AnyObject
    /** Which screen it is used on (setup when omitted) */
    mode?: SectionMode
    base: AnyObject
    onChange: (patch: AnyObject) => void
    /** Current values including other sections (read only; the tile_server form looks at the API's db and app's tile_server_endpoint) */
    values: Record<SectionId, AnyObject>
    /** Overlays the values of another section (from the tile_server form to tile_server_endpoint of app; this is the only case where one value is touched from two sections) */
    onChangeOther: (s: SectionId, patch: AnyObject) => void
    /** Replaces a whole section (so switching the method does not carry over the previous method's values). Removing a key is also done here (YAML cannot hold undefined) */
    onReplace: (value: AnyObject) => void
    /** Opens another section (from the password card of auth to mail). Absent outside the customize screen */
    onOpenSection?: (s: SectionId) => void
    /** Tells the path when a value was generated (the completion screen asks the user to note it down) */
    onGenerated?: (path: string) => void
    /** Place to show the result of a connection test and the like. Used when it is shown outside the form (the header) */
    errors?: AnyObject<string>
    /** Values the API knows (the auth form shows the URLs to register with the IdP) */
    hints?: SetupHints
    /** Where the bundled Redis is (settings screen only). Absent when the API does not know one */
    builtinRedis?: BuiltinRedisTarget
    /**
     * What the form remembers within the screen (values before switching the method, etc.). The customize screen holds it per section and
     * it survives even when the form is remade by switching to another tab or YAML. It may be rewritten. It is not put in the draft (it may contain secrets, so it is not put in sessionStorage)
     */
    memory: AnyObject
    /** The "I understand and use it anyway" check (the one of formAcknowledgements of the section definition). Placed inside a warning the form relates to. Absent outside the customize screen */
    acknowledgement?: (code: SetupAckCode) => ReactNode
}

/** Warning shown on the review screen. The wording is views.setup.review.warnings */
export type SetupWarningCode = keyof LOCALES["views"]["setup"]["review"]["warnings"]
export interface SetupWarning {
    code: SetupWarningCode
    /** info only informs (e.g. what is not saved) */
    severity: "warning" | "info"
}

/** Items that need the "I understand and use it anyway" check before going to review (none of auth, and password without mail). The wording is views.setup.customize.acknowledgements */
export type SetupAckCode = keyof LOCALES["views"]["setup"]["customize"]["acknowledgements"]

/** Id of a row of "Choose by purpose". The wording is views.setup.welcome.entries (all is "View all settings", which the definitions do not hold) */
export type SetupEntryId = Exclude<keyof LOCALES["views"]["setup"]["welcome"]["entries"], "all">
export interface SetupEntry {
    id: SetupEntryId
    apply?: (value: AnyObject, base: AnyObject) => AnyObject
    /** Paths of values apply generates (when they change they become values to note down; the entry of strict mode generates the app user's password) */
    generated?: string[]
}

export interface SetupSectionDef {
    id: SectionId
    icon: ComponentType<{ fontSize?: "small" | "inherit" | "medium" | "large", color?: "inherit" | "primary" | "action" | "disabled" }>
    /** One-line summary for the list and the review screen (mode is the same as in SectionFormProps) */
    summary: (value: AnyObject, L: LOCALES["views"]["setup"], mode?: SectionMode) => string
    /** The form. Without it, YAML only (a section can be added before its form) */
    Form?: ComponentType<SectionFormProps>
    /** Paths of secret values (not put in sessionStorage; masked on the review screen and in exports). * is an array index or a key (sections/secrets.ts) */
    secrets?: string[]
    /** Warnings for the review screen (no authentication, using the admin user as the app user, etc.). values are the current values including other sections (ai looks at sql_mode of db) */
    warnings?: (value: AnyObject, base: AnyObject, values: Record<SectionId, AnyObject>) => SetupWarning[]
    /** Checks required before going to review (the customize screen shows them in both Form and YAML). values are the current values including other sections (auth looks at mail) */
    acknowledgements?: (value: AnyObject, values: Record<SectionId, AnyObject>) => SetupAckCode[]
    /** Of acknowledgements, those the form places inside its own warning (SectionFormProps.acknowledgement). In Form they are not shown at the top of the customize screen (in YAML they are) */
    formAcknowledgements?: SetupAckCode[]
    /**
     * Added below the section card of the review screen (db: the SQL run in strict mode and the missing GRANTs).
     * values are the current values including other sections
     */
    ReviewExtra?: ComponentType<{ value: AnyObject, values: Record<SectionId, AnyObject> }>
    /** Row of "Choose by purpose" on the choice screen. Choosing it opens this section and starts. apply sets the values to put at the entry (when not changed from the defaults) */
    entries?: SetupEntry[]
    /**
     * Items the user must choose in setup before going on (those with no default value; send of error_report). True when not chosen yet.
     * Not looked at on the settings screen (a missing saved value must not block saving other sections)
     */
    unanswered?: (value: AnyObject) => boolean
    /** Which screens show it. Reused by the settings screen */
    modes: SectionMode[]
    /**
     * The "?" of the heading. id is the place in the guide (shared/helpers/help_refs.ts) and text is its sentence (when absent, views.setup.sections.<id>.help).
     * On the settings screen, sectionHelp of the customize screen (when saving takes effect, a note about YAML comments, etc.) is added after it
     */
    help: { id: HelpId, text?: (L: LOCALES["views"]["setup"], mode?: SectionMode) => string }
}
