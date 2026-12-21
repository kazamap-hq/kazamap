import { CurrentTexts } from "./keys"

// Punctuation (list separator, note parentheses, label and value, bullet, range), taken from punct in the language file of the language now shown
// (Japanese "a・b", "x（note）", "label：value"; English "a, b", "x (note)", "label: value").
// Read through CurrentTexts, not React context, so functions that build sentences outside components can call it (switching language re-renders the screen)

const punct = () => CurrentTexts().punct

/** Separator between listed names ("a・b", "a, b") */
export const ListSeparator = () => punct().list
/** Joins names into a list */
export const JoinList = (items: readonly string[]) => items.join(punct().list)
/** Note parentheses (the " (note)" of "x (note)", including any space before it) */
export const Paren = (text: string | number) => punct().paren.replace("{text}", String(text))
/** Separator between a label and its value (the ": " of "label: value") */
export const LabelSeparator = () => punct().label
/** Label and value ("label: value") */
export const Labeled = (label: string, text: string | number) => `${label}${punct().label}${text}`
/** Bullet ("・", "• ") */
export const Bullet = () => punct().bullet
/** Between the ends of a range ("a〜b", "a–b") */
export const RangeSeparator = () => punct().range
