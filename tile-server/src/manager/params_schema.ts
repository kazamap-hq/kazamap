/**
 * SECURITY (SQL): a layer's params_schema, the columns a guest can filter on in the tile URL. Values are bound, columns are an allow-list.
 * There is no layer that validates the text of the user's SQL: the boundary is the DB privileges and READ ONLY (user SQL is read-only).
 */
export interface ParamsSchemaEntry {
    column: string
    type: string
    operators: string[]
}
export type ParamsSchema = Record<string, ParamsSchemaEntry>
