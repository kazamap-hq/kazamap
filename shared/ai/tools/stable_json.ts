/** JSON with sorted keys (same contents give the same string). Used for preview tokens and comparing json columns */
export const StableJson = (v: unknown): string => {
    if (Array.isArray(v)) { return `[${v.map(StableJson).join(",")}]` }
    if (v && typeof v === "object") {
        return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${StableJson((v as Record<string, unknown>)[k])}`).join(",")}}`
    }
    return JSON.stringify(v) ?? "null"
}
