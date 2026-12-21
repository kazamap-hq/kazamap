import _ from "ansuko"
import { existsSync } from "node:fs"
import path from "node:path"
import { inspect } from "node:util"
import clc from "cli-color"
import dayjs from "dayjs"
import { SetPlainSecretHint } from "kazamap-shared/helpers/config"
import utc from "dayjs/plugin/utc"
import timezone from "dayjs/plugin/timezone"

dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.tz.setDefault(process.env.TIMEZONE ?? "UTC")


// Process-wide setup loaded first: console with timestamps, level marks and colors (debug and log only in development).
const consoleLogOrg = console.log
const consoleDebugOrg = console.debug
const consoleInfoOrg = console.info
const consoleErrorLog = console.error
const consoleWarnLog = console.warn

// Expands objects so they do not print as [object Object].
// Strings stay as they are (safe to pass to the color functions); everything else is formatted with inspect.
const fmt = (v: unknown): string => typeof v === "string" ? v : inspect(v, { depth: null, colors: false })

console.debug = (type: unknown, ...args: unknown[]): void => {
    if (process.env.NODE_ENV !== "development") { return }
    consoleDebugOrg(dayjs.tz().format("D HH:mm:ss"), '[D]', clc.bgCyan(fmt(type)), ...args)
}

console.log = (type: unknown, ...args: unknown[]): void => {
    if (process.env.NODE_ENV !== "development") { return }
    consoleLogOrg(dayjs.tz().format("D HH:mm:ss"), '[L]', clc.bgBlue(fmt(type)), ...args)
}

console.info = (type: unknown, ...args: unknown[]): void => {
    consoleInfoOrg(dayjs.tz().format("D HH:mm:ss"), '[I]', clc.bgWhiteBright(fmt(type)), ...args)
}

console.error = (...args: unknown[]): void => {
    consoleErrorLog(dayjs.tz().format("D HH:mm:ss"), '[E]', ...args.map(v => clc.red(fmt(v))))
}

console.warn = (type: unknown, ...args: unknown[]): void => {
    consoleWarnLog(dayjs.tz().format("D HH:mm:ss"), '[W]', clc.bgMagentaBright(fmt(type)), ...args)
}

// How to fix it, shown with the warning about plaintext secrets in config files (set before any other module reads the config)
SetPlainSecretHint(() => "Encrypt them from System settings (config secrets), or write ${KZ_ENV_...} instead.")
