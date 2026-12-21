// Shape of the UI texts (web UI): the type for a pack's translations.
//
// The shape comes from the core's English (webui/src/locales/en_US). Only the type is read (erased at run time, so this contract
// still has no dependencies). A pack writes part of this shape in webui/locales/<locale>/index.ts, using only strings
// (and arrays where the core uses arrays):
//
//   import type { DeepPartial, UiTexts } from "kazamap-plugin-api"
//   const LOCALE_XX = { views: { ... } } satisfies DeepPartial<UiTexts>
//   export default LOCALE_XX
//
// Split files are also part of the same shape (for example `satisfies DeepPartial<UiTexts["views"]["main"]["import"]>`) and are read
// with a default import from within the same locale directory (`import MAIN from "./views/main"`).
// Missing keys are shown in English. The missing/extra key lists and the "objects of strings only" check are in plugin-api/check.ts.
// Texts and text direction of the components (MUI, grid, draw) are chosen by the core's language table (webui/src/locales/parts.ts), so they are not here
import type LOCALE_EN_US from "../webui/src/locales/en_US/index"

/** All UI texts (same shape as the core's English) */
export type UiTexts = typeof LOCALE_EN_US

/** A part only (a pack's translation). Arrays are replaced as a whole */
export type DeepPartial<T> = T extends string | readonly unknown[]
    ? T
    : { [K in keyof T]?: DeepPartial<T[K]> }
