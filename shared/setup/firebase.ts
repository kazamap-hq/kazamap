// Extracts project_id and api_key from the firebaseConfig copied from the Firebase console.
// What is pasted is a JS object (the npm or CDN example) or JSON (Config), so it is read as text, never evaluated.

const valueOf = (text: string, key: string): string | undefined =>
    text.match(new RegExp(`["']?${key}["']?\\s*:\\s*["'\`]([^"'\`\\s]+)["'\`]`))?.[1]

/** Returns only what could be read (undefined if neither) */
export const ParseFirebaseConfig = (text: string): { project_id?: string, api_key?: string } | undefined => {
    const projectId = valueOf(text, "projectId")
    const apiKey = valueOf(text, "apiKey")
    if (!projectId && !apiKey) { return undefined }
    return {
        ...(projectId ? { project_id: projectId } : {}),
        ...(apiKey ? { api_key: apiKey } : {}),
    }
}
