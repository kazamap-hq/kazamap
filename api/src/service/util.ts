import { inspect } from "node:util"
import clc from "cli-color"

const consoleLogOrg = console.log
const consoleDebugOrg = console.debug
const consoleInfoOrg = console.info
const consoleErrorLog = console.error

// Expands objects so they do not become [object Object].
// Strings are passed as is (safe to hand to a coloring function); everything else is formatted with inspect.
const fmt = (v: unknown): string => typeof v === "string" ? v : inspect(v, { depth: null, colors: false })

console.debug = (type: unknown, ...args: unknown[]): void => {
    if (process.env.NODE_ENV !== "development") { return }
    consoleDebugOrg('D', clc.bgMagentaBright(fmt(type)), ...args)
}

console.log = (type: unknown, ...args: unknown[]): void => {

    if (process.env.NODE_ENV !== "development") { return }

    consoleLogOrg('L', clc.bgBlue(fmt(type)), ...args)

}

console.info = (type: unknown, ...args: unknown[]): void => {
    consoleInfoOrg('I', clc.bgYellow(fmt(type)), ...args)
}


console.error = (...args: unknown[]): void => {
    consoleErrorLog(...args.map(v => clc.red(fmt(v))))
}