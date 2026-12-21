import { AnyObject } from "kazamap-shared/types"
import _ from "ansuko"
import { Response } from "express"
// Builds the HTTP responses of the tile-server API: the shared { result, rows } success shape, the error shapes, and the Express sender.
// Handlers return ResponseData and ExpressResponse writes it out, so handlers stay free of Express details.

export interface CookieOptions {
    httpOnly?: boolean
    secure?: boolean
    sameSite?: "strict" | "lax" | "none" | boolean
    maxAge?: number
    path?: string
}

export interface ResponseData {
    statusCode?: number
    headers?: AnyObject<string | number | undefined>
    body?: unknown
    /** Cookies to send as Set-Cookie headers. */
    cookies?: Array<{ name: string; value: string; options?: CookieOptions }>
    /** Redirect target for the Location header. */
    redirectTo?: string
}

type ResponseSender = (response: ResponseData) => void
type Primitive = string | number | boolean
type JsonObject = AnyObject<unknown>

interface HttpErrorLike {
    message?: string
    response?: {
        data?: {
            message?: string
        }
    }
}

/**
 * Returns true when the given value is a non-null object.
 */
const isRecord = (value: unknown): value is AnyObject<unknown> =>
    typeof value === "object" && value !== null

/**
 * Returns true when the value is a JSON-like primitive.
 */
const isPrimitive = (value: unknown): value is Primitive =>
    _.isNumber(value) || _.isString(value) || _.isBoolean(value)

/**
 * Extracts a user-facing error message from an unknown error payload.
 * Supports native Error instances and common HTTP client error shapes.
 */
const extractErrorMessage = (error: unknown): string => {
    if (error instanceof Error) {
        return error.message ?? error.name ?? String(error)
    }

    if (isRecord(error)) {
        const e = error as HttpErrorLike
        return e.response?.data?.message ?? e.message ?? "Unknown error"
    }

    return String(error)
}

/**
 * Normalizes unknown input into a rows array expected by API responses.
 * Strings are parsed as JSON when possible, primitives are wrapped,
 * and empty objects are converted to an empty list.
 */
const normalizeRows = (data: unknown): unknown[] => {
    let rows: unknown = isRecord(data) && "rows" in data ? data.rows : data

    if (typeof data === "string") { rows = _.parseJSON(data) }
    if (Array.isArray(rows)) { return rows }
    if (isRecord(rows) && _.isEmpty(rows)) { return [] }
    if (isPrimitive(rows)) { return [{ value: rows }] }
    return _.castArray(rows)
}

/**
 * Creates a minimal response object with only status code and optional body message.
 */
export const ResponseStatusCode = (statusCode: number, message?: string) => ({
    statusCode,
    body: message
})

/**
 * Creates a standardized JSON error response.
 */
export const ResponseError = (
    error: unknown,
    statusCode: number = 500,
    other: JsonObject | null = null,
): ResponseData => {
    const message = extractErrorMessage(error)

    return {
        statusCode,
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ message, ...(other ?? {}) })
    }
}

/**
 * Creates a normalized JSON success response.
 *
 * Follows the shared `{ result, rows: [...] }` response convention.
 */
export const ResponseJson = (data: unknown, result: boolean = true): ResponseData => {
    const pResult = isRecord(data) && "result" in data
        ? _.valueOr(data.result, result)
        : result

    const pRows = normalizeRows(data)

    return {
        statusCode: 200,
        headers: {
            "Content-Type": "application/json",
        },
        body: {
            result: pResult,
            rows: pRows,
        },
    }
}

export interface ApiErrorParam {
    statusCode?: number
    position?: string
    reason?: string
    message?: string | AnyObject
    detail?: AnyObject
}

/**
 * Failure convention: `{ result: false, rows: [], position, reason, message }`.
 */
export const ResponseApiError = (params: ApiErrorParam): ResponseData => {
    return {
        statusCode: params.statusCode ?? 422,
        headers: {
            "Content-Type": "application/json",
        },
        body: {
            result: false,
            rows: [],
            ..._.omit(params, "statusCode"),
        }
    }
}

export const ResponseApiErrorPromise = (resp: ResponseSender, params: ApiErrorParam): void =>
    resp(ResponseApiError(params))

export const ExpressResponse = (res: Response, data: ResponseData) => {
    for (const { name, value, options } of data.cookies ?? []) {
        res.cookie(name, value, options || {})
    }
    if (data.redirectTo) {
        return res.redirect(302, data.redirectTo)
    }
    if (data.headers) {
        res.set(data.headers as AnyObject<string>)
    }
    res.status(data.statusCode ?? 200)
    res.send(data.body)
    res.end()
}
