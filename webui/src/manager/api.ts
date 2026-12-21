/* eslint-disable @typescript-eslint/no-explicit-any */
import { EVENT_API_ERROR_PREFIX } from "@_src/conts"
import _ from "ansuko"
import axios, { type AxiosError, type AxiosRequestConfig, type AxiosResponse } from "axios"
import { useCallback, useMemo } from "react"
import {eve} from "react-eve-hook"
import { BUILD_ID_HEADER, IsBuildCompatible } from "kazamap-shared/helpers/build_id"

// API client hook: wraps axios with cookie-session auth, the response envelope (rows), API error events and the build mismatch check.

interface ApiConfig<R extends boolean = false> {
    responseRaw?: R
}

interface TileConfig {
    style: any
}

/** API response body (the api's ResponseJson / ResponseApiError). T is the type of one row in rows. */
interface ApiEnvelope<T> {
    result: boolean
    rows?: T[]
    position?: string
    reason?: string
    message?: string
}

type ReqReturn<T, R extends boolean> = R extends true ? AxiosResponse<T> : T[]

/** API base URL (nginx and the vite proxy forward it to the api) */
export const API_BASE_URL = "/api"

/** Build id of this web UI (baked in by vite.config.ts at build time; empty in dev) */
export const WEBUI_BUILD_ID = import.meta.env.VITE_KAZAMAP_BUILD_ID as string

/** The api build does not match this web UI. The payload is the api build id. components/build_mismatch.tsx prompts a reload. */
export const EVENT_BUILD_MISMATCH = "BUILD_MISMATCH"

/** Compares with the api build in the response header (notifies when major or minor differs; notifies only once). */
let buildMismatchNotified = false
const checkBuildId = (res: AxiosResponse | undefined) => {
    if (buildMismatchNotified || !res) { return }
    const apiBuild = res.headers?.[BUILD_ID_HEADER.toLowerCase()] as string | undefined
    if (IsBuildCompatible(WEBUI_BUILD_ID, apiBuild)) { return }
    buildMismatchNotified = true
    eve(EVENT_BUILD_MISMATCH, apiBuild)
}

/**
 * Returns the API helpers: Req and Get/Post/Put/Delete (rows), *Rows, *First, *One variants and GetQueryTileUrl.
 * Rows variants return the rows array; First returns the first row; One returns the first value of the first row.
 */
const UseApiManager = () => {


    const Req = useCallback(async <T = any, R extends boolean = false>(method:"get"|"post"|"put"|"delete", path:string, options?:AxiosRequestConfig & ApiConfig<R>):Promise<ReqReturn<T, R>> => {
        // Every auth method uses a cookie session (Firebase also exchanges its ID token for a session).

        let res: AxiosResponse<T>
        try {
            res = await axios({
                method,
                baseURL: API_BASE_URL,
                url: path,
                withCredentials: true,
                ...options
            })
        } catch (e) {
            // axios rejects on non-2xx. If the error body contains position/reason, fire the API_ERROR event
            // as on the success path and then rethrow (so the front end can catch e.g. the SETUP_GATEWAY 503 before setup).
            checkBuildId((e as AxiosError)?.response)
            const errData = (e as AxiosError)?.response?.data as any
            if (errData?.position && errData?.reason) {
                eve(`${EVENT_API_ERROR_PREFIX}_${errData.position}`, errData)
            }
            throw e
        }

        checkBuildId(res)

        if (options?.responseRaw) {
            return res as ReqReturn<T, R>
        }

        // Unless responseRaw, the body is the envelope (T of res is the type of one row in rows)
        const data = res.data as ApiEnvelope<T> | undefined
        if (!data) {
            throw new Error("Invalid Api Response")
        }
        if (!data.result) {
            console.log(data)
            if (data.position && data.reason) {
                eve(`${EVENT_API_ERROR_PREFIX}_${data.position}`, data)
            }
            throw new Error(`API Failed ${data.message}`)
        }

        return (data.rows ?? []) as ReqReturn<T, R>
    }, [])

    const Get = useCallback(<T = any, R extends boolean = false>(path: string, params?: AxiosRequestConfig["params"], options?: AxiosRequestConfig & ApiConfig<R>) =>
        Req<T, R>("get", path, { params, ...options }), [Req])

    const Post = useCallback(<T = any, R extends boolean = false>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig<R>) =>
        Req<T, R>("post", path, { data, ...options }), [Req])

    const Put = useCallback(<T = any, R extends boolean = false>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig<R>) =>
        Req<T, R>("put", path, { data, ...options }), [Req])

    const Delete = useCallback(<T = any, R extends boolean = false>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig<R>) =>
        Req<T, R>("delete", path, { data, ...options }), [Req])

    const GetRows = useCallback(<T = any,>(path: string, params?: AxiosRequestConfig["params"], options?: AxiosRequestConfig & ApiConfig) =>
        Get<T,false>(path, params, { ...options, responseRaw: false }), [Get])

    const PostRows = useCallback(<T = any,>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig) =>
        Post<T,false>(path, data, { ...options, responseRaw: false }), [Post])

    const PutRows = useCallback(<T = any,>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig) =>
        Put<T,false>(path, data, { ...options, responseRaw: false }), [Put])

    const DeleteRows = useCallback(<T = any,>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig) =>
        Delete<T,false>(path, data, { ...options, responseRaw: false }), [Delete])
    
    const GetFirst = useCallback(async <T = any>(path: string, params?: AxiosRequestConfig["params"], options?: AxiosRequestConfig & ApiConfig):Promise<T | undefined> =>
        _.first<T>(await GetRows<T>(path, params, options)), [GetRows])

    const PostFirst = useCallback(async <T = any>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig): Promise<T | undefined> =>
        _.first<T>(await PostRows<T>(path, data, options)), [PostRows])

    const PutFirst = useCallback(async <T = any>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig): Promise<T | undefined> =>
        _.first<T>(await PutRows<T>(path, data, options)), [PutRows])

    const DeleteFirst = useCallback(async <T = any>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig): Promise<T | undefined> =>
        _.first<T>(await DeleteRows<T>(path, data, options)), [DeleteRows])

    const GetOne = useCallback(async <T = any>(path: string, params?: AxiosRequestConfig["params"], options?: AxiosRequestConfig & ApiConfig): Promise<T | undefined> =>
        _.first<T>(_.values(await GetFirst(path, params, options))), [GetFirst])

    const PostOne = useCallback(async <T = any>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig): Promise<T | undefined> =>
        _.first<T>(_.values(await PostFirst(path, data, options))), [PostFirst])

    const PutOne = useCallback(async <T = any>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig): Promise<T | undefined> =>
        _.first<T>(_.values(await PutFirst(path, data, options))), [PutFirst])

    const DeleteOne = useCallback(async <T = any>(path: string, data?: AxiosRequestConfig["data"], options?: AxiosRequestConfig & ApiConfig): Promise<T | undefined> =>
        _.first<T>(_.values(await DeleteFirst(path, data, options))), [DeleteFirst])


    const GetQueryTileUrl = useCallback(async (sql: string, values?: any[], type: "vector" | "pmtiles" | "raster" = "vector", options?: AxiosRequestConfig & TileConfig): Promise<string | undefined> => {
        
        const data = {
            sql,
            values, 
            type
        } as AxiosRequestConfig["data"]

        if (options?.style) {
            data.style = _.cloneDeep(options.style)
        }

        delete options?.style

        const row = await PostFirst("map/query", data, options as AxiosRequestConfig)
        return (row as any)?.url ?? undefined
    }, [PostFirst])

    const value = useMemo(() => ({
        Req,
        Get, Post, Put, Delete,
        GetRows, PostRows, PutRows, DeleteRows,
        GetFirst, PostFirst, PutFirst, DeleteFirst,
        GetOne, PostOne, PutOne, DeleteOne,
        GetQueryTileUrl,
    }), [
        Req,
        Get, Post, Put, Delete,
        GetRows, PostRows, PutRows, DeleteRows,
        GetFirst, PostFirst, PutFirst, DeleteFirst,
        GetOne, PostOne, PutOne, DeleteOne,
        GetQueryTileUrl,
    ])

    return value
}

export default UseApiManager