// The "other process" of config_reload.ts (stands in for another api replica). Reads the same CONFIG_DIR as the parent, Gets the requested key and returns it.
// Does not import common.ts (the parent holds the golden lock, so trying to take it would wait forever).
import { Get } from "kazamap-shared/helpers/config"

const last: Record<string, unknown> = {}

process.on("message", (msg: { key: string }) => {
    const value = Get(msg.key)
    // same: whether it is the same object as the one returned before (the same if nothing was re-read; regions.ts, cors.ts and auth_config.ts use this to decide rebuilding)
    const same = msg.key in last && last[msg.key] === value
    last[msg.key] = value
    process.send!({ value, same })
})
