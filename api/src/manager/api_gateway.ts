import { GetObjectCommand, GetObjectCommandOutput, S3Client } from "@aws-sdk/client-s3"
import { AnyObject } from "kazamap-shared/types"
import _ from "ansuko"
import { Response } from "express"

// HTTP response shapes shared by all endpoints and the conversion to Express responses.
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
    isBase64Encoded?: boolean
    pipe?: GetObjectCommandOutput["Body"]
    /** Cookies to send as Set-Cookie headers. */
    cookies?: Array<{ name: string; value: string; options?: CookieOptions }>
    /** Redirect target for the Location header. */
    redirectTo?: string
}

type ResponseSender = (response:ResponseData) => void
type Primitive = string | number | boolean
type JsonObject = AnyObject<unknown>

interface HttpErrorLike {
    message?: string
    response?: {
        data?: {
            message?: string
        }
    }
    $metadata?: {
        httpStatusCode?: number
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
 * Reads an HTTP status code from known SDK/client error metadata.
 */
const getStatusCodeFromError = (error: unknown): number | undefined => {
    if (!isRecord(error)) { return undefined }
    const e = error as HttpErrorLike
    return e.$metadata?.httpStatusCode
}

/**
 * Creates a minimal response object with only status code and optional body message.
 *
 * @param statusCode HTTP status code.
 * @param message Optional plain-text message.
 */
export const ResponseStatusCode = (statusCode: number, message?: string) => ({
    statusCode,
    body: message
})

/**
 * Creates a standardized JSON error response.
 *
 * @param error Unknown error source.
 * @param statusCode HTTP status code. Defaults to 500.
 * @param other Optional additional properties merged into the JSON payload.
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
 * @param data Source payload. Supports plain values, arrays, objects, and JSON strings.
 * @param result Result flag in the response body.
 * @param rawBody When true, body is serialized immediately with `{ result, rows: data }`.
 */
export const ResponseJson = (data: unknown, result: boolean = true, rawBody = false):ResponseData => {
    if (rawBody) {
        return {
            statusCode: 200,
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({result, rows: data})
        }
    }
    const pResult = isRecord(data) && "result" in data
        ? _.valueOr(data.result, result)
        : result

    if (isRecord(data) && _.has(data, "rows") && _.has(data, "rowCount")) {
        return {
            statusCode: 200,
            headers: {
                "Content-Type": "application/json",
            },
            body: {
                result: pResult,
                ...data,
            }
        }
    }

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

/**
 * Creates a base64-encoded binary response.
 *
 * @param data Binary payload.
 * @param contentType MIME type for the payload.
 */
export const ResponseBinary = (data: Uint8Array | Buffer, contentType:string): ResponseData => {
    const b = data.toString("base64")
    if (!data || !b) {
        return {
            statusCode: 204,
        }
    }
    return {
        statusCode: 200,
        headers: {
            "Content-Type": contentType
        },
        body: b,
        isBase64Encoded: true,
    }
}

/**
 * Creates a Mapbox Vector Tile response.
 */
export const ResponseMVT = (data: Uint8Array | Buffer): ResponseData =>
    ResponseBinary(data, "application/x-protobuf")

/**
 * Creates a PNG response or 404 when the payload is empty.
 */
export const ResponsePng = (data: Uint8Array | Buffer): ResponseData =>
    _.isEmpty(data) ? ResponseStatusCode(404) : ResponseBinary(data, "image/png")

/**
 * Retrieves an object from S3 and returns stream metadata for downstream HTTP handling.
 *
 * @param Bucket S3 bucket name.
 * @param Key S3 object key.
 * @param Range Optional HTTP range header value.
 * @param client Optional preconfigured S3 client.
 */
export const ResponseS3Stream = async (
    Bucket: string,
    Key: string,
    Range?: string,
    client?: S3Client,
): Promise<ResponseData> => {
    try {
        if (!client) {
            const accessKeyId = process.env.AWS_S3_ACCESS_KEY_ID
            const secretAccessKey = process.env.AWS_S3_SECRET_ACCESS_KEY
            const config: any = {
                region: process.env.AWS_S3_REGION ?? "ap-northeast-1",
            }
            if (accessKeyId && secretAccessKey) {
                config.credentials = { accessKeyId, secretAccessKey }
            }
            client = new S3Client(config)
        }

        const cmd = new GetObjectCommand({
            Bucket, Key, Range,
        })

        const obj = await client.send(cmd)

        return {
            statusCode: obj.ContentRange ? 206 : 200,
            headers: {
                "Content-Type": obj.ContentType,
                "Content-Length": obj.ContentLength,
                "ETag": obj.ETag,
                "Content-Range": obj.ContentRange,
                "AcceptRanges": obj.AcceptRanges,
            },
            pipe: obj.Body,
        }
    } catch (e) {
        const statusCode = getStatusCodeFromError(e)
        if (statusCode !== undefined && [404, 304].includes(statusCode)) {
            return ResponseStatusCode(statusCode)
        }
        return ResponseError(e)
    }
}

/**
 * Promise helper that sends a standardized error response through a callback.
 */
export const ResponseErrorPromise = (
    resp: ResponseSender,
    message: unknown,
    statusCode: number,
    other: JsonObject | null = null,
): void =>
    resp(ResponseError(message, statusCode, other))

/**
 * Promise helper that sends a normalized JSON response through a callback.
 */
export const ResponseJsonPromise = (resp: ResponseSender, data: unknown, result: boolean = true, rawBody = false):void =>
    resp(ResponseJson(data, result, rawBody))

/**
 * Promise helper that sends a base64-encoded binary response through a callback.
 */
export const ResponseBinaryPromise = (
    resp: ResponseSender,
    data: Uint8Array | Buffer,
    contentType: string = "application/octet-stream",
): void =>
    resp(ResponseBinary(data, contentType))

/**
 * Promise helper that fetches an S3 object response and forwards it to a callback.
 */
export const ResponseS3StreamPromise = (resp: ResponseSender, Bucket: string, Key: string, Range?: any, client?: S3Client): void => {
    ResponseS3Stream(Bucket, Key, Range, client)
        .then(resp)
}

export interface ApiErrorParam {
    position?: string
    reason?: string
    message?: string | AnyObject
    /** Extra information for reason (the conflicting row, the position of a failed statement, etc.). */
    detail?: unknown
}

export const ResponseApiError = (params: ApiErrorParam):ResponseData => {
    return {
        headers: {
            "Content-Type": "application/json",
        },
        body: {
            result: false,
            rows: [],
            ...params,
        }
    }
}

export const ResponseApiErrorPromise = (resp: ResponseSender, params: ApiErrorParam): void =>
    resp(ResponseApiError(params))

/**
 * Builds a 302 redirect response.
 * Pass cookies to also issue Set-Cookie headers.
 */
export const ResponseRedirect = (
    location: string,
    cookies?: ResponseData["cookies"],
): ResponseData => ({
    redirectTo: location,
    cookies,
})

/**
 * Adds arbitrary Set-Cookie headers to a JSON response.
 */
export const ResponseWithCookies = (
    data: unknown,
    cookies: ResponseData["cookies"],
): ResponseData => ({
    ...ResponseJson(data),
    cookies,
})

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
    if (data.isBase64Encoded) {
        res.send(Buffer.from(data.body as ArrayBuffer))
    } else {
        res.send(data.body)
    }
    res.end()
}
