// Fonts added at runtime. The API validates a zip of pbf files given by an admin and puts it on the volume (font_store);
// the web UI's nginx serves /fonts/<fontstack>/<range>.pbf from the volume before the files in the image.
// Volume layout: <volume>/<fontstack>/<range>.pbf and LICENSE.txt; which font owns which fontstacks is recorded in <volume>/.installed/<id>.json (the manifest).
// Files placed by hand (for example in a closed network) use the same layout. The manifest shape is InstalledFontManifest.

import type { FontDefinition } from "../plugin/types"

/** Id of an added font (becomes the manifest file name; lowercase letters, digits, _). If kazamap-font.json in the zip has none, the API uses custom_<first 8 hex digits of the sha256>. */
export const INSTALLED_FONT_ID_RE = /^[a-z0-9][a-z0-9_]{0,63}$/

/** Limits on the size and contents of the zip (the same values as webui/fonts/unzip_pbf.sh, applied to one fontstack; the fontstack count and total are runtime-only limits) */
export const FONT_PACK_LIMITS = {
    /** The zip itself */
    zipBytes: 512 * 1024 * 1024,
    /** Number of entries in the zip (16 fontstacks x 256 pbf = 4,096, plus room for licenses, directories and macOS junk) */
    zipEntries: 10_000,
    /** Number of fontstacks in one zip (weight variants) */
    fontstacks: 16,
    /** Number of pbf files in one fontstack (the Unicode BMP is 256 ranges) */
    pbfPerFontstack: 256,
    /** One pbf after extraction */
    pbfBytes: 4 * 1024 * 1024,
    /** Total of one fontstack after extraction */
    fontstackBytes: 128 * 1024 * 1024,
    /** One full license text */
    licenseBytes: 1024 * 1024,
    /** kazamap-font.json */
    manifestBytes: 64 * 1024,
} as const

/**
 * Optional info inside the zip (kazamap-font.json at the zip root). If present, the id, display name, fontstack order and license are taken from it.
 * Otherwise: id is custom_<first 8 hex digits of the sha256>, the display name is the input given on upload or the name of the first fontstack,
 * and the order puts a name containing Regular first.
 */
export interface FontPackInfo {
    id?: string
    /** Display name (a string, or locale key to name) */
    label?: string | Record<string, string>
    /** Fontstacks to install and their order (the first is the default). Only those in the zip. Fontstacks not listed are not installed. */
    fonts?: string[]
    /** License (such as an SPDX identifier; display only) */
    license?: string
    /** Font version (display only) */
    version?: string
}

/** Manifest (<volume>/.installed/<id>.json) */
export interface InstalledFontManifest extends FontDefinition {
    /** sha256 of the zip when installed */
    sha256: string
    /** Total size of the fontstack directories (bytes) */
    bytes: number
    license: string | null
    version: string | null
    /** Install time (ISO 8601) */
    installed_at: string
    /** User who installed it (uid in users; null for fonts placed by hand) */
    installed_by: string | null
}

/** One row of the font list. image: included in the image (cannot be removed). added: added at runtime (volume). */
export interface FontListItem {
    id: string
    label: Record<string, string>
    fonts: string[]
    origin: "image" | "added"
    /** Added fonts only */
    bytes: number | null
    license: string | null
    version: string | null
    installed_at: string | null
}

/** GET /system/fonts (admin only). added_available is whether the volume is usable (fonts cannot be added if it is not writable). */
export interface GetFontsResult {
    fonts: FontListItem[]
    added_available: boolean
}

/** Failure reasons of POST /system/fonts (400; message has the details) */
export const FONT_INSTALL_ERRORS = [
    /** Not a zip, broken, or encrypted */
    "invalid_zip",
    /** A size or count limit was exceeded */
    "too_large",
    /** A disallowed entry name (anything but <fontstack>/<number>-<number>.pbf, licenses and kazamap-font.json; includes zip slip) */
    "unexpected_entry",
    /** No fontstack, or no 0-255.pbf */
    "no_fontstack",
    /** The shape of kazamap-font.json is wrong */
    "invalid_info",
    /** The same id or fontstack exists in the image or in another added font */
    "conflict",
    /** No volume, or it is not writable */
    "store_unavailable",
] as const
export type FontInstallError = (typeof FONT_INSTALL_ERRORS)[number]

// ------------------------------------------------------------------ Fonts given during first-time setup
// When a zip is chosen on the setup screen, POST /setup/fonts stores it temporarily in .tmp of the storage (not validated yet) and returns a token.
// If tokens are listed in fonts of the POST /setup body, the fonts are installed after the settings are written, and the results are streamed as event: fonts
// (a font failure does not stop the setup). If the setup fails or is aborted, the temporary files are removed. Both endpoints are open only before setup (while unconfigured).

/** Token returned by POST /setup/fonts for a temporary upload (16 bytes in hex) */
export const SETUP_FONT_TOKEN_RE = /^[0-9a-f]{32}$/

/** Maximum number of entries in fonts of POST /setup */
export const SETUP_FONTS_MAX = 16

/** GET /setup/fonts (only while unconfigured). available is whether the storage is writable (the field is not shown if not). */
export interface GetSetupFontsResult {
    available: boolean
}

/** Result of POST /setup/fonts */
export interface PostSetupFontResult {
    token: string
    bytes: number
}

/** One entry of fonts in the POST /setup body. label is the display name given on upload (same as ?label= of POST /system/fonts). */
export interface SetupFontUpload {
    token: string
    label?: string
}

/** One item of event: fonts (SSE of POST /setup, once before done). A failure has reason (FONT_INSTALL_ERRORS, or not_found when the temporary upload is missing) and message. */
export interface SetupFontResult {
    token: string
    id: string | null
    fonts: string[]
    reason: FontInstallError | "not_found" | null
    message: string | null
}
