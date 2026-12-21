// Joins codes to boundary data (code_join of the Plan's geometry).
// The code kinds (municipality code jp.municipality, postal code jp.postal, ...) and the rules that turn a value into a key
// (the JS version and the PG expression) are the CodeKeyDef of a region pack. This file only looks them up in the registry.
// The join runs inside PG. The reference data is an imported table, chosen as one table by import.reference in app.yaml.
// Must not depend on Node APIs.
import { CodeKeyOf, CodeKeys } from "../plugin/registry"
import { ApplySqlTemplate, type CodeKeyDef } from "../plugin/types"

/** Code kind that can be joined (code_join.code of the Plan; the ID of a region pack CodeKeyDef) */
export type CodeJoinKind = string

/** Registered code kinds, in the order they are guessed */
export const CodeJoinKinds = (): string[] => CodeKeys().map(k => k.id)

/** The code kind is unknown (it belongs to a pack that is not in this build) */
export class CodeKeyNotFoundError extends Error {
    kind: string
    constructor(kind: string) {
        super(`code key "${kind}" is not in this build`)
        this.kind = kind
    }
}

/** Definition of a code kind (the ID may be an alias). Throws CodeKeyNotFoundError if there is none */
export const CodeKeyRequired = (kind: CodeJoinKind): CodeKeyDef => {
    const def = CodeKeyOf(kind)
    if (!def) { throw new CodeKeyNotFoundError(kind) }
    return def
}

/** Value to key (JS version). null if the value cannot be a key or the code kind is unknown */
export const NormalizeCodeJoinKey = (kind: CodeJoinKind, value: string | number | null | undefined): string | null =>
    CodeKeyOf(kind)?.normalize(value) ?? null

/**
 * Key expression (PG). text is an expression of type text (for a column, "col"::text).
 * SECURITY (SQL expressions): the expression comes from the region pack. It creates no functions and embeds no values.
 * Throws CodeKeyNotFoundError if the code kind is unknown.
 */
export const CodeJoinKeySql = (kind: CodeJoinKind, text: string): string => ApplySqlTemplate(CodeKeyRequired(kind).keySql, text)
