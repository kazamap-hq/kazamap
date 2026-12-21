// Tabs under the table view. The selected tab is ?tab= in the URL.
// Used by routes.tsx (validating search) and the table view.
// history is for the _live view of an append table and shown only when versions can be read. ?key= is the entity (kz_uid) open in that tab
export const TABLE_TABS = ["data", "query", "history", "info"] as const
export type TableTab = (typeof TABLE_TABS)[number]
/** Maximum length of ?key= (kz_uid; unknown shapes are dropped) */
export const TABLE_HISTORY_KEY_MAX = 64
/**
 * Maximum length of the row (?edit=, the row key) and column (?col=) open in the shape editing screen. A row key is a JSON array of PK values,
 * so it grows for composite keys and long string keys, but is kept to what fits in a URL (a longer one is not put in the URL, so the screen cannot be opened: dropped as an unknown shape).
 * A column name is limited by PG's identifier limit (63 bytes)
 */
export const TABLE_GEOM_EDIT_KEY_MAX = 1024
export const TABLE_GEOM_EDIT_COLUMN_MAX = 63
