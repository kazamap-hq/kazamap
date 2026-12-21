import { exists, existsSync } from "node:fs"
import path from "node:path"
import _ from "ansuko"

export const getBaseDir = (dir: string, depth: number = 0): string => {
    if (existsSync(path.resolve(dir, "package.json"))) {
        return dir
    }
    if (depth > 10) {
        throw new Error(_.jsonStringify({
            position: "GET_BASE_DIR",
            reason: "base_dir_not_found",
            message: `search path over 10 times, last path is "${dir}"`,
        }))
    }
    return getBaseDir(path.resolve(dir, ".."), depth + 1)
}

export const sleepPromise = (msec: number, signal?:AbortController["signal"]): Promise<void> => {
    return new Promise((resolve, reject) => {
        let tm:NodeJS.Timeout | undefined = undefined
        const abortCallback = () => {
            tm && clearTimeout(tm)
            reject("SLEEP_ABORTED")
        }

        signal?.addEventListener("abort", abortCallback)
        if (!signal?.aborted) {
            tm = setTimeout(() => {
                signal?.removeEventListener("abort", abortCallback)
                resolve()
            }, msec)
        }
    })
}