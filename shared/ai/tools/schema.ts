// Rules for tool input JSON Schemas, and input validation.
//
// strict tool use is not used, so arguments from the AI are not guaranteed to follow the schema. Validation happens here, in one place on
// the tool side, and mismatches go back to the AI as error results (the same path for every vendor). No ajv etc.: the allowed syntax is
// narrow, so there is little to check.

import type { AiSchemaObject, AiSchemaValue } from "./types"

/** Keys allowed per schema node (others are rejected or ignored by at least one of the three vendors) */
const ALLOWED_KEYS: Record<string, string[]> = {
    string: ["type", "description", "enum", "format"],
    number: ["type", "description"],
    integer: ["type", "description"],
    boolean: ["type", "description"],
    array: ["type", "description", "items"],
    object: ["type", "description", "properties", "required"],
}

/**
 * Lists schema syntax that breaks the rules (golden tests sweep all tool definitions). Things the type (AiSchemaValue) cannot express
 * are checked by content too, in case they were forced in with as.
 */
export const CheckToolSchema = (schema: AiSchemaObject): string[] => {
    const errors: string[] = []
    const walk = (node: unknown, at: string) => {
        if (!node || typeof node !== "object" || Array.isArray(node)) { errors.push(`${at}: not an object`); return }
        const n = node as Record<string, unknown>
        const type = n.type
        if (typeof type !== "string" || !ALLOWED_KEYS[type]) { errors.push(`${at}: type must be one of ${Object.keys(ALLOWED_KEYS).join("/")}`); return }
        for (const key of Object.keys(n)) {
            if (!ALLOWED_KEYS[type].includes(key)) { errors.push(`${at}: "${key}" is not allowed`) }
        }
        if (n.description !== undefined && typeof n.description !== "string") { errors.push(`${at}: description must be a string`) }
        if (type === "string") {
            if (n.enum !== undefined && (!Array.isArray(n.enum) || !n.enum.length || n.enum.some(v => typeof v !== "string"))) { errors.push(`${at}: enum must be non-empty strings`) }
            if (n.format !== undefined && n.format !== "date-time") { errors.push(`${at}: format must be date-time`) }
        }
        if (type === "array") { walk(n.items, `${at}.items`) }
        if (type === "object") {
            const props = n.properties
            if (!props || typeof props !== "object" || Array.isArray(props)) { errors.push(`${at}: properties is required`); return }
            for (const [k, v] of Object.entries(props)) { walk(v, `${at}.${k}`) }
            if (n.required !== undefined) {
                if (!Array.isArray(n.required) || n.required.some(r => typeof r !== "string" || !(r in props))) { errors.push(`${at}: required must name properties`) }
            }
        }
    }
    walk(schema, "$")
    if (schema.type !== "object") { errors.push("$: the root must be an object") }
    return errors
}

/**
 * Whether the input follows the schema. If not, a description of the first error (English, returned to the AI). Unknown properties are
 * errors too (so a misnamed parameter is not silently ignored, giving a different result).
 */
export const ValidateToolInput = (schema: AiSchemaObject, input: unknown): string | null => {
    const check = (s: AiSchemaValue, v: unknown, at: string): string | null => {
        switch (s.type) {
            case "string":
                if (typeof v !== "string") { return `${at} must be a string` }
                if (s.enum && !s.enum.includes(v)) { return `${at} must be one of ${s.enum.join(", ")}` }
                if (s.format === "date-time" && Number.isNaN(Date.parse(v))) { return `${at} must be a date-time` }
                return null
            case "integer":
                return typeof v === "number" && Number.isInteger(v) ? null : `${at} must be an integer`
            case "number":
                return typeof v === "number" && Number.isFinite(v) ? null : `${at} must be a number`
            case "boolean":
                return typeof v === "boolean" ? null : `${at} must be a boolean`
            case "array": {
                if (!Array.isArray(v)) { return `${at} must be an array` }
                for (const [i, item] of v.entries()) {
                    const e = check(s.items, item, `${at}[${i}]`)
                    if (e) { return e }
                }
                return null
            }
            case "object": {
                if (!v || typeof v !== "object" || Array.isArray(v)) { return `${at} must be an object` }
                const obj = v as Record<string, unknown>
                for (const key of s.required ?? []) {
                    if (obj[key] === undefined || obj[key] === null) { return `${at}.${key} is required` }
                }
                for (const [key, value] of Object.entries(obj)) {
                    // Own keys only (names every object has, such as constructor and __proto__, must not count as known properties)
                    const prop = Object.hasOwn(s.properties, key) ? s.properties[key] : undefined
                    if (!prop) { return `${at}.${key} is not a known parameter` }
                    // null for an optional property counts as absent (OpenAI may send null even without strict)
                    if (value === null && !(s.required ?? []).includes(key)) { continue }
                    const e = check(prop, value, `${at}.${key}`)
                    if (e) { return e }
                }
                return null
            }
        }
    }
    return check(schema, input ?? {}, "input")
}

/** Drops null optional properties (before passing input accepted by ValidateToolInput to the tool) */
export const DropNullFields = <T extends Record<string, unknown>>(input: T): T =>
    Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null)) as T
