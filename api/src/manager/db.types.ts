import type { QueryConfig, QueryResult as PgQueryResult, QueryResultRow, Client, PoolClient, QueryArrayConfig } from "pg"
import { Dayjs } from "dayjs"
import type { UserRole } from "kazamap-shared/types/auth"

export type QueryPagerConfig = {
    limit?: number
    offset?: number
    page?: never
    count?: never
    wheres?: string[]
    values?: any[]
} | {
    limit?: never
    offset?: never
    page?: number
    count?: number
    wheres?: string[]
    values?: any[]
}

export type QueryPagerResult<T = any> = {
    total: number
    count: number
    rows: T[] | null
    nextOffset?: number
}

export interface QueryOptions extends QueryConfig {
    rawResult?: boolean
    pager?: QueryPagerConfig | null
}

export type QueryResultByOptions<T extends QueryResultRow = QueryResultRow, O extends QueryOptions = QueryOptions> =
    O extends { rawResult: true }
        ? PgQueryResult<T> | null
        : O extends { pager: QueryPagerConfig }
            ? QueryPagerResult<T> | null
            : T[] | null

export type QueryResult<T extends QueryResultRow = QueryResultRow, O extends QueryOptions = QueryOptions> = QueryResultByOptions<T, O>

export type QueryFunction = {
    <T = any>(sql: string): Promise<T[] | null>
    <T = any>(sql: string, values: any[]): Promise<T[] | null>
    <T extends QueryResultRow = QueryResultRow>(sql: string, values: any[], options: QueryOptions & { rawResult: true }): Promise<PgQueryResult<T> | null>
    <T = any>(sql: string, options: QueryOptions & { pager: QueryPagerConfig }): Promise<QueryPagerResult<T> | null>
    <T = any>(sql: string, options: QueryOptions & { pager: QueryPagerConfig }, client: Client | PoolClient): Promise<QueryPagerResult<T> | null>
    <T = any>(sql: string, values: any[], options?: QueryConfig | QueryArrayConfig | QueryOptions): Promise<T[] | null>
    <T = any>(sql: string, values: any[], client: Client | PoolClient): Promise<T[] | null>
    <T = any>(sql: string, values: any[], options?: QueryConfig | QueryArrayConfig | QueryOptions & {pager: never, rawResult:never}, client?: Client | PoolClient): Promise<T[] | null>
    <T extends QueryResultRow = QueryResultRow>(sql: string, values: any[], options: QueryOptions, client: Client | PoolClient): Promise<QueryResult<T>>
    <T extends QueryResultRow = QueryResultRow>(sql: string, options: QueryOptions): Promise<QueryResult<T>>
    <T extends QueryResultRow = QueryResultRow>(sql: string, options: QueryOptions, client: Client | PoolClient): Promise<QueryResult<T>>
}

export type ParseArgsResult = [string | null, any[], QueryOptions | null, Client | PoolClient | null]

export interface UserLiveRow {
    id?: number
    uid?: string
    created_at?: Dayjs | string
    updated_at?: Dayjs | string
    /** User who wrote the first version (live; in the history table, the user who wrote that version). */
    created_user_uid?: string
    /** User who wrote the latest version (live only). */
    updated_user_uid?: string
    properties?: JSON
    display_name?: string
    email?: string
    provider?: string
    subject?: string
    pg_role?: string
    /** Roles the user may use. */
    pg_roles?: string[]
    role?: UserRole
    /** Time an admin disabled the user (null: not disabled). */
    disabled_at?: Dayjs | string | null
}

export interface UserRow {
    id?: number
    uid?: string
    created_at?: Dayjs | string
    deleted_at?: Dayjs | string
    created_user_uid?: string
    properties?: JSON
    name?: string
    display_name?: string
    email?: string
    provider?: string
    subject?: string
    pg_role?: string
    role?: UserRole
}
