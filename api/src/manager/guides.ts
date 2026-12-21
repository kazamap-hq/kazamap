// Reads guide bodies (English, docs/guide/<id>.md) for the /mcp get_guide tool and the kazamap://guides/{guide} resource.
//
// Location: env KAZAMAP_GUIDE_DIR, else ../docs/guide relative to cwd (golden runs from api/; the dev compose bind-mounts /docs/guide
// and the image places it at /docs/guide). Only ids in GUIDE_IDS are readable: the id is checked by name before it enters a path.

import { readFile } from "node:fs/promises"
import path from "node:path"
import { GUIDE_IDS, type GuideId } from "kazamap-shared/helpers/guide_refs"

const guideDir = () => process.env.KAZAMAP_GUIDE_DIR || path.resolve(process.cwd(), "../docs/guide")

/** Guide body (Markdown). Null when missing or unreadable. */
export const LoadGuide = async (id: GuideId): Promise<string | null> => {
    if (!GUIDE_IDS.includes(id)) { return null }
    try {
        return await readFile(path.join(guideDir(), `${id}.md`), "utf-8")
    } catch {
        return null
    }
}
