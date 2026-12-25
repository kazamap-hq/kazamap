// Golden test for waiting for a database that is still starting (shared/helpers/db_wait.ts; the migrate at startup). No DB.
//
// - Refused, name not registered, starting up (57P03) -> tries again until it connects; onWait is called once
// - An error that waiting does not fix (wrong password) -> gives up at once
// - Never ready -> gives up when the time runs out
//
//   cd api && npx tsx test/golden/db_wait.ts
//
import path from "node:path"
import { fileURLToPath } from "node:url"
import { WaitForDb } from "kazamap-shared/helpers/db_wait"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "db_wait.golden.json")

/** Fails with codes in order, then connects */
const run = async (codes: string[], timeoutMs = 1000) => {
    let attempts = 0
    const waits: string[] = []
    const ready = await WaitForDb({
        connect: async () => {
            const code = codes[attempts++]
            if (code) { throw Object.assign(new Error(code), { code }) }
        },
        onWait: code => { waits.push(code) },
        timeoutMs,
        intervalMs: 10,
    })
    return { ready, attempts, waits }
}

const never = await run(Array.from({ length: 1000 }, () => "ECONNREFUSED"), 100)

compareGolden(GOLDEN_PATH, {
    "ready at once": await run([]),
    "ready after starting up": await run(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "57P03"]),
    "wrong password: no wait": await run(["28P01"]),
    "wrong password after starting up": await run(["57P03", "28P01"]),
    "timeout: no wait": await run(["ETIMEDOUT"]),
    // The number of attempts depends on timing
    "never ready": { ready: never.ready, retried: never.attempts > 1, waits: never.waits },
})
